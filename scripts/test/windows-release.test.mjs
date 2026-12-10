// Exercises Windows release assembly with deterministic artifacts, manifests and signer boundaries.
import assert from "node:assert/strict";
import test from "node:test";

import {
  fixedReleasePaths,
  msixPackages,
  validateReleaseBuildPins,
  validateReleaseInvocation,
  validateReleaseTrustPinReceipt,
} from "../windows-release.mjs";

const config = {
  releaseVersion: "0.0.1",
  channel: "stable",
  releaseOrdinal: 1,
  sourceCommit: "b".repeat(40),
  schemaBaseline: "schemas-v1.0.0",
  migrationIds: [],
  minUpgradeFromOrdinal: 0,
  rollbackEligibleOrdinals: [],
  revokedOrdinals: [],
  freshnessDays: 30,
  timeRecovery: false,
  generatedAt: "2026-08-29T12:00:00.000Z",
  builderId: "github:release-windows",
  invocationId: "run:1-attempt:1",
  runtimePackBaseUrl: "https://downloads.example.invalid/orchestra/0.0.1/windows-x64/",
  msix: {
    direct: { identityName: "Orchestra.Desktop", publisher: "CN=Orchestra", publisherDisplayName: "Orchestra" },
    store: null,
  },
  msixDistributionBaseUrl: "https://downloads.example.invalid/orchestra/windows/stable/",
};

const context = {
  platform: "win32",
  arch: "x64",
  sourceCommit: config.sourceCommit,
  ref: "refs/tags/phase10-rc.1",
  refType: "tag",
  workspaceClean: true,
};

test("P10-02 admits only the exact clean immutable Phase 10 release context", () => {
  assert.doesNotThrow(() => validateReleaseInvocation(config, context));
  assert.doesNotThrow(() =>
    validateReleaseInvocation({ ...config, releaseOrdinal: 2, timeRecovery: true }, context),
  );
  for (const changed of [
    { ref: "refs/heads/main" },
    { ref: "refs/tags/phase10-exit" },
    { ref: "refs/tags/phase10-rc.0" },
    { ref: "refs/tags/phase10-rc.01" },
    { refType: "branch" },
    { sourceCommit: "c".repeat(40) },
    { workspaceClean: false },
    { platform: "linux" },
    { arch: "arm64" },
  ]) {
    assert.throws(() => validateReleaseInvocation(config, { ...context, ...changed }));
  }
});

test("ADR-329 packs the direct download always and the Store package only with its reserved identity", () => {
  assert.deepEqual(msixPackages(config).map(({ role }) => role), ["installerMsixDirect"]);
  const store = { identityName: "12345Orchestra.Orchestra", publisher: "CN=00000000-0000-4000-8000-000000000001", publisherDisplayName: "Orchestra" };
  const withStore = { ...config, msix: { ...config.msix, store } };
  assert.doesNotThrow(() => validateReleaseInvocation(withStore, context));
  assert.deepEqual(msixPackages(withStore).map(({ role, identity }) => [role, identity.identityName]), [
    ["installerMsixDirect", "Orchestra.Desktop"],
    ["installerMsixStore", "12345Orchestra.Orchestra"],
  ]);
  assert.throws(() => validateReleaseInvocation({ ...config, msixDistributionBaseUrl: undefined }, context));
  assert.throws(() => validateReleaseInvocation({ ...config, releaseVersion: "70000.0.0" }, context));
});

