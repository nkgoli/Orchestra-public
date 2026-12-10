/** Sign remote authority/package preimages and verify them against configured public keys. Persist the local signing identity separately from operational diagnostics and transport credentials. */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";

import type { RemoteProjectContextCryptography } from "../../domain/index.js";

export interface StoredRemoteSigningIdentity {
  readonly schemaVersion: 1;
  readonly keyId: string;
  readonly privateKeyPem: string;
  readonly publicKeyPem: string;
}

/** Production Ed25519 signer/verifier for remote authority and package manifests. */
export class Ed25519RemoteProjectCryptography
  implements RemoteProjectContextCryptography
{
  readonly #signingKey: KeyObject | undefined;
  readonly #signingKeyId: string | undefined;
  readonly #trustedKeys: ReadonlyMap<string, KeyObject>;

  /** Load an optional signing key and index trusted public keys by their SPKI digest, including the signing key’s own public half. */
  constructor(input: {
    readonly privateKeyPem?: string;
    readonly publicKeys: readonly string[];
  }) {
    this.#signingKey = input.privateKeyPem === undefined
      ? undefined
      : createPrivateKey(input.privateKeyPem);
    const signingPublic = this.#signingKey === undefined
      ? undefined
      : createPublicKey(this.#signingKey);
    this.#signingKeyId = signingPublic === undefined
      ? undefined
      : remotePublicKeyId(signingPublic);
    const trusted = new Map<string, KeyObject>();
    for (const pem of input.publicKeys) {
      const key = createPublicKey(pem);
      trusted.set(remotePublicKeyId(key), key);
    }
    if (signingPublic !== undefined) {
      trusted.set(this.#signingKeyId!, signingPublic);
    }
    this.#trustedKeys = trusted;
  }

  /** Hash the exact supplied preimage using the prefixed SHA-256 spelling expected by remote manifests. */
  digest(preimage: string | Uint8Array): string {
    return `sha256:${createHash("sha256").update(preimage).digest("hex")}`;
  }

  /** Sign the supplied UTF-8 preimage with the configured local identity; a verifier-only instance cannot sign. */
  sign(preimage: string): {
    readonly signingKeyId: string;
    readonly issuerSignature: string;
  } {
    if (this.#signingKey === undefined || this.#signingKeyId === undefined) {
      throw new Error("REMOTE_SIGNING_KEY_UNAVAILABLE");
    }
    return {
      signingKeyId: this.#signingKeyId,
      issuerSignature: sign(
        null,
        Buffer.from(preimage, "utf8"),
        this.#signingKey,
      ).toString("base64"),
    };
  }

  /** Reject unknown signing identities or noncanonical base64 before verifying the signature over the exact preimage. */
  verify(input: {
    readonly preimage: string;
    readonly signingKeyId: string;
    readonly issuerSignature: string;
  }): boolean {
    const key = this.#trustedKeys.get(input.signingKeyId);
    if (key === undefined || !isCanonicalBase64(input.issuerSignature)) {
      return false;
    }
    return verify(
      null,
      Buffer.from(input.preimage, "utf8"),
      key,
      Buffer.from(input.issuerSignature, "base64"),
    );
  }
}

/** Validate an existing identity or generate one only on absence, then rename a private-mode temporary file into place; callers must coordinate concurrent creation. */
export async function loadOrCreateRemoteSigningIdentity(
  path: string,
): Promise<StoredRemoteSigningIdentity> {
  if (!isAbsolute(path)) {
    throw new Error("remote signing identity path must be absolute");
  }
  try {
    return validateStoredIdentity(
      JSON.parse(await readFile(path, "utf8")) as unknown,
    );
  } catch (error) {

    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw error;
  }
  const pair = generateKeyPairSync("ed25519");
  const privateKeyPem = pair.privateKey.export({
    type: "pkcs8",
    format: "pem",
  }).toString();
  const publicKeyPem = pair.publicKey.export({
    type: "spki",
    format: "pem",
  }).toString();
  const identity: StoredRemoteSigningIdentity = {
    schemaVersion: 1,
    keyId: remotePublicKeyId(pair.publicKey),
    privateKeyPem,
    publicKeyPem,
  };
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(identity)}\n`, { mode: 0o600 });
  await rename(temporary, path);
  await chmod(path, 0o600).catch(() => undefined);
  return identity;
}

/** Derive the stable key identifier from the public key’s DER-encoded SPKI bytes. */
export function remotePublicKeyId(key: KeyObject | string): string {
  const publicKey = typeof key === "string" ? createPublicKey(key) : key;
  const der = publicKey.export({ type: "spki", format: "der" });
  return `ed25519:${createHash("sha256").update(der).digest("hex")}`;
}

/** Require the stored private key, public key and identifier to resolve to the same public identity. */
function validateStoredIdentity(value: unknown): StoredRemoteSigningIdentity {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("REMOTE_SIGNING_IDENTITY_INVALID");
  }
  const record = value as Record<string, unknown>;
  if (
    record.schemaVersion !== 1 ||
    typeof record.keyId !== "string" ||
    typeof record.privateKeyPem !== "string" ||
    typeof record.publicKeyPem !== "string"
  ) {
    throw new Error("REMOTE_SIGNING_IDENTITY_INVALID");
  }
  const privateKey = createPrivateKey(record.privateKeyPem);
  const derivedPublic = createPublicKey(privateKey);
  const configuredPublic = createPublicKey(record.publicKeyPem);
  const keyId = remotePublicKeyId(derivedPublic);
  if (
    record.keyId !== keyId ||
    remotePublicKeyId(configuredPublic) !== keyId
  ) {
    throw new Error("REMOTE_SIGNING_IDENTITY_INVALID");
  }
  return {
    schemaVersion: 1,
    keyId,
    privateKeyPem: record.privateKeyPem,
    publicKeyPem: record.publicKeyPem,
  };
}

/** Bound the signature spelling and require a lossless base64 decode/encode round trip. */
function isCanonicalBase64(value: string): boolean {
  if (value.length === 0 || value.length > 512 || value.length % 4 !== 0) {
    return false;
  }
  try {
    return Buffer.from(value, "base64").toString("base64") === value;
  } catch {
    return false;
  }
}
