// Verifies release manifests bind every packaged artifact to its path, digest, platform and declared provenance.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CHANNELS,
  DEFAULT_FRESHNESS_DAYS,
  buildManifest,
  serializeManifest,
} from "../release-manifest.mjs";
import {
  SigningOutcome,
  SigningRefused,
  decideSigning,
  registerSigningBackend,
  signRelease,
} from "../sign-release.mjs";

const NOW = 1_800_000_000_000;

/** Measures the artifact or prompt surface under test. */ function measure(path) {
  return { digest: "a".repeat(64), size: path.length * 10 };
}

const config = {
  releaseVersion: "1.4.0",
  channel: "stable",
  releaseOrdinal: 11,
  sourceCommit: "b".repeat(40),
  schemaBaseline: "schemas-v1.0.0",
  migrationIds: ["001-initial", "002-project-ledger"],
  minUpgradeFromOrdinal: 5,
  rollbackEligibleOrdinals: [10, 9],
  revokedOrdinals: [8],
  artifacts: [
    { role: "sidecar", platform: "windows-x64", path: "dist/sidecar.exe" },
    { role: "app", platform: "windows-x64", path: "dist/app.exe" },
  ],
};

test("ADR-025 §1: the manifest enumerates every artifact with platform, size, and digest", () => {
  const manifest = buildManifest(config, { now: NOW, measure });

  assert.equal(manifest.releaseVersion, "1.4.0");
  assert.equal(manifest.channel, "stable");
  assert.equal(manifest.releaseOrdinal, 11);
  assert.equal(manifest.manifestVersion, 1);
  assert.equal(manifest.sourceCommit, "b".repeat(40));
  assert.deepEqual(manifest.migrationIds, ["001-initial", "002-project-ledger"]);
  assert.equal(manifest.artifacts.length, 2);
  for (const artifact of manifest.artifacts) {
    assert.equal(artifact.digest.length, 64);
    assert.equal(artifact.platform, "windows-x64");
    assert.ok(artifact.size > 0);
  }
});

test("ADR-025 §4: the manifest carries an issue time and a bounded freshness expiry", () => {
  const manifest = buildManifest(config, { now: NOW, measure });
  assert.equal(manifest.issuedAt, Math.floor(NOW / 1000));
  assert.equal(
    manifest.expiresAt - manifest.issuedAt,
    DEFAULT_FRESHNESS_DAYS * 24 * 60 * 60,
  );
  // Anti-freeze is only meaningful if the window actually closes.
  assert.ok(manifest.expiresAt > manifest.issuedAt);
});

test("duplicate artifact roles are refused, since accept-by-digest would be ambiguous", () => {
  assert.throws(
    () =>
      buildManifest(
        {
          ...config,
          artifacts: [
            { role: "sidecar", platform: "windows-x64", path: "a" },
            { role: "sidecar", platform: "windows-x64", path: "b" },
          ],
        },
        { now: NOW, measure },
      ),
    /duplicate artifact role/,
  );
});

test("an invalid channel or ordinal is refused rather than defaulted", () => {
  assert.throws(
    () => buildManifest({ ...config, channel: "production" }, { now: NOW, measure }),
    /channel must be one of/,
  );
  assert.throws(
    () => buildManifest({ ...config, releaseOrdinal: -1 }, { now: NOW, measure }),
    /releaseOrdinal/,
  );
  assert.throws(
    () => buildManifest({ ...config, artifacts: [] }, { now: NOW, measure }),
    /at least one artifact/,
  );
});

test("P10-02 binds the manifest to exact source, migrations, and closed config fields", () => {
  assert.throws(
    () => buildManifest({ ...config, sourceCommit: "main" }, { now: NOW, measure }),
    /sourceCommit/,
  );
  assert.throws(
    () => buildManifest({ ...config, migrationIds: ["001", "001"] }, { now: NOW, measure }),
    /duplicate/,
  );
  assert.throws(
    () => buildManifest({ ...config, unreviewed: true }, { now: NOW, measure }),
    /unknown field/,
  );
  assert.throws(
    () => buildManifest({ ...config, freshnessDays: 0 }, { now: NOW, measure }),
    /freshnessDays/,
  );
});

test("P10-02 rejects ambiguous rollback and artifact definitions", () => {
  assert.throws(
    () => buildManifest({ ...config, rollbackEligibleOrdinals: [10, 10] }, { now: NOW, measure }),
    /duplicate rollback/,
  );
  assert.throws(
    () => buildManifest({ ...config, rollbackEligibleOrdinals: [11] }, { now: NOW, measure }),
    /lower than releaseOrdinal/,
  );
  assert.throws(
    () => buildManifest(
      {
        ...config,
        artifacts: [
          { role: "sidecar", platform: "windows-x64", path: "same" },
          { role: "app", platform: "windows-x64", path: "same" },
        ],
      },
      { now: NOW, measure },
    ),
    /duplicate artifact path/,
  );
});

