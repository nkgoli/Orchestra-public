// Guards release invocation so signing and publication run only for an admitted phase-exit tag and exact manifest.
import assert from "node:assert/strict";
import test from "node:test";

import { buildReleaseInvocation } from "../release-invocation.mjs";

const template = {
  releaseVersion: "0.0.1",
  channel: "stable",
  releaseOrdinal: 1,
  schemaBaseline: "schemas-v1.0.0",
  migrationIds: [],
  minUpgradeFromOrdinal: 0,
  rollbackEligibleOrdinals: [],
  revokedOrdinals: [],
  freshnessDays: 30,
  timeRecovery: false,
  msix: {
    direct: { identityName: "Orchestra.Desktop", publisher: "CN=Orchestra", publisherDisplayName: "Orchestra" },
    store: null,
  },
};
const identity = {
  sourceCommit: "a".repeat(40),
  generatedAt: "2026-08-30T00:00:00.000Z",
  builderId: "github:orchestra:windows-release",
  invocationId: "github:123:1",
  runtimePackBaseUrl: "https://downloads.example.invalid/orchestra/0.0.1/windows-x64/",
  msixDistributionBaseUrl: "https://downloads.example.invalid/orchestra/windows/stable/",
};

test("P10-02 creates one closed release invocation from reviewed and run-specific inputs", () => {
  assert.deepEqual(buildReleaseInvocation(template, identity), { ...template, ...identity });
});

test("P10-02 refuses missing, ambient, or malformed release identity", () => {
  assert.throws(() => buildReleaseInvocation({ ...template, extra: true }, identity), /closed contract/);
  assert.throws(() => buildReleaseInvocation(template, { ...identity, sourceCommit: "HEAD" }), /sourceCommit/);
  assert.throws(
    () => buildReleaseInvocation(template, { ...identity, generatedAt: "2026-08-30" }),
    /exact UTC ISO/,
  );
});

test("ADR-329 refuses a missing or malformed MSIX identity or download folder", () => {
  const { msix: _msix, ...withoutMsix } = template;
  assert.throws(() => buildReleaseInvocation(withoutMsix, identity), /closed contract/);
  assert.throws(
    () => buildReleaseInvocation({ ...template, msix: { ...template.msix, direct: { ...template.msix.direct, publisher: "Orchestra" } } }, identity),
    /certificate subject/,
  );
  assert.throws(
    () => buildReleaseInvocation(template, { ...identity, msixDistributionBaseUrl: "https://downloads.example.invalid/latest?x=1" }),
    /exact HTTPS directory URL/,
  );
});

test("P10-02 refuses ambiguous migration and rollback policy", () => {
  assert.throws(
    () => buildReleaseInvocation({ ...template, migrationIds: ["m1", "m1"] }, identity),
    /migrationIds/,
  );
  assert.throws(
    () => buildReleaseInvocation({ ...template, rollbackEligibleOrdinals: [1] }, identity),
    /rollbackEligibleOrdinals/,
  );
});
