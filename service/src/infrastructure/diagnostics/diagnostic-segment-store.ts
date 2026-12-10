/** Store diagnostics in writer-specific JSONL segments with size/age rotation, generation retention and quota checks (ADR-069). Recovery promotes readable staging content or discards an empty staging file. Callers must serialize appends for each writer. */

import {
  appendFile,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

export const MAX_SEGMENT_BYTES = 2 * 1024 * 1024;
export const MAX_SEGMENT_AGE_MS = 24 * 60 * 60 * 1000;
export const MAX_CLOSED_GENERATIONS = 7;
export const MAX_RECORD_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Per-writer quota. The root ceiling is the fixed sum of the writers' shares (two writers,
 * 32 MiB in all), not a separate budget any one of them may consume — adding a third writer
 * requires a versioned reallocation whose shares still sum to the root, never an increase in the total.
 */
export const WRITER_QUOTA_BYTES = 16 * 1024 * 1024;

export type SegmentWriterNamespace = "desktop" | "sidecar";

export interface SegmentStoreOptions {
  readonly logDirectory: string;
  readonly namespace: SegmentWriterNamespace;
  readonly clock: { now(): string };
  readonly ids: { nextId(): string };
  /** Overridable for tests; production uses the ADR-069 §5 constants unless ADR-327's limits.json sets the generations, days kept or writer share. */
  readonly maxSegmentBytes?: number;
  readonly maxSegmentAgeMs?: number;
  readonly maxClosedGenerations?: number;
  readonly maxRecordAgeMs?: number;
  readonly writerQuotaBytes?: number;
}

export type SegmentAppendOutcome =
  | { readonly stored: true; readonly segmentId: string }
  /** Quota exhausted with nothing left to reclaim. §5's degradation path. */
  | { readonly stored: false; readonly reason: "quotaExhausted" };

interface SegmentOpenRecord {
  readonly schemaVersion: string;
  readonly eventCode: "DIAGNOSTIC_SEGMENT_OPENED";
  readonly segmentId: string;
  readonly component: SegmentWriterNamespace;
  readonly observedAt: string;
}

interface SegmentClosedRecord extends Omit<SegmentOpenRecord, "eventCode"> {
  readonly eventCode: "DIAGNOSTIC_SEGMENT_CLOSED";
  readonly records: number;
  readonly truncatedFinalRecord: boolean;
}

interface ActiveSegmentMetadata {
  readonly segmentId: string;
  readonly openedAt?: number;
  size: number;
}

const SCHEMA_VERSION = "orchestra.diagnostic.v1";

/** Own one writer namespace and its cached active-segment metadata; never rotate another writer’s prefix. */
export class DiagnosticSegmentStore {
  readonly #directory: string;
  readonly #namespace: SegmentWriterNamespace;
  readonly #active: string;
  readonly #staging: string;
  readonly #clock: { now(): string };
  readonly #ids: { nextId(): string };
  readonly #maxSegmentBytes: number;
  readonly #maxSegmentAgeMs: number;
  readonly #maxClosedGenerations: number;
  readonly #maxRecordAgeMs: number;
  readonly #writerQuotaBytes: number;
  #recovered = false;
  #activeMetadata: ActiveSegmentMetadata | undefined;