test("P10-02 accepts only bounded prior-ordinal authenticated revocations", () => {
  const manifest = buildManifest({ ...config, revokedOrdinals: [7, 3] }, { now: NOW, measure });
  assert.deepEqual(manifest.revokedOrdinals, [7, 3]);
  assert.throws(
    () => buildManifest({ ...config, revokedOrdinals: [8, 8] }, { now: NOW, measure }),
    /duplicate revokedOrdinal/,
  );
  assert.throws(
    () => buildManifest({ ...config, revokedOrdinals: [11] }, { now: NOW, measure }),
    /prior positive release ordinals/,
  );
  assert.throws(
    () => buildManifest({ ...config, revokedOrdinals: [10] }, { now: NOW, measure }),
    /cannot also be rollback eligible/,
  );
});

test("the channel vocabulary matches the Rust verifier", () => {
  // These are the same three names as `Channel` in app/src-tauri/src/release_trust.rs.
  assert.deepEqual(CHANNELS, ["dev", "canary", "stable"]);
});

test("serialization is deterministic so the signature stays over stable bytes", () => {
  const first = serializeManifest(buildManifest(config, { now: NOW, measure }));
  const second = serializeManifest(buildManifest(config, { now: NOW, measure }));
  assert.equal(first, second);

  // Rollback ordinals are sorted, so input order cannot change the signed bytes.
  const reordered = serializeManifest(
    buildManifest(
      { ...config, rollbackEligibleOrdinals: [9, 10] },
      { now: NOW, measure },
    ),
  );
  assert.equal(first, reordered);
});

test("ADR-025 §8: a release channel cannot fall back to an unsigned artifact", () => {
  const manifest = buildManifest(config, { now: NOW, measure });

  // No certificate configured on a release channel stops the pipeline.
  assert.throws(
    () => decideSigning(manifest, {}),
    (error) =>
      error instanceof SigningRefused &&
      error.code === "SIGNING_CREDENTIAL_UNAVAILABLE",
  );

  // And there is no override, even when one is explicitly requested.
  assert.throws(
    () => decideSigning(manifest, { certificateRef: "cert", allowUnsigned: true }),
    (error) =>
      error instanceof SigningRefused && error.code === "UNSIGNED_OVERRIDE_REFUSED",
  );

  // With a certificate it proceeds.
  assert.equal(
    decideSigning(manifest, { certificateRef: "cert" }).outcome,
    SigningOutcome.Signed,
  );
});

test("development builds may go unsigned, which is what keeps local work ungated", () => {
  const dev = buildManifest({ ...config, channel: "dev" }, { now: NOW, measure });
  const decision = decideSigning(dev, {});
  assert.equal(decision.outcome, SigningOutcome.SkippedDevelopment);
  assert.equal(decision.channel, "dev");
});

test("canary is a release channel and is held to the same rule as stable", () => {
  const canary = buildManifest({ ...config, channel: "canary" }, { now: NOW, measure });
  assert.throws(
    () => decideSigning(canary, {}),
    (error) => error.code === "SIGNING_CREDENTIAL_UNAVAILABLE",
  );
});

test("a malformed manifest refuses rather than being treated as a dev build", () => {
  assert.throws(
    () => decideSigning({}, {}),
    (error) => error instanceof SigningRefused && error.code === "MANIFEST_MALFORMED",
  );
});

test("P10-02: a configured credential cannot turn an absent backend into signing success", async () => {
  const manifest = buildManifest(config, { now: NOW, measure });
  await assert.rejects(
    () => signRelease(manifest, {
      certificateRef: "protected-ref",
      backend: "not-registered",
    }),
    (error) =>
      error instanceof SigningRefused && error.code === "SIGNING_BACKEND_UNAVAILABLE",
  );
});

test("P10-02: signing succeeds only with a complete publisher-bound receipt", async () => {
  const manifest = buildManifest(config, { now: NOW, measure });
  registerSigningBackend("complete-test-backend", {

    /** Produces the deterministic signature used by manifest verification. */ async sign() {
      return {
        publisher: "Orchestra",
        certificateSha256: "b".repeat(64),
        manifestDigest: "c".repeat(64),
        signatureDigest: "d".repeat(64),
      };
    },
  });
  const signed = await signRelease(manifest, {
    certificateRef: "protected-ref",
    backend: "complete-test-backend",
    publisher: "Orchestra",
    certificateSha256Pins: "b".repeat(64),
  });
  assert.equal(signed.outcome, SigningOutcome.Signed);
  assert.equal(signed.receipt.publisher, "Orchestra");

  registerSigningBackend("wrong-publisher-test-backend", {

    /** Produces the deterministic signature used by manifest verification. */ async sign() {
      return {
        publisher: "Another Publisher",
        certificateSha256: "b".repeat(64),
        manifestDigest: "c".repeat(64),
        signatureDigest: "d".repeat(64),
      };
    },
  });
  await assert.rejects(
    () => signRelease(manifest, {
      certificateRef: "protected-ref",
      backend: "wrong-publisher-test-backend",
      publisher: "Orchestra",
    }),
    (error) => error instanceof SigningRefused && error.code === "SIGNING_RECEIPT_INVALID",
  );
});
