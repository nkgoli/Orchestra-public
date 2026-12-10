// Verifies recovery projections describe recorded deadlines consistently without treating wall-clock drift as authority.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  buildTimeRecoveryStatement,
  serializeTimeRecoveryStatement,
} from "../time-recovery-statement.mjs";

/** Builds the recovery statement manifest used by the contract. */ function manifest(overrides = {}) {
  return `${JSON.stringify({
    manifestVersion: 1,
    releaseVersion: "2.0.0",
    channel: "stable",
    releaseOrdinal: 12,
    issuedAt: 1_800_000_000,
    expiresAt: 1_802_592_000,
    ...overrides,
  })}\n`;
}

test("ADR-025 time recovery binds exact higher-manifest bytes and only its issue time", () => {
  const bytes = manifest();
  const statement = buildTimeRecoveryStatement(bytes);
  assert.deepEqual(statement, {
    statementVersion: 1,
    channel: "stable",
    releaseOrdinal: 12,
    manifestSha256: createHash("sha256").update(bytes).digest("hex"),
    recoveredTrustedTime: 1_800_000_000,
  });
  assert.equal(serializeTimeRecoveryStatement(statement), `${JSON.stringify(statement, null, 2)}\n`);
  assert.notEqual(
    buildTimeRecoveryStatement(`${bytes} `).manifestSha256,
    statement.manifestSha256,
  );
});

test("ADR-025 time recovery refuses malformed, development, and non-release manifests", () => {
  for (const value of [
    "",
    "not-json",
    manifest({ manifestVersion: 2 }),
    manifest({ channel: "dev" }),
    manifest({ releaseOrdinal: 0 }),
    manifest({ issuedAt: -1 }),
    manifest({ expiresAt: 1_800_000_000 }),
  ]) {
    assert.throws(() => buildTimeRecoveryStatement(value));
  }
});

test("ADR-025 time recovery serialization is a closed deterministic contract", () => {
  const statement = buildTimeRecoveryStatement(manifest());
  assert.throws(() => serializeTimeRecoveryStatement({ ...statement, localOverride: true }));
  assert.throws(() =>
    serializeTimeRecoveryStatement({ ...statement, manifestSha256: "A".repeat(64) }),
  );
  assert.throws(() => serializeTimeRecoveryStatement({ ...statement, recoveredTrustedTime: -1 }));
});