  /** Bind the namespace, clocks and retention limits without opening or scanning log files yet. */
  constructor(options: SegmentStoreOptions) {
    this.#directory = options.logDirectory;
    this.#namespace = options.namespace;
    this.#active = join(options.logDirectory, `${options.namespace}.jsonl`);
    this.#staging = join(
      options.logDirectory,
      `${options.namespace}.jsonl.staging`,
    );
    this.#clock = options.clock;
    this.#ids = options.ids;
    this.#maxSegmentBytes = options.maxSegmentBytes ?? MAX_SEGMENT_BYTES;
    this.#maxSegmentAgeMs = options.maxSegmentAgeMs ?? MAX_SEGMENT_AGE_MS;
    this.#maxClosedGenerations =
      options.maxClosedGenerations ?? MAX_CLOSED_GENERATIONS;
    this.#maxRecordAgeMs = options.maxRecordAgeMs ?? MAX_RECORD_AGE_MS;
    this.#writerQuotaBytes = options.writerQuotaBytes ?? WRITER_QUOTA_BYTES;
  }

  /** Files this writer owns. Never matches another namespace, by construction. */
  async #ownedFiles(): Promise<readonly { name: string; size: number }[]> {
    const prefix = `${this.#namespace}.jsonl`;
    const entries = await readdir(this.#directory).catch(() => []);
    const owned: { name: string; size: number }[] = [];
    for (const name of entries) {
      if (name !== prefix && !name.startsWith(`${prefix}.`)) continue;
      const info = await stat(join(this.#directory, name)).catch(() => undefined);
      if (info?.isFile()) owned.push({ name, size: info.size });
    }
    return owned;
  }

  /** Address one numbered generation under this writer’s active-file prefix. */
  #generationPath(generation: number): string {
    return `${this.#active}.${generation}`;
  }

  /**
   * Startup recovery (§5). Idempotent and safe to run before every append, though in
   * practice it runs once: a staging file means a crash between rename and promotion, so
   * either finish that promotion or discard it. Discarding is correct when the staging file
   * cannot be validated, because promoting it would publish a partial generation.
   */
  async #recoverOnce(): Promise<void> {
    if (this.#recovered) return;
    // The flag is set only after recovery SUCCEEDS. Setting it first would mean a transient
    // failure here — an unwritable directory, a locked file — permanently poisons the
    // writer, because the retry would skip the very step that failed and then append into
    // a directory that was never created (NFR-REL-003).
    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    const staged = await stat(this.#staging).catch(() => undefined);
    if (staged !== undefined) {
      const contents = await readFile(this.#staging, "utf8").catch(() => "");
      if (parseSegment(contents).records > 0) {
        await this.#shiftGenerations();
        await rename(this.#staging, this.#generationPath(1)).catch(
          () => undefined,
        );
      } else {
        await rm(this.#staging, { force: true });
      }
    }
    // An active segment already older than its age ceiling rotates at startup, so a
    // low-volume writer cannot keep records indefinitely merely because the file is small.
    if (await this.#activeIsExpired()) await this.#rotate();
    await this.#expireAgedGenerations();
    this.#recovered = true;
  }

  /** Compare the active segment’s recorded opening time against its age limit. */
  async #activeIsExpired(): Promise<boolean> {

    const opened = (await this.#inspectActive())?.openedAt;
    if (opened === undefined) return false;
    return Date.parse(this.#clock.now()) - opened >= this.#maxSegmentAgeMs;
  }

  /** Read and cache active-file size and opening metadata; unreadable files have no cached projection. */
  async #inspectActive(): Promise<ActiveSegmentMetadata | undefined> {
    if (this.#activeMetadata !== undefined) return this.#activeMetadata;
    const contents = await readFile(this.#active, "utf8").catch(() => undefined);
    if (contents === undefined) return undefined;
    const parsed = parseSegment(contents);
    this.#activeMetadata = {
      segmentId: parsed.segmentId ?? "unknown",
      size: Buffer.byteLength(contents),
      ...(parsed.openedAt === undefined ? {} : { openedAt: parsed.openedAt }),
    };
    return this.#activeMetadata;
  }

  /** Shift `.1..n-1` down one, discarding the oldest. Newest is always `.1`. */
  async #shiftGenerations(): Promise<void> {
    await rm(this.#generationPath(this.#maxClosedGenerations), { force: true });
    for (
      let generation = this.#maxClosedGenerations - 1;
      generation >= 1;
      generation -= 1
    ) {
      await rename(
        this.#generationPath(generation),
        this.#generationPath(generation + 1),
      ).catch(() => undefined);
    }
  }

  /**
   * Close the active segment and promote it.
   *
   * The closing manifest records how many records survived and whether a truncated final
   * record was dropped, so a reader can tell a clean rotation from a crash recovery without
   * re-parsing. Promotion is the last step and is a rename, so it is atomic on the volume.
   */
  async #rotate(): Promise<void> {
    const contents = await readFile(this.#active, "utf8").catch(() => undefined);
    if (contents === undefined) return;
    const parsed = parseSegment(contents);
    const manifest: SegmentClosedRecord = {
      schemaVersion: SCHEMA_VERSION,
      eventCode: "DIAGNOSTIC_SEGMENT_CLOSED",
      segmentId: parsed.segmentId ?? "unknown",
      component: this.#namespace,
      observedAt: this.#clock.now(),
      records: parsed.records,
      truncatedFinalRecord: parsed.truncatedFinalRecord,
    };
    // Rebuild from the validated lines so a truncated tail is dropped rather than promoted.
    await writeFile(
      this.#staging,
      `${[...parsed.lines, JSON.stringify(manifest)].join("\n")}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    await rm(this.#active, { force: true });
    this.#activeMetadata = undefined;
    await this.#shiftGenerations();
    await rename(this.#staging, this.#generationPath(1));
  }

  /** Remove closed segments whose recorded opening time has reached the retention limit. */
  async #expireAgedGenerations(): Promise<void> {
    const now = Date.parse(this.#clock.now());
    for (
      let generation = 1;
      generation <= this.#maxClosedGenerations;
      generation += 1
    ) {
      const path = this.#generationPath(generation);
      const contents = await readFile(path, "utf8").catch(() => undefined);
      if (contents === undefined) continue;
      const opened = parseSegment(contents).openedAt;
      if (opened !== undefined && now - opened >= this.#maxRecordAgeMs) {
        await rm(path, { force: true });
      }
    }
  }

  /**
   * Reclaim space by deleting the oldest closed generations until `needed` bytes fit.
   *
   * Only this writer's own files are touched. If the quota still cannot accommodate the
   * record, the caller drops it — §5 is explicit that a writer refuses rather than
   * exceeding its share or reaching into another process's namespace.
   */
  async #makeRoom(needed: number): Promise<boolean> {

    let used = (await this.#ownedFiles()).reduce(
      (total, file) => total + file.size,
      0,
    );
    if (used + needed <= this.#writerQuotaBytes) return true;
    for (
      let generation = this.#maxClosedGenerations;
      generation >= 1;
      generation -= 1
    ) {
      const path = this.#generationPath(generation);
      const info = await stat(path).catch(() => undefined);
      if (info === undefined) continue;
      await rm(path, { force: true });
      used -= info.size;
      if (used + needed <= this.#writerQuotaBytes) return true;
    }
    return used + needed <= this.#writerQuotaBytes;
  }

  /** Recover once, rotate when needed and reclaim closed generations before appending the supplied line; report quota exhaustion as a value. */
  async append(line: string): Promise<SegmentAppendOutcome> {
    await this.#recoverOnce();
    const bytes = Buffer.byteLength(line);
    const current = await this.#inspectActive();

    // An incoming line that exactly fills the segment does not trigger rotation.
    const wouldExceedSegment =
      current !== undefined && current.size + bytes > this.#maxSegmentBytes;
    if (wouldExceedSegment || (await this.#activeIsExpired())) {
      await this.#rotate();
      await this.#expireAgedGenerations();
    }

    if (!(await this.#makeRoom(bytes))) {
      return { stored: false, reason: "quotaExhausted" };
    }

    const segmentId = await this.#ensureOpenSegment();
    await appendFile(this.#active, line, { encoding: "utf8", mode: 0o600 });
    if (this.#activeMetadata !== undefined) this.#activeMetadata.size += bytes;
    return { stored: true, segmentId };
  }

  /** Every active segment starts with a registered open record carrying its identity. */
  async #ensureOpenSegment(): Promise<string> {
    const existing = await this.#inspectActive();
    if (existing !== undefined && existing.size > 0) return existing.segmentId;
    const segmentId = this.#ids.nextId();
    const observedAt = this.#clock.now();
    const open: SegmentOpenRecord = {
      schemaVersion: SCHEMA_VERSION,
      eventCode: "DIAGNOSTIC_SEGMENT_OPENED",
      segmentId,
      component: this.#namespace,
      observedAt,
    };
    const encoded = `${JSON.stringify(open)}\n`;
    await appendFile(this.#active, encoded, {
      encoding: "utf8",
      mode: 0o600,
    });
    this.#activeMetadata = {
      segmentId,
      openedAt: Date.parse(observedAt),
      size: Buffer.byteLength(encoded),
    };
    return segmentId;
  }

  /** Bytes this writer currently occupies — its share of the root ceiling. */
  async usedBytes(): Promise<number> {
    return (await this.#ownedFiles()).reduce(
      (total, file) => total + file.size,
      0,
    );
  }
}

export interface ParsedSegment {
  readonly lines: readonly string[];
  readonly records: number;
  readonly segmentId?: string;
  readonly openedAt?: number;
  readonly truncatedFinalRecord: boolean;
}

/** Retain JSON-object lines and opening metadata. Skip malformed lines anywhere, marking truncation only when the final remaining line fails JSON parsing. */
export function parseSegment(contents: string): ParsedSegment {
  const rawLines = contents.split("\n");
  // A trailing newline produces a final empty element that is not a truncated record.
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }
  const lines: string[] = [];
  let segmentId: string | undefined;
  let openedAt: number | undefined;
  let truncatedFinalRecord = false;

  for (const [index, line] of rawLines.entries()) {
    if (line.length === 0) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      if (index === rawLines.length - 1) {
        truncatedFinalRecord = true;
        continue;
      }
      // Malformed middle record: keep it out of the promoted segment, but do not stop —
      // the surrounding records are still legitimate evidence.
      continue;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    if (
      segmentId === undefined
      && parsed["eventCode"] === "DIAGNOSTIC_SEGMENT_OPENED"
    ) {
      segmentId =
        typeof parsed["segmentId"] === "string" ? parsed["segmentId"] : undefined;
      openedAt =
        typeof parsed["observedAt"] === "string"
          ? Date.parse(parsed["observedAt"])
          : undefined;
    }
    lines.push(line);
  }

  return {
    lines,
    records: lines.length,
    ...(segmentId === undefined ? {} : { segmentId }),
    ...(openedAt === undefined || Number.isNaN(openedAt) ? {} : { openedAt }),
    truncatedFinalRecord,
  };
}
