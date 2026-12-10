#!/usr/bin/env node

/**
 * P10-02 — isolated Windows release assembly stages.
 *
 * The release workflow runs build and signing stages in separate jobs:
 *
 *   build-payload (no key) -> sign-payload -> bundle (no key) -> seal
 *
 * ADR-329: the bundle stage packs the signed payload as MSIX packages with MakeAppx — the
 * direct download, the Store package when Partner Center has reserved its identity — and writes
 * the App Installer file. The seal stage signs the direct package, measures the final bytes,
 * emits SPDX/provenance, creates the manifest, signs it, and writes a content-only receipt. It
 * does not publish anything; the Store package is left for Partner Center to sign.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { buildManifest, serializeManifest, sha256File } from "./release-manifest.mjs";
import {
  generateProvenance,
  generateSpdxSbom,
  serializeReleaseMetadata,
} from "./release-metadata.mjs";
import { registerSigningBackend, signRelease } from "./sign-release.mjs";
import {
  buildTimeRecoveryStatement,
  serializeTimeRecoveryStatement,
} from "./time-recovery-statement.mjs";
import {
  createWindowsStoreSigningBackend,
  signNativeArtifacts,
  signTimeRecoveryStatement,
} from "./windows-store-signing-backend.mjs";
import {
  bindRuntimePackUrls,
  validateRuntimePackManifest,
} from "../service/scripts/runtime-pack-format.mjs";
import {
  APP_INSTALLER_FILE,
  INSTALL_GUIDE_FILE,
  distributionUris,
  msixVersion,
  packMsix,
  publisherCommonName,
  renderAppInstaller,
  renderAppxManifest,
  renderWindowsInstallGuide,
  validateDistributionBaseUrl,
  validateMsixPolicy,
  writeMsixLayout,
} from "./windows-msix.mjs";

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const SHA = /^[0-9a-f]{40}$/u;
const DIGEST = /^[0-9a-f]{64}$/u;
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/u;
const CHANNELS = new Set(["stable"]);
const RELEASE_CANDIDATE_REF = /^refs\/tags\/phase10-rc\.[1-9][0-9]*$/u;
const STAGES = new Set(["build-payload", "sign-payload", "bundle", "seal"]);

/** Rejects undeclared release fields; each required value is validated by the caller. */
function exactKeys(value, allowed, subject) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${subject} must be an object`);
  }
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) throw new Error(`${subject} has unknown field(s): ${unknown.join(", ")}`);
}

/** Validates the closed stable-release input, ordinal policy, explicit time, and runtime-pack publication base. */
export function validateReleaseConfig(config) {
  exactKeys(
    config,
    [
      "releaseVersion",
      "channel",
      "releaseOrdinal",
      "sourceCommit",
      "schemaBaseline",
      "migrationIds",
      "minUpgradeFromOrdinal",
      "rollbackEligibleOrdinals",
      "revokedOrdinals",
      "freshnessDays",
      "timeRecovery",
      "generatedAt",
      "builderId",
      "invocationId",
      "runtimePackBaseUrl",
      "msix",
      "msixDistributionBaseUrl",
    ],
    "release invocation",
  );
  if (!VERSION.test(config.releaseVersion ?? "")) throw new Error("releaseVersion is invalid");
  if (!CHANNELS.has(config.channel)) {
    throw new Error("the Phase 10 Windows release channel must be stable");
  }
  if (!Number.isSafeInteger(config.releaseOrdinal) || config.releaseOrdinal < 1) {
    throw new Error("releaseOrdinal must be a positive integer");
  }
  if (!SHA.test(config.sourceCommit ?? "")) throw new Error("sourceCommit is invalid");
  if (!TOKEN.test(config.schemaBaseline ?? "")) throw new Error("schemaBaseline is invalid");
  if (
    !Array.isArray(config.migrationIds) ||
    config.migrationIds.some((migration) => !TOKEN.test(migration)) ||
    new Set(config.migrationIds).size !== config.migrationIds.length
  ) {
    throw new Error("migrationIds must contain unique tokens");
  }
  if (
    !Number.isSafeInteger(config.minUpgradeFromOrdinal) ||
    config.minUpgradeFromOrdinal < 0 ||
    config.minUpgradeFromOrdinal > config.releaseOrdinal
  ) {
    throw new Error("minUpgradeFromOrdinal is invalid");
  }
  if (
    !Array.isArray(config.rollbackEligibleOrdinals) ||
    config.rollbackEligibleOrdinals.some(
      (ordinal) => !Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal >= config.releaseOrdinal,
    ) ||
    new Set(config.rollbackEligibleOrdinals).size !== config.rollbackEligibleOrdinals.length
  ) {
    throw new Error("rollbackEligibleOrdinals must be unique prior release ordinals");
  }
  if (
    !Array.isArray(config.revokedOrdinals) ||
    config.revokedOrdinals.length > 256 ||
    config.revokedOrdinals.some(
      (ordinal) => !Number.isSafeInteger(ordinal) || ordinal < 1 || ordinal >= config.releaseOrdinal,
    ) ||
    new Set(config.revokedOrdinals).size !== config.revokedOrdinals.length
  ) {
    throw new Error("revokedOrdinals must be unique prior positive release ordinals");
  }
  if (config.revokedOrdinals.some((ordinal) => config.rollbackEligibleOrdinals.includes(ordinal))) {
    throw new Error("a revoked release cannot also be rollback eligible");
  }
  if (!Number.isSafeInteger(config.freshnessDays) || config.freshnessDays < 1 || config.freshnessDays > 90) {
    throw new Error("freshnessDays must be between 1 and 90");
  }
  if (typeof config.timeRecovery !== "boolean") {
    throw new Error("timeRecovery must be an explicit boolean");
  }
  if (
    typeof config.generatedAt !== "string" ||
    !Number.isFinite(Date.parse(config.generatedAt)) ||
    new Date(config.generatedAt).toISOString() !== config.generatedAt
  ) {
    throw new Error("generatedAt must be an exact UTC ISO timestamp");
  }
  if (!TOKEN.test(config.builderId ?? "")) throw new Error("builderId is invalid");
  if (!TOKEN.test(config.invocationId ?? "")) throw new Error("invocationId is invalid");
  try {
    bindRuntimePackUrls({
      schemaVersion: "orchestra.acp-runtime.v4",
      packs: [
        { id: "agent-core", fileName: "agent-core.pack.gz", sizeBytes: 1, sha256: "0".repeat(64) },
        { id: "managed-mcp", fileName: "managed-mcp.pack.gz", sizeBytes: 1, sha256: "1".repeat(64) },
      ],
      files: [
        { path: "agent", pack: "agent-core", sizeBytes: 1, sha256: "3".repeat(64) },
        { path: "managed", pack: "managed-mcp", sizeBytes: 1, sha256: "4".repeat(64) },
      ],
    }, config.runtimePackBaseUrl);
  } catch {
    throw new Error("runtimePackBaseUrl must be an exact HTTPS directory URL");
  }
  // ADR-329: the package identities and the stable direct-download folder.
  msixVersion(config.releaseVersion);
  validateMsixPolicy(config.msix);
  validateDistributionBaseUrl(config.msixDistributionBaseUrl);
}

/** Binds release inputs to the clean Windows x64 checkout and approved release-candidate tag. */
export function validateReleaseInvocation(config, context) {
  validateReleaseConfig(config);
  if (context.sourceCommit !== config.sourceCommit) {
    throw new Error("release source SHA does not match the checked-out commit");
  }
  if (context.platform !== "win32" || context.arch !== "x64") {
    throw new Error("release assembly requires Windows x64");
  }
  if (!RELEASE_CANDIDATE_REF.test(context.ref ?? "") || context.refType !== "tag") {
    throw new Error("release assembly requires an approved immutable phase10-rc.N tag");
  }
  if (context.workspaceClean !== true) throw new Error("release workspace must be clean");
}

/** Defines role-matched payload, resource, installer, and trust-document staging paths. */
export function fixedReleasePaths(repositoryRoot, config = { releaseVersion: "candidate", channel: "stable" }) {
  const root = resolve(repositoryRoot);
  const tauriRoot = join(root, "app", "src-tauri");
  const binaries = join(tauriRoot, "binaries");
  const resources = join(tauriRoot, "resources");
  const target = join(root, "target", "release");
  const stageRoot = join(root, "dist", "release-stage", `${config.releaseVersion}-${config.channel}`);
  const nativeRoot = join(stageRoot, "native");
  const resourceRoot = join(stageRoot, "resources");
  const installedTrustRoot = join(stageRoot, "installed-trust");
  return {
    root,
    tauriRoot,
    target,
    stageRoot,
    nativeRoot,
    resourceRoot,
    installedTrustRoot,
    installedManifest: join(installedTrustRoot, "installed-payload-manifest.json"),
    installedManifestSignature: join(
      installedTrustRoot,
      "installed-payload-manifest.json.p7",
    ),
    timeRecoveryStatement: join(installedTrustRoot, "trusted-time-recovery.json"),
    timeRecoverySignature: join(installedTrustRoot, "trusted-time-recovery.json.p7"),
    installerRoot: join(stageRoot, "installers"),
    sealedRoot: join(stageRoot, "sealed"),
    sourcePayload: [
      { role: "desktop", path: join(target, "orchestra-app.exe") },
      { role: "sidecar", path: join(binaries, "orchestra-sidecar-x86_64-pc-windows-msvc.exe") },
      { role: "previewNode", path: join(binaries, "orchestra-preview-node-x86_64-pc-windows-msvc.exe") },
      { role: "runner", path: join(binaries, "orchestra-runner-x86_64-pc-windows-msvc.exe") },
      { role: "agentNode", path: join(binaries, "orchestra-agent-node-x86_64-pc-windows-msvc.exe") },
    ],
    stagedPayload: [
      { role: "desktop", path: join(nativeRoot, "desktop.exe") },
      { role: "sidecar", path: join(nativeRoot, "sidecar.exe") },
      { role: "previewNode", path: join(nativeRoot, "preview-node.exe") },
      { role: "runner", path: join(nativeRoot, "runner.exe") },
      { role: "agentNode", path: join(nativeRoot, "agent-node.exe") },
    ],
    sourceResources: [
      { role: "agentRuntimeManifest", path: join(resources, "agent-runtime", "runtime-manifest.json") },
    ],
    stagedResources: [
      { role: "agentRuntimeManifest", path: join(resourceRoot, "runtime-manifest.json") },
    ],
    sourceRuntimePacks: [
      { role: "agentRuntimePackCore", path: join(resources, "agent-runtime-packs", "agent-core.pack.gz") },
      { role: "agentRuntimePackMcp", path: join(resources, "agent-runtime-packs", "managed-mcp.pack.gz") },
    ],
    stagedRuntimePacks: [
      { role: "agentRuntimePackCore", path: join(resourceRoot, "packs", "agent-core.pack.gz") },
      { role: "agentRuntimePackMcp", path: join(resourceRoot, "packs", "managed-mcp.pack.gz") },
    ],
  };
}

/** Selects the protected stable signing role from the supplied environment. */
function signingOptions(environment) {
  return {
    certificateRef: environment.ORCHESTRA_SIGNING_CERT_REF,
    publisher: environment.ORCHESTRA_SIGNING_PUBLISHER,
    signtoolPath: environment.ORCHESTRA_SIGNTOOL_PATH,
    timestampUrl: environment.ORCHESTRA_SIGNING_TIMESTAMP_URL,
    certificateSha256Pins: environment.ORCHESTRA_RELEASE_STABLE_CERT_SHA256,
    machineStore: environment.ORCHESTRA_SIGNING_MACHINE_STORE === "1",
  };
}

/** Selects the separate trusted-time recovery certificate and pins. */
function timeRecoverySigningOptions(environment) {
  return {
    certificateRef: environment.ORCHESTRA_TIME_RECOVERY_SIGNING_CERT_REF,
    publisher: environment.ORCHESTRA_SIGNING_PUBLISHER,
    signtoolPath: environment.ORCHESTRA_SIGNTOOL_PATH,
    timestampUrl: environment.ORCHESTRA_SIGNING_TIMESTAMP_URL,
    certificateSha256Pins: environment.ORCHESTRA_RELEASE_TIME_RECOVERY_CERT_SHA256,
    machineStore: environment.ORCHESTRA_SIGNING_MACHINE_STORE === "1",
  };
}

/** Runs one stage command with inherited output and a hidden Windows process window. */
function run(executable, args, cwd) {
  execFileSync(executable, args, { cwd, stdio: "inherit", windowsHide: true });
}

/** Copies role-matched artifact lists and refuses to overwrite existing destinations. */
async function copyPairs(source, destination) {
  if (source.length !== destination.length) throw new Error("release payload mapping is invalid");
  for (let index = 0; index < source.length; index += 1) {
    if (source[index].role !== destination[index].role) throw new Error("release payload role mismatch");
    await copyFile(source[index].path, destination[index].path, 0x1);
  }
}

/** Binds staged artifact digests to the reviewed source commit without recording filesystem paths. */
async function receiptFor(sourceCommit, artifacts) {
  return {
    sourceCommit,
    artifacts: artifacts.map((artifact) => ({
      role: artifact.role,
      digest: sha256File(artifact.path),
    })),
  };
}

/** Reads a stage receipt object and reports missing or malformed receipt input consistently. */
function readReceipt(path, subject) {
  try {
    const receipt = JSON.parse(readFileSync(path, "utf8"));
    if (receipt === null || typeof receipt !== "object" || Array.isArray(receipt)) {
      throw new Error();
    }
    return receipt;
  } catch {
    throw new Error(`${subject} receipt is missing or malformed`);
  }
}

/** Requires the exact expected role set, source commit, and current artifact digests. */
function verifyReceiptArtifacts(receipt, sourceCommit, artifacts, subject) {
  if (receipt.sourceCommit !== sourceCommit || !Array.isArray(receipt.artifacts)) {
    throw new Error(`${subject} receipt identity is invalid`);
  }
  const entries = new Map();
  for (const artifact of receipt.artifacts) {
    if (
      artifact === null ||
      typeof artifact !== "object" ||
      Object.keys(artifact).some((key) => !["role", "digest"].includes(key)) ||
      !TOKEN.test(artifact.role ?? "") ||
      !DIGEST.test(artifact.digest ?? "") ||
      entries.has(artifact.role)
    ) {
      throw new Error(`${subject} receipt artifacts are invalid`);
    }
    entries.set(artifact.role, artifact.digest);
  }
  for (const artifact of artifacts) {
    if (entries.get(artifact.role) !== sha256File(artifact.path)) {
      throw new Error(`${subject} receipt does not match staged ${artifact.role}`);
    }
  }
  if (entries.size !== artifacts.length) {
    throw new Error(`${subject} receipt contains an unexpected artifact role`);
  }
}

/** Validates the full receipt role set while rechecking only bytes that should survive the intervening stage unchanged. */
function verifyReceiptArtifactSubset(receipt, sourceCommit, artifacts, completeArtifacts, subject) {
  if (receipt.sourceCommit !== sourceCommit || !Array.isArray(receipt.artifacts)) {
    throw new Error(`${subject} receipt identity is invalid`);
  }
  const completeRoles = new Set(completeArtifacts.map(({ role }) => role));
  if (completeRoles.size !== completeArtifacts.length) {
    throw new Error(`${subject} expected artifact roles are invalid`);
  }
  const entries = new Map();
  for (const artifact of receipt.artifacts) {
    if (
      artifact === null ||
      typeof artifact !== "object" ||
      Object.keys(artifact).some((key) => !["role", "digest"].includes(key)) ||
      !TOKEN.test(artifact.role ?? "") ||
      !DIGEST.test(artifact.digest ?? "") ||
      !completeRoles.has(artifact.role) ||
      entries.has(artifact.role)
    ) {
      throw new Error(`${subject} receipt artifacts are invalid`);
    }
    entries.set(artifact.role, artifact.digest);
  }
  if (entries.size !== completeRoles.size) {
    throw new Error(`${subject} receipt artifact roles are incomplete`);
  }
  for (const artifact of artifacts) {
    if (entries.get(artifact.role) !== sha256File(artifact.path)) {
      throw new Error(`${subject} receipt does not match staged ${artifact.role}`);
    }
  }
}

/** Requires the certificate-store backend and a protected role matching the release channel. */
function requireSigningEnvironment(config, environment) {
  if (environment.ORCHESTRA_SIGNING_BACKEND !== "windowsCertStore") {
    throw new Error("release signing backend is unavailable");
  }
  if (environment.ORCHESTRA_SIGNING_CHANNEL !== config.channel) {
    throw new Error("release signing channel does not match the protected signing role");
  }
}

/** Requires a distinct certificate and disjoint pin set when the release includes trusted-time recovery. */
function requireTimeRecoverySigningEnvironment(config, environment) {
  if (!config.timeRecovery) return;
  if (
    !validPinSet(environment.ORCHESTRA_RELEASE_TIME_RECOVERY_CERT_SHA256) ||
    typeof environment.ORCHESTRA_TIME_RECOVERY_SIGNING_CERT_REF !== "string" ||
    !/^[0-9a-f]{40}$/iu.test(environment.ORCHESTRA_TIME_RECOVERY_SIGNING_CERT_REF) ||
    environment.ORCHESTRA_TIME_RECOVERY_SIGNING_CERT_REF.toLowerCase() ===
      environment.ORCHESTRA_SIGNING_CERT_REF?.toLowerCase() ||
    environment.ORCHESTRA_RELEASE_TIME_RECOVERY_CERT_SHA256
      .split(",")
      .some((pin) => environment.ORCHESTRA_RELEASE_STABLE_CERT_SHA256?.split(",").includes(pin))
  ) {
    throw new Error("trusted-time recovery requires a distinct protected signing role");
  }
}

/** Accepts one or two distinct lowercase SHA-256 pins for a trust role. */
function validPinSet(value) {
  if (typeof value !== "string") return false;
  const pins = value.split(",");
  return (
    pins.length >= 1 &&
    pins.length <= 2 &&
    pins.every((pin) => DIGEST.test(pin)) &&
    new Set(pins).size === pins.length
  );
}

/** Requires valid, mutually disjoint root, stable, and recovery trust-role pins. */
export function validateReleaseBuildPins(environment) {
  if (!validPinSet(environment.ORCHESTRA_RELEASE_ROOT_SHA256)) {
    throw new Error("release root pins are unavailable or invalid");
  }
  if (!validPinSet(environment.ORCHESTRA_RELEASE_STABLE_CERT_SHA256)) {
    throw new Error("stable release signing-role pins are unavailable or invalid");
  }
  if (!validPinSet(environment.ORCHESTRA_RELEASE_TIME_RECOVERY_CERT_SHA256)) {
    throw new Error("trusted-time recovery signing-role pins are unavailable or invalid");
  }
  const stablePins = environment.ORCHESTRA_RELEASE_STABLE_CERT_SHA256.split(",");
  const recoveryPins = environment.ORCHESTRA_RELEASE_TIME_RECOVERY_CERT_SHA256.split(",");
  const rootPins = environment.ORCHESTRA_RELEASE_ROOT_SHA256.split(",");
  if (
    rootPins.some((pin) => stablePins.includes(pin) || recoveryPins.includes(pin)) ||
    stablePins.some((pin) => recoveryPins.includes(pin))
  ) {
    throw new Error("release root, stable, and trusted-time recovery roles must be distinct");
  }
}

/** Records sorted public pins so later signing can compare them with those used during compilation. */
function releaseTrustPinReceipt(environment) {
  validateReleaseBuildPins(environment);
  return {
    rootSha256Pins: environment.ORCHESTRA_RELEASE_ROOT_SHA256.split(",").sort(),
    stableLeafSha256Pins: environment.ORCHESTRA_RELEASE_STABLE_CERT_SHA256.split(",").sort(),
    timeRecoveryLeafSha256Pins:
      environment.ORCHESTRA_RELEASE_TIME_RECOVERY_CERT_SHA256.split(",").sort(),
  };
}

/** Rejects any mismatch between recorded compiled trust pins and the protected signing environment. */
export function validateReleaseTrustPinReceipt(receipt, environment) {
  exactKeys(
    receipt,
    ["rootSha256Pins", "stableLeafSha256Pins", "timeRecoveryLeafSha256Pins"],
    "release trust pin receipt",
  );
  const expected = releaseTrustPinReceipt(environment);
  for (const key of Object.keys(expected)) {
    if (
      !Array.isArray(receipt[key]) ||
      JSON.stringify([...receipt[key]].sort()) !== JSON.stringify(expected[key])
    ) {
      throw new Error("compiled release trust pins do not match the protected signing environment");
    }
  }
}

/** Reads current Git identity and cleanliness alongside the host and release-tag context. */
function contextFor(repositoryRoot, environment) {

  /** Reads Git state from the release checkout without altering it. */
  const git = (args) => execFileSync("git.exe", args, { cwd: repositoryRoot, encoding: "utf8" }).trim();
  return {
    platform: process.platform,
    arch: process.arch,
    sourceCommit: git(["rev-parse", "HEAD"]),
    ref: environment.GITHUB_REF,
    refType: environment.GITHUB_REF_TYPE,
    workspaceClean: git(["status", "--porcelain"]) === "",
  };
}

/** Rechecks the source and release invocation after a stage has executed. */
function assertSourceStillReviewed(repositoryRoot, config, environment) {
  validateReleaseInvocation(config, contextFor(repositoryRoot, environment));
}

/** Matches the reviewed app version and, for signing stages, its configured publisher. */
function validateReviewedApp(config, paths, environment, requirePublisher) {
  const appConfig = JSON.parse(readFileSync(join(paths.tauriRoot, "tauri.conf.json"), "utf8"));
  if (appConfig.version !== config.releaseVersion) {
    throw new Error("release version does not match the reviewed Tauri config");
  }
  if (requirePublisher && appConfig.bundle?.publisher !== environment.ORCHESTRA_SIGNING_PUBLISHER) {
    throw new Error("release publisher does not match the reviewed Tauri config");
  }
}

/** Lists installed trust documents and includes recovery documents only when requested. */
function installedTrustArtifactPaths(paths, includeTimeRecovery) {
  return [
    { role: "installedPayloadManifest", path: paths.installedManifest },
    { role: "installedPayloadManifestSignature", path: paths.installedManifestSignature },
    ...(includeTimeRecovery
      ? [
          { role: "trustedTimeRecovery", path: paths.timeRecoveryStatement },
          { role: "trustedTimeRecoverySignature", path: paths.timeRecoverySignature },
        ]
      : []),
  ];
}

/** Executes one explicitly selected assembly stage, validating predecessor receipts before consuming staged artifacts. */
export async function runWindowsReleaseStage(stage, config, options = {}) {
  if (!STAGES.has(stage)) throw new Error("release stage is invalid");
  const environment = options.environment ?? process.env;
  const repositoryRoot = options.repositoryRoot === undefined
    ? resolve(import.meta.dirname, "..")
    : resolve(options.repositoryRoot);
  const context = options.context ?? contextFor(repositoryRoot, environment);
  validateReleaseInvocation(config, context);
  const paths = fixedReleasePaths(repositoryRoot, config);
  validateReviewedApp(config, paths, environment, stage === "sign-payload" || stage === "seal");
  const execute = options.run ?? run;

  if (stage === "build-payload") {
    // Freeze unsigned payloads, dependency packs, and compiled trust pins for the signing job.
    validateReleaseBuildPins(environment);
    await mkdir(paths.nativeRoot, { recursive: true });
    await mkdir(paths.resourceRoot, { recursive: true });
    await mkdir(join(paths.resourceRoot, "packs"), { recursive: true });
    const placeholderTrustRoot = join(paths.tauriRoot, "resources", "release-trust");
    await mkdir(placeholderTrustRoot, { recursive: true });
    await writeFile(join(placeholderTrustRoot, "installed-payload-manifest.json"), "{}\n", {
      flag: "wx",
    });
    await writeFile(join(placeholderTrustRoot, "installed-payload-manifest.json.p7"), "", {
      flag: "wx",
    });
    await writeFile(join(placeholderTrustRoot, "trusted-time-recovery.json"), "", {
      flag: "wx",
    });
    await writeFile(join(placeholderTrustRoot, "trusted-time-recovery.json.p7"), "", {
      flag: "wx",
    });
    execute("npm.cmd", ["run", "build:sidecar", "--workspace", "@orchestra/service"], repositoryRoot);
    execute("npm.cmd", ["run", "tauri", "--workspace", "@orchestra/app", "--", "build", "--no-bundle", "--ci"], repositoryRoot);
    await copyPairs(paths.sourcePayload, paths.stagedPayload);
    await copyPairs(paths.sourceResources, paths.stagedResources);
    await copyPairs(paths.sourceRuntimePacks, paths.stagedRuntimePacks);
    const stagedRuntimeManifest = JSON.parse(await readFile(paths.stagedResources[0].path, "utf8"));
    validateRuntimePackManifest(stagedRuntimeManifest, false);
    await writeFile(
      paths.stagedResources[0].path,
      `${JSON.stringify(bindRuntimePackUrls(stagedRuntimeManifest, config.runtimePackBaseUrl))}\n`,
      "utf8",
    );
    await writeFile(
      join(paths.stageRoot, "release-invocation.json"),
      serializeReleaseMetadata(config),
      { flag: "wx" },
    );
    await copyFile(join(repositoryRoot, "package-lock.json"), join(paths.stageRoot, "package-lock.json"), 0x1);
    await copyFile(join(repositoryRoot, "Cargo.lock"), join(paths.stageRoot, "Cargo.lock"), 0x1);
    await writeFile(
      join(paths.stageRoot, "build-receipt.json"),
      serializeReleaseMetadata({
        ...(await receiptFor(config.sourceCommit, [
          ...paths.stagedPayload,
          ...paths.stagedResources,
          ...paths.stagedRuntimePacks,
        ])),
        releaseTrustPins: releaseTrustPinReceipt(environment),
      }),
      { flag: "wx" },
    );
    assertSourceStillReviewed(repositoryRoot, config, environment);
    return paths.stageRoot;
  }

  if (stage === "sign-payload") {
    // Native signing changes payload bytes before the installed trust manifest is measured.
    requireSigningEnvironment(config, environment);
    requireTimeRecoverySigningEnvironment(config, environment);
    const buildReceipt = readReceipt(join(paths.stageRoot, "build-receipt.json"), "build");
    validateReleaseTrustPinReceipt(buildReceipt.releaseTrustPins, environment);
    verifyReceiptArtifacts(
      buildReceipt,
      config.sourceCommit,
      [...paths.stagedPayload, ...paths.stagedResources, ...paths.stagedRuntimePacks],
      "build",
    );
    const settings = signingOptions(environment);
    const signed = await signNativeArtifacts({ artifacts: paths.stagedPayload }, settings);
    await mkdir(paths.installedTrustRoot, { recursive: false });
    const installedManifest = buildManifest(
      {
        releaseVersion: config.releaseVersion,
        channel: config.channel,
        releaseOrdinal: config.releaseOrdinal,
        sourceCommit: config.sourceCommit,
        schemaBaseline: config.schemaBaseline,
        migrationIds: config.migrationIds,
        minUpgradeFromOrdinal: config.minUpgradeFromOrdinal,
        rollbackEligibleOrdinals: config.rollbackEligibleOrdinals,
        revokedOrdinals: config.revokedOrdinals,
        freshnessDays: config.freshnessDays,
        artifacts: [...paths.stagedPayload, ...paths.stagedResources].map((artifact) => ({
          ...artifact,
          platform: "windows-x64",
        })),
      },
      { now: new Date(config.generatedAt).getTime() },
    );
    await writeFile(paths.installedManifest, serializeManifest(installedManifest), { flag: "wx" });
    registerSigningBackend("windowsCertStore", createWindowsStoreSigningBackend(settings));
    await signRelease(installedManifest, {
      certificateRef: settings.certificateRef,
      backend: "windowsCertStore",
      publisher: settings.publisher,
      certificateSha256Pins: settings.certificateSha256Pins,
      signingPlan: {
        manifestPath: paths.installedManifest,
        signatureDirectory: paths.installedTrustRoot,
        artifacts: paths.stagedPayload,
      },
    });
    let timeRecoverySigning;
    if (config.timeRecovery) {
      const statement = buildTimeRecoveryStatement(readFileSync(paths.installedManifest));
      await writeFile(
        paths.timeRecoveryStatement,
        serializeTimeRecoveryStatement(statement),
        { flag: "wx" },
      );
      const recoverySettings = timeRecoverySigningOptions(environment);
      const recoveryReceipt = await signTimeRecoveryStatement(
        {
          statementPath: paths.timeRecoveryStatement,
          signatureDirectory: paths.installedTrustRoot,
        },
        recoverySettings,
      );
      timeRecoverySigning = {
        certificateRef: recoverySettings.certificateRef.toLowerCase(),
        certificateSha256: recoveryReceipt.certificateSha256,
        statementDigest: recoveryReceipt.contentDigest,
        signatureDigest: recoveryReceipt.signatureDigest,
      };
    }
    const installedTrustArtifacts = installedTrustArtifactPaths(paths, config.timeRecovery);
    await writeFile(
      join(paths.stageRoot, "payload-signing-receipt.json"),
      serializeReleaseMetadata({
        sourceCommit: config.sourceCommit,
        channel: config.channel,
        publisher: settings.publisher,
        certificateRef: settings.certificateRef.toLowerCase(),
        ...signed,
        timeRecovery: config.timeRecovery,
        ...(timeRecoverySigning === undefined ? {} : { timeRecoverySigning }),
        installedTrustArtifacts: installedTrustArtifacts.map((artifact) => ({
          role: artifact.role,
          digest: sha256File(artifact.path),
        })),
      }),
      { flag: "wx" },
    );
    assertSourceStillReviewed(repositoryRoot, config, environment);
    return paths.stageRoot;
  }

  if (stage === "bundle") {
    // Package the previously signed payload after verifying its receipts; do not rebuild it here.
    const payloadReceipt = readReceipt(
      join(paths.stageRoot, "payload-signing-receipt.json"),
      "payload signing",
    );
    if (
      payloadReceipt.channel !== config.channel ||
      payloadReceipt.outcome !== "nativeSigned" ||
      payloadReceipt.timeRecovery !== config.timeRecovery
    ) {
      throw new Error("payload signing receipt does not match the release channel");
    }
    verifyReceiptArtifacts(payloadReceipt, config.sourceCommit, paths.stagedPayload, "payload signing");
    verifyReceiptArtifacts(
      { sourceCommit: payloadReceipt.sourceCommit, artifacts: payloadReceipt.installedTrustArtifacts },
      config.sourceCommit,
      installedTrustArtifactPaths(paths, config.timeRecovery),
      "installed trust",
    );
    const buildReceipt = readReceipt(join(paths.stageRoot, "build-receipt.json"), "build");
    verifyReceiptArtifactSubset(
      buildReceipt,
      config.sourceCommit,
      [...paths.stagedResources, ...paths.stagedRuntimePacks],
      [...paths.stagedPayload, ...paths.stagedResources, ...paths.stagedRuntimePacks],
      "build",
    );
    // ADR-329: lay the signed payload out beside the desktop executable and pack it with MakeAppx.
    await mkdir(paths.installerRoot, { recursive: true });
    const emptyTrustDocument = join(paths.stageRoot, "empty-trust-document");
    await writeFile(emptyTrustDocument, "", { flag: "wx" });
    const payload = Object.fromEntries(paths.stagedPayload.map(({ role, path }) => [role, path]));
    const sources = {
      ...payload,
      agentRuntimeManifest: paths.stagedResources[0].path,
      installedPayloadManifest: paths.installedManifest,
      installedPayloadManifestSignature: paths.installedManifestSignature,
      trustedTimeRecovery: config.timeRecovery ? paths.timeRecoveryStatement : emptyTrustDocument,
      trustedTimeRecoverySignature: config.timeRecovery ? paths.timeRecoverySignature : emptyTrustDocument,
    };
    const version = msixVersion(config.releaseVersion);
    const appConfig = JSON.parse(readFileSync(join(paths.tauriRoot, "tauri.conf.json"), "utf8"));
    for (const { role, identity } of msixPackages(config)) {
      const layoutRoot = join(paths.stageRoot, "msix", role);
      await writeMsixLayout({
        layoutRoot,
        sources,
        iconRoot: join(paths.tauriRoot, "icons"),
        manifest: renderAppxManifest({
          identity,
          version,
          displayName: appConfig.productName,
          description: appConfig.bundle.shortDescription,
        }),
      });
      packMsix({
        layoutRoot,
        output: join(paths.installerRoot, `${role}.msix`),
        makeappxPath: environment.ORCHESTRA_MAKEAPPX_PATH,
        run: (executable, args) => execute(executable, args, repositoryRoot),
      });
    }
    await writeFile(
      join(paths.installerRoot, APP_INSTALLER_FILE),
      renderAppInstaller({
        identity: config.msix.direct,
        version,
        ...distributionUris(config.msixDistributionBaseUrl, config.releaseVersion),
      }),
      { flag: "wx" },
    );
    assertSourceStillReviewed(repositoryRoot, config, environment);
    return paths.stageRoot;
  }

  // Seal the installer and metadata only after the installed payload and trust receipts agree.
  requireSigningEnvironment(config, environment);
  requireTimeRecoverySigningEnvironment(config, environment);
  const payloadReceipt = readReceipt(
    join(paths.stageRoot, "payload-signing-receipt.json"),
    "payload signing",
  );
  if (
    !validPinSet(environment.ORCHESTRA_RELEASE_STABLE_CERT_SHA256) ||
    payloadReceipt.channel !== config.channel ||
    payloadReceipt.publisher !== environment.ORCHESTRA_SIGNING_PUBLISHER ||
    payloadReceipt.certificateRef !== environment.ORCHESTRA_SIGNING_CERT_REF?.toLowerCase() ||
    !environment.ORCHESTRA_RELEASE_STABLE_CERT_SHA256
      .split(",")
      .includes(payloadReceipt.certificateSha256) ||
    payloadReceipt.outcome !== "nativeSigned" ||
    payloadReceipt.timeRecovery !== config.timeRecovery
  ) {
    throw new Error("payload signing receipt does not match the protected signing identity");
  }
  verifyReceiptArtifacts(payloadReceipt, config.sourceCommit, paths.stagedPayload, "payload signing");
  if (
    config.timeRecovery &&
    (payloadReceipt.timeRecoverySigning?.certificateRef !==
      environment.ORCHESTRA_TIME_RECOVERY_SIGNING_CERT_REF?.toLowerCase() ||
      !environment.ORCHESTRA_RELEASE_TIME_RECOVERY_CERT_SHA256
        .split(",")
        .includes(payloadReceipt.timeRecoverySigning?.certificateSha256))
  ) {
    throw new Error("trusted-time recovery receipt does not match the protected signing identity");
  }
  const installedTrustArtifacts = installedTrustArtifactPaths(paths, config.timeRecovery);
  verifyReceiptArtifacts(
    { sourceCommit: payloadReceipt.sourceCommit, artifacts: payloadReceipt.installedTrustArtifacts },
    config.sourceCommit,
    installedTrustArtifacts,
    "installed trust",
  );
  const buildReceipt = readReceipt(join(paths.stageRoot, "build-receipt.json"), "build");
  validateReleaseTrustPinReceipt(buildReceipt.releaseTrustPins, environment);
  verifyReceiptArtifactSubset(
    buildReceipt,
    config.sourceCommit,
    [...paths.stagedResources, ...paths.stagedRuntimePacks],
    [...paths.stagedPayload, ...paths.stagedResources, ...paths.stagedRuntimePacks],
    "build",
  );
  const settings = signingOptions(environment);
  // ADR-329: only the direct-download package carries our signature; the Store signs its own.
  // SignTool refuses a package whose Publisher is not the certificate subject; say so plainly first.
  if (publisherCommonName(config.msix.direct.publisher) !== settings.publisher) {
    throw new Error("the direct MSIX publisher does not name the signing certificate");
  }
  const signedInstallers = [
    { role: "installerMsixDirect", path: join(paths.installerRoot, "installerMsixDirect.msix") },
  ];
  const installInstructions = { role: "installInstructions", path: join(paths.installerRoot, INSTALL_GUIDE_FILE) };
  await writeFile(installInstructions.path, renderWindowsInstallGuide(config.msixDistributionBaseUrl, config.releaseVersion), { flag: "wx" });
  const installers = [
    ...msixPackages(config).map(({ role }) => ({ role, path: join(paths.installerRoot, `${role}.msix`) })),
    { role: "appInstaller", path: join(paths.installerRoot, APP_INSTALLER_FILE) },
    installInstructions,
  ];
  await signNativeArtifacts({ artifacts: signedInstallers }, settings);
  await mkdir(paths.sealedRoot, { recursive: false });
  const generatedAt = new Date(config.generatedAt).toISOString();
  const baseArtifacts = [
    ...paths.stagedPayload,
    ...paths.stagedResources,
    ...paths.stagedRuntimePacks,
    ...installedTrustArtifacts,
    ...installers,
  ];
  const provenanceSubjects = baseArtifacts.map((artifact) => ({
    role: artifact.role,
    digest: sha256File(artifact.path),
  }));
  const sbomPath = join(paths.sealedRoot, "orchestra.spdx.json");
  const provenancePath = join(paths.sealedRoot, "orchestra.provenance.json");
  const sbom = generateSpdxSbom({
    sourceCommit: config.sourceCommit,
    generatedAt,
    npmLock: readFileSync(join(paths.stageRoot, "package-lock.json"), "utf8"),
    cargoLock: readFileSync(join(paths.stageRoot, "Cargo.lock"), "utf8"),
  });
  const provenance = generateProvenance({ ...config, generatedAt, artifacts: provenanceSubjects });
  await writeFile(sbomPath, serializeReleaseMetadata(sbom), { flag: "wx" });
  await writeFile(provenancePath, serializeReleaseMetadata(provenance), { flag: "wx" });
  const manifest = buildManifest(
    {
      releaseVersion: config.releaseVersion,
      channel: config.channel,
      releaseOrdinal: config.releaseOrdinal,
      sourceCommit: config.sourceCommit,
      schemaBaseline: config.schemaBaseline,
      migrationIds: config.migrationIds,
      minUpgradeFromOrdinal: config.minUpgradeFromOrdinal,
      rollbackEligibleOrdinals: config.rollbackEligibleOrdinals,
      revokedOrdinals: config.revokedOrdinals,
      freshnessDays: config.freshnessDays,
      artifacts: [...baseArtifacts, { role: "sbom", path: sbomPath }, { role: "provenance", path: provenancePath }]
        .map((artifact) => ({ ...artifact, platform: "windows-x64" })),
    },
    { now: new Date(generatedAt).getTime() },
  );
  const manifestPath = join(paths.sealedRoot, "release-manifest.json");
  await writeFile(manifestPath, serializeManifest(manifest), { flag: "wx" });
  const signingPlan = {
    manifestPath,
    signatureDirectory: paths.sealedRoot,
    artifacts: [...paths.stagedPayload, ...signedInstallers],
  };
  registerSigningBackend("windowsCertStore", createWindowsStoreSigningBackend(settings));
  const signed = await signRelease(manifest, {
    certificateRef: settings.certificateRef,
    backend: "windowsCertStore",
    publisher: settings.publisher,
    certificateSha256Pins: settings.certificateSha256Pins,
    signingPlan,
  });
  await writeFile(
    join(paths.sealedRoot, "signing-receipt.json"),
    serializeReleaseMetadata({
      sourceCommit: config.sourceCommit,
      channel: config.channel,
      releaseOrdinal: config.releaseOrdinal,
      manifestDigest: signed.receipt.manifestDigest,
      manifestSignatureDigest: signed.receipt.signatureDigest,
      publisher: signed.receipt.publisher,
      certificateRef: signed.receipt.certificateRef,
      certificateSha256: signed.receipt.certificateSha256,
      nativeArtifactRoles: signed.receipt.nativeArtifactRoles,
    }),
      { flag: "wx" },
    );
  assertSourceStillReviewed(repositoryRoot, config, environment);
  return paths.sealedRoot;
}

/** ADR-329: the direct-download package always; the Store package once Partner Center has reserved its identity. */
export function msixPackages(config) {
  return [
    { role: "installerMsixDirect", identity: config.msix.direct },
    ...(config.msix.store === null ? [] : [{ role: "installerMsixStore", identity: config.msix.store }]),
  ];
}

/** Reads a required named CLI value and rejects a missing flag or trailing flag without a value. */
function argument(argv, name) {
  const index = argv.indexOf(name);
  if (index < 0 || index + 1 >= argv.length) throw new Error(`missing ${name}`);
  return argv[index + 1];
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}`) {
  try {
    const argv = process.argv.slice(2);
    const stage = argument(argv, "--stage");
    const config = JSON.parse(readFileSync(argument(argv, "--config"), "utf8"));
    const output = await runWindowsReleaseStage(stage, config);
    process.stdout.write(`Windows release stage ${stage}: ${output}\n`);
  } catch (error) {
    process.stderr.write(`Windows release refused — ${error.message}\n`);
    process.exitCode = 1;
  }
}
