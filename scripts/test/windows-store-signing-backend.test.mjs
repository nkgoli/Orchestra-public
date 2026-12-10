// Verifies the Windows Store signer receives only admitted artifacts and returns digest-bound signing evidence.
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";

import { sha256File } from "../release-manifest.mjs";
import {
  WindowsSigningError,
  createWindowsStoreSigningBackend,
  signNativeArtifacts,
  signTimeRecoveryStatement,
} from "../windows-store-signing-backend.mjs";

const certificateRef = "a".repeat(40);
const certificateSha256 = "b".repeat(64);

const identity = async () => ({ publisher: "Orchestra", certificateSha256, timestamped: true });

test("P10-02 signs and verifies every native artifact before manifest measurement", async () => {
  const root = await mkdtemp(join(tmpdir(), "orchestra-native-signing-"));
  const executable = join(root, "orchestra.exe");
  await writeFile(executable, "unsigned");
  const calls = [];
  const result = await signNativeArtifacts(
    { artifacts: [{ role: "desktop", path: executable }] },
    {
      platform: "win32",
      certificateRef,
      signtoolPath: "C:\\sdk\\signtool.exe",
      timestampUrl: "https://timestamp.example.test",
      publisher: "Orchestra",
      certificateSha256Pins: certificateSha256,
      inspect: identity,
      run: async (_command, args) => {
        calls.push(args);
        if (args[0] === "sign") await writeFile(executable, "signed");
      },
    },
  );
  assert.deepEqual(calls.map((args) => args[0]), ["sign", "verify"]);
  assert.equal(result.artifacts[0].digest, sha256File(executable));
});

test("P10-02 seals the final manifest only after native signatures match its digests", async () => {
  const root = await mkdtemp(join(tmpdir(), "orchestra-manifest-signing-"));
  const executable = join(root, "orchestra.exe");
  const manifestPath = join(root, "release-manifest.json");
  const signatureDirectory = join(root, "signatures");
  await writeFile(executable, "signed-native");
  await writeFile(manifestPath, '{"release":"final"}\n');
  const digest = sha256File(executable);

  const size = (await readFile(executable)).length;
  const calls = [];
  const backend = createWindowsStoreSigningBackend({
    platform: "win32",
    publisher: "Orchestra",
    signtoolPath: "C:\\sdk\\signtool.exe",
    timestampUrl: "https://timestamp.example.test",
    certificateSha256Pins: certificateSha256,
    inspect: identity,
    inspectDetached: identity,
    run: async (_command, args) => {
      calls.push(args);
      if (args[0] === "sign" && args.includes("/p7")) {
        const output = args[args.indexOf("/p7") + 1];
        await writeFile(join(output, `${basename(manifestPath)}.p7`), "signature");
      }
    },
  });
  const receipt = await backend.sign({
    manifest: { artifacts: [{ role: "desktop", size, digest }] },
    artifacts: [{ role: "desktop", size, digest }],
    certificateRef,
    signingPlan: {
      manifestPath,
      signatureDirectory,
      artifacts: [{ role: "desktop", path: executable }],
    },
  });
  assert.deepEqual(calls.map((args) => args[0]), ["verify", "sign", "timestamp", "verify"]);
  assert.equal(receipt.publisher, "Orchestra");
  assert.equal(receipt.certificateSha256, certificateSha256);
  assert.equal(receipt.manifestDigest, sha256File(manifestPath));
  assert.equal(receipt.nativeArtifactRoles[0], "desktop");
});

test("P10-02 refuses missing providers, invalid plans, and post-signing digest drift", async () => {
  await assert.rejects(
    () => signNativeArtifacts(
      { artifacts: [{ role: "desktop", path: "orchestra.exe" }] },
      {
        platform: "linux",
        certificateRef,
        signtoolPath: "signtool.exe",
        timestampUrl: "https://timestamp.example.test",
        publisher: "Orchestra",
        certificateSha256Pins: certificateSha256,
      },
    ),
    (error) => error instanceof WindowsSigningError && error.code === "WINDOWS_SIGNING_REQUIRED",
  );

  const root = await mkdtemp(join(tmpdir(), "orchestra-signing-drift-"));
  const executable = join(root, "orchestra.exe");
  const manifestPath = join(root, "release-manifest.json");
  await writeFile(executable, "changed");
  await writeFile(manifestPath, "{}\n");
  const backend = createWindowsStoreSigningBackend({
    platform: "win32",
    publisher: "Orchestra",
    signtoolPath: "C:\\sdk\\signtool.exe",
    timestampUrl: "https://timestamp.example.test",
    certificateSha256Pins: certificateSha256,
    inspect: identity,
    inspectDetached: identity,
    run: async () => {},
  });
  await assert.rejects(
    () => backend.sign({
      manifest: { artifacts: [{ role: "desktop", size: 7, digest: "0".repeat(64) }] },
      artifacts: [{ role: "desktop", size: 7, digest: "0".repeat(64) }],
      certificateRef,
      signingPlan: {
        manifestPath,
        signatureDirectory: join(root, "signatures"),
        artifacts: [{ role: "desktop", path: executable }],
      },
    }),
    (error) =>
      error instanceof WindowsSigningError &&
      error.code === "SIGNED_ARTIFACT_MANIFEST_MISMATCH",
  );
});

