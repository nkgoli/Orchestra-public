/** Persist per-operation upgrade checkpoints and a separate current-progress cache. A shared lock file coordinates helpers using the same journal root. */
import {
  mkdir,
  open,
  readFile,
  rename,
  rm,
} from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type {
  UpgradeCheckpoint,
  UpgradeJournalPort,
  UpgradeJournalRecord,
  VerifiedUpgradeBackup,
} from "../../ports/index.js";

const MAX_JOURNAL_BYTES = 32 * 1024;
const CHECKPOINTS = new Set<UpgradeCheckpoint>([
  "releaseVerified",
  "releaseStaged",
  "quiesced",
  "backupVerified",
  "oldGenerationStopped",
  "targetGenerationSelected",
  "migrationStarted",
  "migrationCommitted",
  "targetGenerationStarted",
  "targetGenerationHealthy",
  "targetGenerationCurrent",
  "completed",
  "recoveryRequired",
  "rolledBack",
]);

/**
 * Crash-safe Mode A upgrade journal.
 *
 * Journal replacement is write-sync-rename. The per-user lock is global rather than
 * per operation so two shell launches cannot mutate different install generations at
 * once. An existing lock is reclaimed when its owner cannot be parsed or its PID
 * is not observed alive.
 */
export class FileUpgradeJournal implements UpgradeJournalPort {
  readonly #root: string;

  /** Resolve the journal root used for operation records and the shared helper lock. */
  constructor(root: string) {
    this.#root = resolve(root);
  }

