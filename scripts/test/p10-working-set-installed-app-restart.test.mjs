// Verifies an installed-app restart reconnects the retained attempt without resubmitting its prompt or losing custody.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test, { after, before } from "node:test";

const repositoryRoot = resolve(import.meta.dirname, "..", "..");
const scriptPath = resolve(
  repositoryRoot,
  "scripts",
  "p10-working-set-installed-app-restart.ps1",
);

const digest = (letter) => letter.repeat(64);
let temporaryDirectory;
let candidateManifestPath;
let candidateManifestSha256;

before(async () => {
  temporaryDirectory = await mkdtemp(join(tmpdir(), "orchestra-p10-restart-"));
  candidateManifestPath = join(temporaryDirectory, "release-manifest.json");
  const candidateManifest = `${JSON.stringify(
    {
      releaseVersion: "10.0.0-acceptance.1",
      channel: "canary",
      releaseOrdinal: 42,
      artifacts: [
        {
          role: "sidecar",
          platform: "windows-x64",
          size: 200,
          digest: digest("b"),
        },
        {
          role: "app",
          platform: "windows-x64",
          size: 100,
          digest: digest("a"),
        },
      ],
      schemaBaseline: "schemas-v1.0.0",
      minUpgradeFromOrdinal: 0,
      rollbackEligibleOrdinals: [],
      issuedAt: 1_800_000_000,
      expiresAt: 1_802_592_000,
    },
    null,
    2,
  )}\n`;
  await writeFile(candidateManifestPath, candidateManifest, "utf8");
  candidateManifestSha256 = createHash("sha256")
    .update(candidateManifest)
    .digest("hex");
});

after(async () => {
  await rm(temporaryDirectory, { recursive: true, force: true });
});

test("ADR-115: installed restart plan is exact-candidate bound and non-mutating", () => {
  const result = spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      scriptPath,
      "-ApplicationPath",
      "C:\\Program Files\\Orchestra\\orchestra-app.exe",
      "-CandidateManifestPath",
      candidateManifestPath,
      "-CandidateManifestSha256",
      `sha256:${candidateManifestSha256}`,
      "-ProjectId",
      "project:acceptance",
      "-TaskId",
      "task:continuity",
      "-CheckpointManifestSha256",
      `sha256:${digest("c")}`,
      "-PlanOnly",
    ],
    { cwd: repositoryRoot, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout);
  assert.deepEqual(plan, {
    schemaVersion: "orchestra.p10-working-set-installed-app-restart-plan.v2",
    candidateManifestPath,
    candidateManifestSha256,
    releaseVersion: "10.0.0-acceptance.1",
    releaseChannel: "canary",
    releaseOrdinal: 42,
    applicationPath: "C:\\Program Files\\Orchestra\\orchestra-app.exe",
    applicationSha256: digest("a"),
    sidecarSha256: digest("b"),
    checkpointManifestSha256: digest("c"),
    rendezvousPath: resolve(
      process.env.USERPROFILE,
      ".orchestra",
      "rendezvous.json",
    ),
    serviceRestart: "exact rendezvous PID only",
    appRestart: "exact installed path PID only; sidecar process tree excluded",
    auditReads: 3,
    timeoutSeconds: 180,
    mutatesProjectState: false,
    requiresDedicatedAcceptanceInstallation: true,
  });
});

test("ADR-115: installed restart implementation is PID-scoped, ordered, and fail-closed", async () => {
  const source = await readFile(scriptPath, "utf8");
  const manifestRead = source.indexOf("$candidate = Read-CandidateManifest");
  const appHash = source.indexOf(
    '-Label "Installed application"',
    source.indexOf("if ($PlanOnly)"),
  );
  const initialAudit = source.indexOf("$initialAudit = Read-WorkingSetAudit");
  const stopService = source.indexOf("Stop-Process -Id $initialRendezvous.processId");
  const serviceAudit = source.indexOf("$serviceRestartAudit = Read-WorkingSetAudit");
  const stopApp = source.indexOf("Stop-Process -Id ([int]$applicationProcess.ProcessId)");
  const appAudit = source.indexOf("$appRestartAudit = Read-WorkingSetAudit");

  assert.ok(manifestRead >= 0 && manifestRead < appHash);
  assert.ok(appHash >= 0 && appHash < initialAudit);
  assert.ok(initialAudit < stopService);
  assert.ok(stopService < serviceAudit);
  assert.ok(serviceAudit < stopApp);
  assert.ok(stopApp < appAudit);
  assert.match(source, /CmdletBinding\(SupportsShouldProcess = \$true/u);
  assert.match(source, /\$Force -or \$PSCmdlet\.ShouldProcess/u);
  assert.match(source, /requires -DedicatedAcceptanceInstallation/u);
  assert.match(source, /X-Orchestra-Session/u);
  assert.match(source, /\/handshake/u);
  assert.match(source, /working-set-audit\?limit=256/u);
  assert.match(source, /checkpointManifestSha256/u);
  assert.match(source, /candidateManifestSha256/u);
  assert.match(source, /unique app and sidecar artifacts for windows-x64/u);
  assert.match(source, /responseSha256/u);
  assert.match(source, /projectStateMutations = 0/u);
  assert.doesNotMatch(source, /Stop-Process\s+-Name/iu);
  assert.doesNotMatch(source, /taskkill(?:\.exe)?/iu);
  assert.doesNotMatch(source, /Remove-Item|Clear-Content|Set-Content/iu);
  assert.match(source, /never creates project work, chooses recovery, writes a checkpoint/u);
});

test("ADR-115: malformed candidate coordinates fail before any process observation", () => {
  const result = spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      scriptPath,
      "-ApplicationPath",
      "C:\\Program Files\\Orchestra\\orchestra-app.exe",
      "-CandidateManifestPath",
      candidateManifestPath,
      "-CandidateManifestSha256",
      candidateManifestSha256,
      "-ProjectId",
      "../other-project",
      "-TaskId",
      "task:continuity",
      "-CheckpointManifestSha256",
      digest("c"),
      "-PlanOnly",
    ],
    { cwd: repositoryRoot, encoding: "utf8" },
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /route-safe identifiers/u);
});

test("ADR-115: a release-manifest digest mismatch fails before process observation", () => {
  const result = spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      scriptPath,
      "-ApplicationPath",
      "C:\\Program Files\\Orchestra\\orchestra-app.exe",
      "-CandidateManifestPath",
      candidateManifestPath,
      "-CandidateManifestSha256",
      digest("f"),
      "-ProjectId",
      "project:acceptance",
      "-TaskId",
      "task:continuity",
      "-CheckpointManifestSha256",
      digest("c"),
      "-PlanOnly",
    ],
    { cwd: repositoryRoot, encoding: "utf8" },
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /does not match the frozen candidate digest/u);
  assert.doesNotMatch(result.stderr, /Win32_Process|rendezvous/u);
});
