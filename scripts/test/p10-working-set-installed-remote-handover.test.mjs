// Verifies remote handover transfers working-set custody with signed continuity and predecessor fences intact.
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
  "p10-working-set-installed-remote-handover.ps1",
);

const digest = (letter) => letter.repeat(64);
let temporaryDirectory;
let candidateManifestPath;
let candidateManifestSha256;

before(async () => {
  temporaryDirectory = await mkdtemp(join(tmpdir(), "orchestra-p10-remote-handover-"));
  candidateManifestPath = join(temporaryDirectory, "release-manifest.json");
  const manifest = `${JSON.stringify(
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
    },
    null,
    2,
  )}\n`;
  await writeFile(candidateManifestPath, manifest, "utf8");
  candidateManifestSha256 = createHash("sha256").update(manifest).digest("hex");
});

after(async () => {
  await rm(temporaryDirectory, { recursive: true, force: true });
});

/** Builds child-process arguments for the selected installed scenario. */ function argumentsFor(overrides = {}) {
  const values = {
    ApplicationPath: "C:\\Program Files\\Orchestra\\orchestra-app.exe",
    CandidateManifestPath: candidateManifestPath,
    CandidateManifestSha256: `sha256:${candidateManifestSha256}`,
    ProjectId: "project:acceptance",
    TaskId: "task:continuity",
    WorkerNodeId: "worker:remote-1",
    InitialCheckpointManifestSha256: `sha256:${digest("c")}`,
    RemoteLogicalAgentId: "agent:remote-claude",
    RemoteAttemptId: "attempt:remote-1",
    RemoteRuntimeProfileId: "runtime:remote-claude",
    RemoteModelProfileId: "model:claude",
    SuccessorLogicalAgentId: "agent:local-codex",
    SuccessorAttemptId: "attempt:local-2",
    SuccessorRuntimeProfileId: "runtime:local-codex",
    SuccessorModelProfileId: "model:codex",
    SuccessorDestination: "local:codex",
    ...overrides,
  };
  return Object.entries(values).flatMap(([name, value]) => [`-${name}`, value]);
}

test("ADR-115: remote-handover plan is exact-candidate bound and non-mutating", () => {
  const result = spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      scriptPath,
      ...argumentsFor(),
      "-PlanOnly",
    ],
    { cwd: repositoryRoot, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    schemaVersion: "orchestra.p10-working-set-installed-remote-handover-plan.v1",
    candidateManifestPath,
    candidateManifestSha256,
    releaseVersion: "10.0.0-acceptance.1",
    releaseChannel: "canary",
    releaseOrdinal: 42,
    applicationPath: "C:\\Program Files\\Orchestra\\orchestra-app.exe",
    applicationSha256: digest("a"),
    sidecarSha256: digest("b"),
    workerNodeId: "worker:remote-1",
    initialCheckpointManifestSha256: digest("c"),
    remoteAttemptId: "attempt:remote-1",
    successorAttemptId: "attempt:local-2",
    successorRuntimeProfileId: "runtime:local-codex",
    successorModelProfileId: "model:codex",
    successorDestination: "local:codex",
    observesWorkerDisconnect: true,
    requiresProjectLeadHandover: true,
    requiresSuccessorCheckpoint: true,
    requiresTerminalSubmission: true,
    mutatesProjectState: false,
    timeoutSeconds: 1800,
  });
});

test("ADR-115: observer proves disconnect before separately fenced successor lineage", async () => {
  const source = await readFile(scriptPath, "utf8");
  const initialOnline = source.indexOf('$initialWorker.connectionState -ne "online"');
  const waitDisconnect = source.indexOf('$worker.connectionState -eq "offline"');
  const findSuccessor = source.indexOf("$proof = Find-SuccessorProof");
  const finalOffline = source.indexOf('$finalWorker.connectionState -ne "offline"');
  const receipt = source.indexOf(
    'schemaVersion = "orchestra.p10-working-set-installed-remote-handover.v1"',
  );

  assert.ok(initialOnline >= 0 && initialOnline < waitDisconnect);
  assert.ok(waitDisconnect < findSuccessor);
  assert.ok(findSuccessor < finalOffline);
  assert.ok(finalOffline < receipt);
  assert.match(source, /\/runtime\/remote-workers/u);
  assert.match(source, /working-set-audit\?limit=256/u);
  assert.match(source, /action -ceq "handover"/u);
  assert.match(source, /action -ceq "submit_candidate"/u);
  assert.match(source, /integrity\.algorithm -cne "Ed25519"/u);
  assert.match(source, /projectStateMutationsByHarness = 0/u);
  assert.doesNotMatch(source, /Invoke-WebRequest[\s\S]{0,200}-Method\s+(?:POST|PUT|PATCH|DELETE)/iu);
  assert.doesNotMatch(source, /Stop-Process|taskkill(?:\.exe)?|Remove-Item|Set-Content/iu);
});

test("ADR-115: same-attempt pseudo-handover fails before process observation", () => {
  const result = spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      scriptPath,
      ...argumentsFor({ SuccessorAttemptId: "attempt:remote-1" }),
      "-PlanOnly",
    ],
    { cwd: repositoryRoot, encoding: "utf8" },
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /separately fenced/u);
  assert.doesNotMatch(result.stderr, /Win32_Process|rendezvous/u);
});