  /** Acquire a create-new lock, reclaim an unreadable or dead-owner lock once, and release only after the supplied operation finishes. */
  async exclusive<T>(
    operationId: string,
    work: () => Promise<T>,
  ): Promise<T> {
    validateIdentity(operationId);
    await mkdir(this.#root, { recursive: true, mode: 0o700 });
    const lockPath = join(this.#root, "operation.lock");

    for (let attempt = 0; attempt < 2; attempt += 1) {
      let acquired = false;
      try {
        const handle = await open(lockPath, "wx", 0o600);
        try {
          await handle.writeFile(
            JSON.stringify({ pid: process.pid, operationId }),
            "utf8",
          );
          await handle.sync();
        } finally {
          await handle.close();
        }
        acquired = true;
      } catch (error) {
        if (!hasCode(error, "EEXIST")) throw error;
        const owner = await readLockOwner(lockPath);
        if (owner !== undefined && processIsAlive(owner.pid)) {
          throw new Error("UPGRADE_OPERATION_LOCKED");
        }
        await rm(lockPath, { force: true });
      }
      if (acquired) {
        try {
          return await work();
        } finally {
          await rm(lockPath, { force: true });
        }
      }
    }
    throw new Error("UPGRADE_OPERATION_LOCKED");
  }

  /** Read a bounded operation journal; absence returns undefined, while malformed records fail recovery. */
  async load(
    operationId: string,
  ): Promise<UpgradeJournalRecord | undefined> {
    validateIdentity(operationId);
    const path = this.#journalPath(operationId);
    let bytes: Buffer;
    try {
      bytes = await readFile(path);
    } catch (error) {
      if (hasCode(error, "ENOENT")) return undefined;
      throw error;
    }
    if (bytes.byteLength > MAX_JOURNAL_BYTES) {
      throw new Error("UPGRADE_JOURNAL_INVALID");
    }
    return parseRecord(JSON.parse(bytes.toString("utf8")) as unknown);
  }

  /** Normalize the checkpoint and atomically replace its authoritative journal before refreshing the shell’s current-progress cache. */
  async save(record: UpgradeJournalRecord): Promise<void> {
    validateIdentity(record.operationId);
    const normalized = parseRecord(record);
    await mkdir(this.#root, { recursive: true, mode: 0o700 });
    const bytes = JSON.stringify(normalized);
    await atomicWrite(
      this.#journalPath(record.operationId),
      join(this.#root, `.${record.operationId}.${process.pid}.tmp`),
      bytes,
    );
    // Observation pointer for the native shell. It is a cache of the authoritative
    // per-operation journal, so a crash between these writes may make UI progress stale
    // but can never change recovery behavior.
    await atomicWrite(
      join(this.#root, "current.json"),
      join(this.#root, `.current.${process.pid}.tmp`),
      bytes,
    );
  }

  /** Derive the operation-specific filename and reject any unexpected basename. */
  #journalPath(operationId: string): string {
    const path = join(this.#root, `${operationId}.json`);
    if (basename(path) !== `${operationId}.json`) {
      throw new Error("INVALID_UPGRADE_OPERATION_ID");
    }
    return path;
  }
}

interface LockOwner {
  readonly pid: number;
}

/** Read a safe-integer owner PID; unreadable or malformed locks have no usable owner. */
async function readLockOwner(path: string): Promise<LockOwner | undefined> {
  try {
    const value = JSON.parse(await readFile(path, "utf8")) as unknown;
    if (
      typeof value !== "object" ||
      value === null ||
      !Number.isSafeInteger((value as Record<string, unknown>)["pid"])
    ) {
      return undefined;
    }
    return { pid: (value as { readonly pid: number }).pid };
  } catch {
    return undefined;
  }
}

/** Probe PID existence and treat permission denial as evidence that the process may still be alive. */
function processIsAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return hasCode(error, "EPERM");
  }
}

/** Validate checkpoint vocabulary, advancing generation and backup metadata before recovery uses a stored record. */
function parseRecord(value: unknown): UpgradeJournalRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("UPGRADE_JOURNAL_INVALID");
  }
  const record = value as Record<string, unknown>;
  const operationId = requiredString(record["operationId"]);
  validateIdentity(operationId);
  const checkpoint = requiredString(record["checkpoint"]);
  if (!CHECKPOINTS.has(checkpoint as UpgradeCheckpoint)) {
    throw new Error("UPGRADE_JOURNAL_INVALID");
  }
  const parsed: UpgradeJournalRecord = {
    operationId,
    oldGeneration: requiredNonNegativeInteger(record["oldGeneration"]),
    targetGeneration: requiredNonNegativeInteger(record["targetGeneration"]),
    targetServiceVersion: requiredString(record["targetServiceVersion"]),
    targetSchemaVersion: requiredNonNegativeInteger(
      record["targetSchemaVersion"],
    ),
    checkpoint: checkpoint as UpgradeCheckpoint,
    ...(record["backup"] === undefined
      ? {}
      : { backup: parseBackup(record["backup"]) }),
    ...(record["failureCode"] === undefined
      ? {}
      : { failureCode: requiredString(record["failureCode"]) }),
  };
  if (
    parsed.targetGeneration <= parsed.oldGeneration ||
    parsed.targetSchemaVersion < 1
  ) {
    throw new Error("UPGRADE_JOURNAL_INVALID");
  }
  return parsed;
}

/** Extract the bounded backup reference and manifest digest recorded at the verified-backup checkpoint. */
function parseBackup(value: unknown): VerifiedUpgradeBackup {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("UPGRADE_JOURNAL_INVALID");
  }
  const record = value as Record<string, unknown>;
  return {
    backupRef: requiredString(record["backupRef"]),
    manifestDigest: requiredString(record["manifestDigest"]),
  };
}

/** Require a bounded nonempty journal field without NUL characters. */
function requiredString(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 256 ||
    value.includes("\0")
  ) {
    throw new Error("UPGRADE_JOURNAL_INVALID");
  }
  return value;
}

/** Validate generation and schema coordinates as nonnegative safe integers. */
function requiredNonNegativeInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error("UPGRADE_JOURNAL_INVALID");
  }
  return value as number;
}

/** Restrict operation IDs to a bounded filename-safe spelling. */
function validateIdentity(value: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{15,127}$/.test(value)) {
    throw new Error("INVALID_UPGRADE_OPERATION_ID");
  }
}

/** Recognize filesystem error codes without retaining their path-bearing messages. */
function hasCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === code
  );
}

/** Write and sync a temporary file before renaming it over the destination; the containing directory is not fsynced here. */
async function atomicWrite(
  destination: string,
  temporary: string,
  bytes: string,
): Promise<void> {
  const handle = await open(temporary, "w", 0o600);
  try {
    await handle.writeFile(bytes, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, destination);
}
