/** Opaque realtime cursors encrypted with AES-GCM. Format/key version are authenticated, and decoded cursors must match the caller’s current authorization, scope, filter and snapshot generation. */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

import type {
  EncryptedFeedCursorOptions,
  FeedCursorBinding,
  FeedCursorCodec,
  FeedCursorOpenResult,
  FeedCursorState,
} from "../../application/index.js";

const ALGORITHM = "aes-256-gcm";
const FORMAT_VERSION = "v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** Node crypto adapter for ADR-022's opaque authorization-bound cursor port. */
export function createEncryptedFeedCursorCodec(
  options: EncryptedFeedCursorOptions,
): FeedCursorCodec {
  const active = loadKey(options.activeKeyVersion, options.keys);

  return {

    /** Validate state and seal it with the active key and fresh nonce, authenticating the format/key version as additional data. */
    seal(state): string {
      validateState(state);
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv(ALGORITHM, active.key, iv);
      cipher.setAAD(Buffer.from(`${FORMAT_VERSION}.${active.version}`, "utf8"));
      const ciphertext = Buffer.concat([
        cipher.update(JSON.stringify(state), "utf8"),
        cipher.final(),
      ]);
      return [
        FORMAT_VERSION,
        active.version,
        Buffer.from(iv).toString("base64url"),
        ciphertext.toString("base64url"),
        cipher.getAuthTag().toString("base64url"),
      ].join(".");
    },

    /** Authenticate/decrypt with the named key, then check caller binding and expiry; malformed or retired-key cursors share one invalid result. */
    open(cursor, expected, now): FeedCursorOpenResult {
      try {
        const [format, keyVersion, ivText, ciphertextText, tagText, extra] =
          cursor.split(".");
        if (
          format !== FORMAT_VERSION ||
          keyVersion === undefined ||
          ivText === undefined ||
          ciphertextText === undefined ||
          tagText === undefined ||
          extra !== undefined
        ) {
          return { status: "invalid" };
        }
        const selected = loadKey(keyVersion, options.keys);
        const iv = decodeBase64Url(ivText);
        const tag = decodeBase64Url(tagText);
        if (iv.byteLength !== IV_BYTES || tag.byteLength !== TAG_BYTES) {
          return { status: "invalid" };
        }
        const decipher = createDecipheriv(ALGORITHM, selected.key, iv);
        decipher.setAAD(Buffer.from(`${format}.${keyVersion}`, "utf8"));
        decipher.setAuthTag(tag);
        const plaintext = Buffer.concat([
          decipher.update(decodeBase64Url(ciphertextText)),
          decipher.final(),
        ]).toString("utf8");
        const state = parseState(JSON.parse(plaintext) as unknown);
        if (
          !sameBinding(state, expected) ||
          Date.parse(state.expiresAt) <= Date.parse(now)
        ) {
          return { status: "invalid" };
        }
        return { status: "valid", state };
      } catch {
        return { status: "invalid" };
      }
    },
  };
}

/** Resolve exactly the requested key version and require a 256-bit key. */
function loadKey(
  version: string,
  keys: Readonly<Record<string, Uint8Array>>,
): { readonly version: string; readonly key: Uint8Array } {
  const key = keys[version];
  if (key === undefined || key.byteLength !== 32) {
    throw new Error("feed cursor key must contain exactly 32 bytes");
  }
  return { version, key };
}

/** Require every identity, authorization, scope, filter and snapshot coordinate to match before resuming. */
function sameBinding(
  state: FeedCursorState,
  expected: FeedCursorBinding,
): boolean {
  return (
    state.tenantId === expected.tenantId &&
    state.subjectId === expected.subjectId &&
    state.authorizationGeneration === expected.authorizationGeneration &&
    state.scope.kind === expected.scope.kind &&
    state.scope.resourceId === expected.scope.resourceId &&
    state.filterHash === expected.filterHash &&
    state.snapshotGeneration === expected.snapshotGeneration
  );
}

/** Validate nonempty binding fields, decimal position and an expiry strictly after issuance. */
function validateState(state: FeedCursorState): void {
  if (
    !isNonEmpty(state.tenantId) ||
    !isNonEmpty(state.subjectId) ||
    !isNonEmpty(state.authorizationGeneration) ||
    !isNonEmpty(state.scope.resourceId) ||
    !isNonEmpty(state.filterHash) ||
    !isNonEmpty(state.snapshotGeneration) ||
    !/^(0|[1-9]\d*)$/.test(state.position) ||
    !Number.isFinite(Date.parse(state.issuedAt)) ||
    !Number.isFinite(Date.parse(state.expiresAt)) ||
    Date.parse(state.expiresAt) <= Date.parse(state.issuedAt)
  ) {
    throw new Error("invalid feed cursor state");
  }
}

/** Reconstruct only the known cursor fields and supported project/run scope before state validation. */
function parseState(value: unknown): FeedCursorState {
  if (!isRecord(value) || !isRecord(value.scope)) {
    throw new Error("invalid feed cursor");
  }
  const scopeKind = value.scope.kind;
  if (scopeKind !== "project" && scopeKind !== "run") {
    throw new Error("invalid feed cursor");
  }
  const state: FeedCursorState = {
    tenantId: requiredString(value.tenantId),
    subjectId: requiredString(value.subjectId),
    authorizationGeneration: requiredString(value.authorizationGeneration),
    scope: {
      kind: scopeKind,
      resourceId: requiredString(value.scope.resourceId),
    },
    filterHash: requiredString(value.filterHash),
    snapshotGeneration: requiredString(value.snapshotGeneration),
    position: requiredString(value.position),
    issuedAt: requiredString(value.issuedAt),
    expiresAt: requiredString(value.expiresAt),
  };
  validateState(state);
  return state;
}

/** Require nonempty cursor fields without coercing decoded JSON values. */
function requiredString(value: unknown): string {
  if (!isNonEmpty(value)) {
    throw new Error("invalid feed cursor");
  }
  return value;
}

/** Recognize nonempty string coordinates for cursor construction/parsing. */
function isNonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/** Exclude arrays and null from decoded cursor objects. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reject characters outside the unpadded base64url alphabet before byte decoding. */
function decodeBase64Url(value: string): Buffer {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) {
    throw new Error("invalid base64url");
  }
  return Buffer.from(value, "base64url");
}
