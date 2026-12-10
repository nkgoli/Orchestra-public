#!/usr/bin/env node

/**
 * ADR-025 section 4 — create the content for a separately signed trusted-time
 * recovery statement. The statement is exceptional release metadata: it binds one
 * exact higher-ordinal manifest and authorizes resetting the floor only to that
 * manifest's authenticated issue time.
 */

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

export const TIME_RECOVERY_STATEMENT_VERSION = 1;

const CHANNELS = new Set(["canary", "stable"]);
const SHA256 = /^[0-9a-f]{64}$/u;

/** Rejects non-object statements and undeclared fields; required values are checked by the serializer. */
function exactKeys(value, allowed, subject) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${subject} must be an object`);
  }
  if (Object.keys(value).some((key) => !allowed.includes(key))) {
    throw new Error(`${subject} contains an unknown field`);
  }
}

/** Copies supplied text or bytes so the statement digest covers the exact serialized manifest. */
function manifestBytes(value) {
  if (typeof value === "string") return Buffer.from(value, "utf8");
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return Buffer.from(value);
  throw new Error("release manifest bytes are required");
}

/** Binds recovery time to a manifest digest and issue time after checking its release coordinates; signing happens separately. */
export function buildTimeRecoveryStatement(releaseManifestBytes) {
  const bytes = manifestBytes(releaseManifestBytes);
  if (bytes.length === 0) throw new Error("release manifest bytes are required");
  let manifest;
  try {
    manifest = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("release manifest is malformed");
  }
  if (
    manifest?.manifestVersion !== 1 ||
    !CHANNELS.has(manifest.channel) ||
    !Number.isSafeInteger(manifest.releaseOrdinal) ||
    manifest.releaseOrdinal < 1 ||
    !Number.isSafeInteger(manifest.issuedAt) ||
    manifest.issuedAt < 0 ||
    !Number.isSafeInteger(manifest.expiresAt) ||
    manifest.expiresAt <= manifest.issuedAt
  ) {
    throw new Error("release manifest cannot authorize time recovery");
  }
  return {
    statementVersion: TIME_RECOVERY_STATEMENT_VERSION,
    channel: manifest.channel,
    releaseOrdinal: manifest.releaseOrdinal,
    manifestSha256: createHash("sha256").update(bytes).digest("hex"),
    recoveredTrustedTime: manifest.issuedAt,
  };
}

/** Validates statement fields and emits deterministic key order with a trailing newline. */
export function serializeTimeRecoveryStatement(statement) {
  exactKeys(
    statement,
    [
      "statementVersion",
      "channel",
      "releaseOrdinal",
      "manifestSha256",
      "recoveredTrustedTime",
    ],
    "time recovery statement",
  );
  if (
    statement.statementVersion !== TIME_RECOVERY_STATEMENT_VERSION ||
    !CHANNELS.has(statement.channel) ||
    !Number.isSafeInteger(statement.releaseOrdinal) ||
    statement.releaseOrdinal < 1 ||
    !SHA256.test(statement.manifestSha256 ?? "") ||
    !Number.isSafeInteger(statement.recoveredTrustedTime) ||
    statement.recoveredTrustedTime < 0
  ) {
    throw new Error("time recovery statement is malformed");
  }
  const ordered = {
    statementVersion: statement.statementVersion,
    channel: statement.channel,
    releaseOrdinal: statement.releaseOrdinal,
    manifestSha256: statement.manifestSha256,
    recoveredTrustedTime: statement.recoveredTrustedTime,
  };
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

/** Reads a required named CLI value and rejects a missing flag or trailing flag without a value. */
function argument(argv, name) {
  const index = argv.indexOf(name);
  if (index < 0 || index + 1 >= argv.length) throw new Error(`missing ${name}`);
  return argv[index + 1];
}

/** Creates an unsigned recovery statement from manifest bytes and refuses to overwrite the destination. */
function main(argv) {
  const manifestPath = argument(argv, "--manifest");
  const statement = buildTimeRecoveryStatement(readFileSync(manifestPath));
  writeFileSync(
    argument(argv, "--out"),
    serializeTimeRecoveryStatement(statement),
    { flag: "wx" },
  );
  process.stdout.write(
    `trusted-time recovery statement: ${statement.channel} ordinal ${statement.releaseOrdinal}\n`,
  );
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}`) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`trusted-time recovery statement refused — ${error.message}\n`);
    process.exitCode = 1;
  }
}