test("P10-02 refuses a native or manifest signature from an unpinned identity", async () => {
  const root = await mkdtemp(join(tmpdir(), "orchestra-signing-identity-"));
  const executable = join(root, "orchestra.exe");
  const manifestPath = join(root, "release-manifest.json");
  const signatureDirectory = join(root, "signatures");
  await writeFile(executable, "signed-native");
  await writeFile(manifestPath, '{"release":"final"}\n');
  const digest = sha256File(executable);

  const size = (await readFile(executable)).length;
  const backend = createWindowsStoreSigningBackend({
    platform: "win32",
    publisher: "Orchestra",
    signtoolPath: "C:\\sdk\\signtool.exe",
    timestampUrl: "https://timestamp.example.test",
    certificateSha256Pins: certificateSha256,
    inspect: identity,
    inspectDetached: async () => ({
      publisher: "Orchestra",
      certificateSha256: "c".repeat(64),
      timestamped: true,
    }),
    run: async (_command, args) => {
      if (args[0] === "sign" && args.includes("/p7")) {
        await writeFile(join(signatureDirectory, `${basename(manifestPath)}.p7`), "signature");
      }
    },
  });
  await assert.rejects(
    () => backend.sign({
      manifest: { artifacts: [{ role: "desktop", size, digest }] },
      artifacts: [{ role: "desktop", size, digest }],
      certificateRef,
      signingPlan: {
        manifestPath,
        signatureDirectory,
        artifacts: [{ role: "desktop", path: executable }],
      },
    }),
    (error) =>
      error instanceof WindowsSigningError &&
      error.code === "SIGNED_CERTIFICATE_IDENTITY_MISMATCH",
  );
});

test("P10-02 refuses a signature that SignTool only warned was not timestamped", async () => {
  const root = await mkdtemp(join(tmpdir(), "orchestra-signing-timestamp-"));
  const executable = join(root, "orchestra.exe");
  await writeFile(executable, "unsigned");
  await assert.rejects(
    () => signNativeArtifacts(
      { artifacts: [{ role: "desktop", path: executable }] },
      {
        platform: "win32",
        certificateRef,
        signtoolPath: "C:\\sdk\\signtool.exe",
        timestampUrl: "https://timestamp.example.test",
        publisher: "Orchestra",
        certificateSha256Pins: certificateSha256,
        inspect: async () => ({
          publisher: "Orchestra",
          certificateSha256,
          timestamped: false,
        }),
        run: async () => {},
      },
    ),
    (error) =>
      error instanceof WindowsSigningError && error.code === "SIGNED_TIMESTAMP_MISSING",
  );
});

test("P10-02 time recovery uses a detached-only pinned and timestamped signing path", async () => {
  const root = await mkdtemp(join(tmpdir(), "orchestra-time-recovery-signing-"));
  const statementPath = join(root, "trusted-time-recovery.json");
  const signatureDirectory = join(root, "signatures");
  await writeFile(statementPath, '{"statementVersion":1}\n');
  const calls = [];
  const receipt = await signTimeRecoveryStatement(
    { statementPath, signatureDirectory },
    {
      platform: "win32",
      certificateRef,
      signtoolPath: "C:\\sdk\\signtool.exe",
      timestampUrl: "https://timestamp.example.test",
      publisher: "Orchestra",
      certificateSha256Pins: certificateSha256,
      inspectDetached: identity,
      run: async (_command, args) => {
        calls.push(args);
        if (args[0] === "sign") {
          await writeFile(
            join(signatureDirectory, `${basename(statementPath)}.p7`),
            "recovery-signature",
          );
        }
      },
    },
  );
  assert.deepEqual(calls.map((args) => args[0]), ["sign", "timestamp", "verify"]);
  assert.equal(receipt.publisher, "Orchestra");
  assert.equal(receipt.certificateSha256, certificateSha256);
  assert.equal(receipt.contentDigest, sha256File(statementPath));
  await assert.rejects(
    () => signTimeRecoveryStatement(
      { statementPath: join(root, "arbitrary.json"), signatureDirectory },
      {
        platform: "win32",
        certificateRef,
        signtoolPath: "C:\\sdk\\signtool.exe",
        timestampUrl: "https://timestamp.example.test",
        publisher: "Orchestra",
        certificateSha256Pins: certificateSha256,
      },
    ),
    (error) =>
      error instanceof WindowsSigningError &&
      error.code === "TIME_RECOVERY_SIGNING_PLAN_INVALID",
  );
});
