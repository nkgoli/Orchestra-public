/** Read native-authored lifecycle confirmations and development staging descriptors. Confirmation consumption binds the operation and generation before claiming a one-use marker. */
import {
  access,
  mkdir,
  open,
  readFile,
  rm,
} from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type {
  LifecycleConfirmationPort,
  StagedUpgradeCatalogPort,
} from "../../application/index.js";
import type { SidecarUpgradeTarget } from "../../ports/index.js";

const MAX_CONFIRMATION_BYTES = 4 * 1024;
const MAX_STAGED_DESCRIPTOR_BYTES = 16 * 1024;

/**
 * One-use bridge from the native in-app permission to the lifecycle helper.
 *
 * The native shell creates the exact-bound record with create-new semantics. Exclusive
 * creation of the `.consumed` marker makes authorization single-use across concurrent helpers.
 */
export class FileLifecycleConfirmation
  implements LifecycleConfirmationPort
{
  readonly #root: string;

  /** Resolve the native confirmation directory beneath the configured Orchestra data root. */
  constructor(dataRoot: string) {
    this.#root = resolve(dataRoot, "lifecycle-confirmations");
  }

  /** Match the pending confirmation to the exact request, exclusively create its consumed marker, then remove the pending record. */
  async consume(
    request: Parameters<LifecycleConfirmationPort["consume"]>[0],
  ): Promise<"authorized" | "denied" | "alreadyConsumed"> {
    validateIdentity(request.confirmationId);
    validateIdentity(request.operationId);
    await mkdir(this.#root, { recursive: true, mode: 0o700 });
    const pending = join(this.#root, `${request.confirmationId}.json`);
    const consumed = join(this.#root, `${request.confirmationId}.consumed`);
    let bytes: Buffer;
    try {
      bytes = await readFile(pending);
    } catch (error) {
      if (!hasCode(error, "ENOENT")) throw error;
      return (await exists(consumed)) ? "alreadyConsumed" : "denied";
    }
    if (bytes.byteLength > MAX_CONFIRMATION_BYTES) return "denied";
    const record = parseConfirmation(parseJson(bytes, "LIFECYCLE_CONFIRMATION_INVALID"));
    if (
      record.confirmationId !== request.confirmationId ||
      record.operation !== request.operation ||
      record.operationId !== request.operationId ||
      record.expectedGeneration !== request.expectedGeneration
    ) {
      return "denied";
    }
    let claim;
    try {
      claim = await open(consumed, "wx", 0o600);
    } catch (error) {
      if (hasCode(error, "EEXIST")) {
        return "alreadyConsumed";
      }
      throw error;
    }
    try {
      await claim.writeFile(bytes);
      await claim.sync();
    } finally {
      await claim.close();
    }
    await rm(pending, { force: true });
    return "authorized";
  }
}

/** Resolve a development upgrade target only from the installed staging descriptor and matching current generation/version. */
export class FileStagedUpgradeCatalog
  implements StagedUpgradeCatalogPort
{
  readonly #descriptorPath: string;

  /** Bind catalog reads to the fixed install/staged.json descriptor. */
  constructor(dataRoot: string) {
    this.#descriptorPath = resolve(dataRoot, "install", "staged.json");
  }

  /** Parse the bounded descriptor and return no target when the caller’s current generation or service version differs. */
  async resolve(request: {
    readonly operationId: string;
    readonly expectedGeneration: number;
    readonly currentServiceVersion: string;
  }): Promise<SidecarUpgradeTarget | undefined> {
    let bytes: Buffer;
    try {
      bytes = await readFile(this.#descriptorPath);
    } catch (error) {
      if (hasCode(error, "ENOENT")) return undefined;
      throw error;
    }
    if (bytes.byteLength > MAX_STAGED_DESCRIPTOR_BYTES) {
      throw new Error("STAGED_UPGRADE_INVALID");
    }
    const descriptor = parseStagedDescriptor(
      parseJson(bytes, "STAGED_UPGRADE_INVALID"),
    );
    if (
      descriptor.fromGeneration !== request.expectedGeneration ||
      descriptor.fromServiceVersion !== request.currentServiceVersion
    ) {
      return undefined;
    }
    return {
      operationId: request.operationId,
      oldGeneration: descriptor.fromGeneration,
      targetGeneration: descriptor.generation,
      targetServiceVersion: descriptor.serviceVersion,
      targetSchemaVersion: descriptor.schemaVersion,
    };
  }
}

interface ConfirmationRecord {
  readonly confirmationId: string;
  readonly operation: "upgrade";
  readonly operationId: string;
  readonly expectedGeneration: number;
}

/** Validate the supported upgrade operation, filename-safe identities and nonnegative generation. */
function parseConfirmation(value: unknown): ConfirmationRecord {
  const record = object(value, "LIFECYCLE_CONFIRMATION_INVALID");
  if (
    record["operation"] !== "upgrade" ||
    typeof record["confirmationId"] !== "string" ||
    typeof record["operationId"] !== "string" ||
    !Number.isSafeInteger(record["expectedGeneration"]) ||
    (record["expectedGeneration"] as number) < 0
  ) {
    throw new Error("LIFECYCLE_CONFIRMATION_INVALID");
  }
  validateIdentity(record["confirmationId"]);
  validateIdentity(record["operationId"]);
  return {
    confirmationId: record["confirmationId"],
    operation: "upgrade",
    operationId: record["operationId"],
    expectedGeneration: record["expectedGeneration"] as number,
  };
}

/** Require development trust, an advancing generation and supported service/schema version fields. */
function parseStagedDescriptor(value: unknown): {
  readonly fromGeneration: number;
  readonly fromServiceVersion: string;
  readonly generation: number;
  readonly serviceVersion: string;
  readonly schemaVersion: number;
} {
  const record = object(value, "STAGED_UPGRADE_INVALID");
  if (
    record["trustMode"] !== "development" ||
    !isGeneration(record["fromGeneration"]) ||
    !isGeneration(record["generation"]) ||
    (record["generation"] as number) <=
      (record["fromGeneration"] as number) ||
    !isGeneration(record["schemaVersion"]) ||
    (record["schemaVersion"] as number) < 1 ||
    !isVersion(record["fromServiceVersion"]) ||
    !isVersion(record["serviceVersion"])
  ) {
    throw new Error("STAGED_UPGRADE_INVALID");
  }
  return {
    fromGeneration: record["fromGeneration"] as number,
    fromServiceVersion: record["fromServiceVersion"] as string,
    generation: record["generation"] as number,
    serviceVersion: record["serviceVersion"] as string,
    schemaVersion: record["schemaVersion"] as number,
  };
}

/** Require a plain record-shaped JSON value under the caller’s stable failure code. */
function object(value: unknown, code: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(code);
  }
  return value as Record<string, unknown>;
}

/** Translate malformed JSON into the relevant confirmation or staging failure code. */
function parseJson(bytes: Buffer, code: string): unknown {
  try {
    return JSON.parse(bytes.toString("utf8")) as unknown;
  } catch {
    throw new Error(code);
  }
}

/** Recognize a nonnegative safe-integer generation coordinate. */
function isGeneration(value: unknown): boolean {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

/** Bound the service-version spelling used in release metadata. */
function isVersion(value: unknown): boolean {
  return (
    typeof value === "string" &&
    /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/.test(value)
  );
}

/** Reject identifiers that cannot serve as a single bounded confirmation or operation filename. */
function validateIdentity(value: string): void {
  if (
    !/^[A-Za-z0-9][A-Za-z0-9_-]{15,127}$/.test(value) ||
    basename(value) !== value
  ) {
    throw new Error("LIFECYCLE_IDENTITY_INVALID");
  }
}

/** Distinguish a missing consumed marker from filesystem access failures. */
async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (hasCode(error, "ENOENT")) return false;
    throw error;
  }
}

/** Match filesystem error codes without depending on platform-specific error messages. */
function hasCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === code
  );
}
