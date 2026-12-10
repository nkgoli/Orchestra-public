/**
 * ADR-043/353: issuer trust records for context receipts and checkpoints. This installation's key signs; keys that
 * arrived with imported projects only verify. A key's ID is derived from its own public bytes, so an archive cannot
 * claim this installation's key ID for a different key.
 */
import { createHash, createPublicKey, type KeyObject } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ContextSigningTrustPort } from "../../ports/index.js";
import { ProjectArchiveError } from "./archive-container.js";

/** The ID of a context signing key: the start of the SHA-256 of its public SPKI bytes. */
export function contextSigningKeyId(publicKey: KeyObject): string {
  const der = publicKey.export({ format: "der", type: "spki" });
  return `context-key:${createHash("sha256").update(der).digest("hex").slice(0, 24)}`;
}

interface TrustedKey {
  readonly keyId: string;
  readonly publicKey: string;
  readonly projectId: string;
}

const MAX_TRUSTED_KEYS = 1_000;

/** The installation key plus verification-only keys kept in one small file. */
export class FileContextSigningTrust implements ContextSigningTrustPort {
  readonly #path: string;
  readonly #current: { readonly keyId: string; readonly publicKey: KeyObject };
  readonly #trusted = new Map<string, { readonly record: TrustedKey; readonly key: KeyObject }>();
  #writes: Promise<void> = Promise.resolve();

  private constructor(path: string, current: { readonly keyId: string; readonly publicKey: KeyObject }) {
    this.#path = path;
    this.#current = current;
  }

  /** Load the imported keys; a damaged record is skipped rather than trusted, and the file is rewritten on the next import. */
  static async open(path: string, current: { readonly keyId: string; readonly publicKey: KeyObject }): Promise<FileContextSigningTrust> {
    const trust = new FileContextSigningTrust(path, current);
    let stored: unknown;
    try { stored = JSON.parse(await readFile(path, "utf8")); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return trust;
      stored = undefined;
    }
    const keys = typeof stored === "object" && stored !== null && (stored as { version?: unknown }).version === 1
      ? (stored as { keys?: unknown }).keys : undefined;
    for (const entry of Array.isArray(keys) ? keys.slice(0, MAX_TRUSTED_KEYS) : []) {
      try { trust.#admit(entry as TrustedKey); } catch { /* not trusted */ }
    }
    return trust;
  }

  /** This installation's public key, the only one that signs. */
  currentKey(): { readonly keyId: string; readonly publicKey: string } {
    return { keyId: this.#current.keyId, publicKey: this.#current.publicKey.export({ format: "der", type: "spki" }).toString("base64url") };
  }

  /** The key that verifies `keyId`: this installation's or a trusted imported one. */
  verificationKey(keyId: string): KeyObject | undefined {
    return keyId === this.#current.keyId ? this.#current.publicKey : this.#trusted.get(keyId)?.key;
  }

  /** Record a verification-only key after proving its ID is its own; an existing key is kept. */
  async trust(input: { readonly projectId: string; readonly keyId: string; readonly publicKey: string }): Promise<void> {
    if (input.keyId === this.#current.keyId || this.#trusted.has(input.keyId)) {
      this.#parse(input);
      return;
    }
    if (this.#trusted.size >= MAX_TRUSTED_KEYS) throw new ProjectArchiveError("PROJECT_ARCHIVE_KEYS_FULL");
    this.#admit(input);
    const write = this.#writes.then(() => this.#persist());
    this.#writes = write.catch(() => undefined);
    await write;
  }

  /** Parse an Ed25519 SPKI key and require the stated ID to be the key's own. */
  #parse(input: { readonly keyId: string; readonly publicKey: string }): KeyObject {
    let key: KeyObject;
    try { key = createPublicKey({ key: Buffer.from(input.publicKey, "base64url"), format: "der", type: "spki" }); } catch {
      throw new ProjectArchiveError("PROJECT_ARCHIVE_KEY_INVALID");
    }
    if (key.asymmetricKeyType !== "ed25519" || contextSigningKeyId(key) !== input.keyId) throw new ProjectArchiveError("PROJECT_ARCHIVE_KEY_INVALID");
    return key;
  }

  #admit(input: TrustedKey): void {
    if (typeof input.projectId !== "string" || input.projectId.length === 0) throw new ProjectArchiveError("PROJECT_ARCHIVE_KEY_INVALID");
    const key = this.#parse(input);
    this.#trusted.set(input.keyId, { record: { keyId: input.keyId, publicKey: input.publicKey, projectId: input.projectId }, key });
  }

  /** Write the whole record beside the file, then rename it over. */
  async #persist(): Promise<void> {
    await mkdir(dirname(this.#path), { recursive: true });
    const partial = `${this.#path}.${process.pid}.partial`;
    await writeFile(partial, `${JSON.stringify({ version: 1, keys: [...this.#trusted.values()].map(({ record }) => record) })}\n`, { mode: 0o600 });
    try { await rename(partial, this.#path); } catch (error) { await rm(partial, { force: true }); throw error; }
  }
}