test("P10-02 uses a fixed complete Windows payload vocabulary", () => {
  const paths = fixedReleasePaths("C:\\repo");
  assert.deepEqual(paths.sourcePayload.map(({ role }) => role), [
    "desktop",
    "sidecar",
    "previewNode",
    "runner",
    "agentNode",
  ]);
  assert.deepEqual(paths.stagedPayload.map(({ role }) => role), [
    "desktop",
    "sidecar",
    "previewNode",
    "runner",
    "agentNode",
  ]);
  assert.deepEqual(paths.sourceResources.map(({ role }) => role), [
    "agentRuntimeManifest",
  ]);
  assert.deepEqual(paths.stagedResources.map(({ role }) => role), [
    "agentRuntimeManifest",
  ]);
  assert.deepEqual(paths.sourceRuntimePacks.map(({ role }) => role), [
    "agentRuntimePackCore",
    "agentRuntimePackMcp",
  ]);
  assert.deepEqual(paths.stagedRuntimePacks.map(({ role }) => role), [
    "agentRuntimePackCore",
    "agentRuntimePackMcp",
  ]);
  assert.ok(paths.sourcePayload.every(({ path }) => path.startsWith(paths.root)));
  assert.ok(paths.stagedPayload.every(({ path }) => path.startsWith(paths.stageRoot)));
  assert.ok(paths.sourceResources.every(({ path }) => path.startsWith(paths.root)));
  assert.ok(paths.stagedResources.every(({ path }) => path.startsWith(paths.stageRoot)));
  assert.match(paths.timeRecoveryStatement, /trusted-time-recovery\.json$/u);
  assert.match(paths.timeRecoverySignature, /trusted-time-recovery\.json\.p7$/u);
});

test("P10-02 rejects development channels and unreviewed release inputs", () => {
  assert.throws(
    () => validateReleaseInvocation({ ...config, channel: "dev" }, context),
    /must be stable/,
  );
  assert.throws(
    () => validateReleaseInvocation({ ...config, channel: "canary" }, context),
    /must be stable/,
  );
  assert.throws(
    () => validateReleaseInvocation({ ...config, extra: true }, context),
    /unknown field/,
  );
  assert.throws(
    () => validateReleaseInvocation({ ...config, timeRecovery: "yes" }, context),
    /explicit boolean/,
  );
});

test("P10-02 release builds require closed distinct root, stable, and time-recovery pins", () => {
  const pins = {
    ORCHESTRA_RELEASE_ROOT_SHA256: "a".repeat(64),
    ORCHESTRA_RELEASE_STABLE_CERT_SHA256: `${"b".repeat(64)},${"c".repeat(64)}`,
    ORCHESTRA_RELEASE_TIME_RECOVERY_CERT_SHA256: "d".repeat(64),
  };
  assert.doesNotThrow(() => validateReleaseBuildPins(pins));
  const receipt = {
    rootSha256Pins: ["a".repeat(64)],
    stableLeafSha256Pins: ["c".repeat(64), "b".repeat(64)],
    timeRecoveryLeafSha256Pins: ["d".repeat(64)],
  };
  assert.doesNotThrow(() => validateReleaseTrustPinReceipt(receipt, pins));
  assert.throws(() =>
    validateReleaseTrustPinReceipt(
      { ...receipt, stableLeafSha256Pins: ["e".repeat(64)] },
      pins,
    ),
  );
  for (const environment of [
    {},
    {
      ORCHESTRA_RELEASE_ROOT_SHA256: "A".repeat(64),
      ORCHESTRA_RELEASE_STABLE_CERT_SHA256: "b".repeat(64),
      ORCHESTRA_RELEASE_TIME_RECOVERY_CERT_SHA256: "c".repeat(64),
    },
    {
      ORCHESTRA_RELEASE_ROOT_SHA256: "a".repeat(64),
      ORCHESTRA_RELEASE_STABLE_CERT_SHA256: "b".repeat(63),
      ORCHESTRA_RELEASE_TIME_RECOVERY_CERT_SHA256: "c".repeat(64),
    },
    {
      ORCHESTRA_RELEASE_ROOT_SHA256: "a".repeat(64),
      ORCHESTRA_RELEASE_STABLE_CERT_SHA256: "b".repeat(64),
      ORCHESTRA_RELEASE_TIME_RECOVERY_CERT_SHA256: "b".repeat(64),
    },
    {
      ORCHESTRA_RELEASE_ROOT_SHA256: "a".repeat(64),
      ORCHESTRA_RELEASE_STABLE_CERT_SHA256: "a".repeat(64),
      ORCHESTRA_RELEASE_TIME_RECOVERY_CERT_SHA256: "c".repeat(64),
    },
  ]) {
    assert.throws(() => validateReleaseBuildPins(environment));
  }
});
