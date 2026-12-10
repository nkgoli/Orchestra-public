/** Private operator records authorize exact continuation while retaining unknown outcomes. They are not agent-authored receipts or authentication proofs. */
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";

/** Digest raw retained bytes or a canonical structured authority value. */
export function operatorDigest(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Canonicalize the full authority value without depending on object member insertion order. */
export function operatorAuthorityDigest(value: unknown): string {
  const canonical = (item: unknown): unknown => Array.isArray(item) ? item.map(canonical)
    : item !== null && typeof item === "object" ? Object.fromEntries(Object.entries(item)
      .filter(([, child]) => child !== undefined).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, child]) => [key, canonical(child)])) : item;
  return operatorDigest(JSON.stringify(canonical(value)) ?? "null");
}

/** Read only a fixed private file, rejecting links and bounding both metadata and actual bytes. */
export async function readOperatorFile(directory: string, name: "operator-continuation.json" | "connection.json", limit: number): Promise<Buffer | undefined> {
  try {
    const parent = await lstat(directory);
    const path = join(directory, name);
    const stat = await lstat(path);
    if (!parent.isDirectory() || parent.isSymbolicLink() || !stat.isFile() || stat.isSymbolicLink() || stat.size > limit) {
      throw new Error("OPERATOR_CONTINUATION_INVALID");
    }
    const bytes = await readFile(path);
    if (bytes.length > limit) throw new Error("OPERATOR_CONTINUATION_INVALID");
    return bytes;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Require a closed operator record vocabulary; arbitrary caller fields never broaden admission. */
export function operatorObject(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || Object.keys(value).some(key => !keys.includes(key))) {
    throw new Error("OPERATOR_CONTINUATION_INVALID");
  }
  return value as Record<string, unknown>;
}

/** Shared human custody metadata describes the explicit request; it is not cryptographic authentication. */
export function assertOperatorMetadata(record: Record<string, unknown>): void {
  if (record["policy"] !== "continueWithoutReplay" || record["outcome"] !== "unknown" ||
      typeof record["authorizationRef"] !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/u.test(record["authorizationRef"]) ||
      typeof record["authorizedAt"] !== "string" || !Number.isFinite(Date.parse(record["authorizedAt"]))) {
    throw new Error("OPERATOR_CONTINUATION_INVALID");
  }
}
