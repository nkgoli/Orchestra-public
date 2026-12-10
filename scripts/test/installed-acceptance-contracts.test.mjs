// Checks that installed working-set checks preserve attempt identity, restart evidence and explicit terminal settlement.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

const repositoryRoot = resolve(import.meta.dirname, "..", "..");

test("ADR-115: installed acceptance commands identify their protocol and require a candidate digest", async () => {
  const files = {
    restart: "scripts/p10-working-set-installed-app-restart.ps1",
    remote: "scripts/p10-working-set-installed-remote-handover.ps1",
    soak: "scripts/p10-working-set-installed-24h-soak.ps1",
  };
  const entries = await Promise.all(
    Object.entries(files).map(async ([name, path]) => [
      name,
      await readFile(resolve(repositoryRoot, path), "utf8"),
    ]),
  );
  const source = Object.fromEntries(entries);

  assert.match(
    source.restart,
    /orchestra\.p10-working-set-installed-app-restart\.v2/u,
  );
  assert.match(
    source.remote,
    /orchestra\.p10-working-set-installed-remote-handover\.v1/u,
  );
  assert.match(
    source.soak,
    /orchestra\.p10-working-set-installed-24h-soak\.v1/u,
  );
  for (const script of [source.restart, source.remote, source.soak]) {
    assert.match(script, /CandidateManifestSha256/u);
  }
});

test("ADR-115: the combined installed contract command includes all three paths and their shared manifest checks", async () => {
  const packageJson = JSON.parse(
    await readFile(resolve(repositoryRoot, "package.json"), "utf8"),
  );
  const command = packageJson.scripts[
    "test:p10-working-set-installed-acceptance-contracts"
  ];
  assert.equal(typeof command, "string");
  for (const file of [
    "p10-working-set-installed-app-restart.test.mjs",
    "p10-working-set-installed-remote-handover.test.mjs",
    "p10-working-set-installed-24h-soak.test.mjs",
    "installed-acceptance-contracts.test.mjs",
  ]) {
    assert.match(command, new RegExp(file.replaceAll(".", "\\."), "u"));
  }
});

test("ADR-115: every installed entry point rejects an exact-hash manifest without both Windows binary roles", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "orchestra-p10-bad-manifest-"));
  try {
    const manifestPath = join(temporaryDirectory, "release-manifest.json");
    const manifest = `${JSON.stringify({
      releaseVersion: "10.0.0-ineligible",
      channel: "canary",
      releaseOrdinal: 43,
      artifacts: [{
        role: "sidecar",
        platform: "windows-x64",
        size: 100,
        digest: "b".repeat(64),
      }],
    })}\n`;
    await writeFile(manifestPath, manifest, "utf8");
    const manifestSha256 = createHash("sha256").update(manifest).digest("hex");
    const common = [
      "-ApplicationPath",
      "C:\\Program Files\\Orchestra\\orchestra-app.exe",
      "-CandidateManifestPath",
      manifestPath,
      "-CandidateManifestSha256",
      manifestSha256,
      "-ProjectId",
      "project:acceptance",
      "-TaskId",
      "task:continuity",
    ];
    const cases = [
      {
        script: "p10-working-set-installed-app-restart.ps1",
        args: [
          ...common,
          "-CheckpointManifestSha256",
          "c".repeat(64),
        ],
      },
      {
        script: "p10-working-set-installed-remote-handover.ps1",
        args: [
          ...common,
          "-WorkerNodeId",
          "worker:remote-1",
          "-InitialCheckpointManifestSha256",
          "c".repeat(64),
          "-RemoteLogicalAgentId",
          "agent:remote",
          "-RemoteAttemptId",
          "attempt:remote",
          "-RemoteRuntimeProfileId",
          "runtime:remote",
          "-RemoteModelProfileId",
          "model:remote",
          "-SuccessorLogicalAgentId",
          "agent:local",
          "-SuccessorAttemptId",
          "attempt:local",
          "-SuccessorRuntimeProfileId",
          "runtime:local",
          "-SuccessorModelProfileId",
          "model:local",
          "-SuccessorDestination",
          "local:codex",
        ],
      },
      {
        script: "p10-working-set-installed-24h-soak.ps1",
        args: [
          ...common,
          "-InitialCheckpointManifestSha256",
          "c".repeat(64),
          "-MinimumCheckpointAdvance",
          "2",
          "-MinimumRehydrations",
          "2",
          "-MaximumObservationGapSeconds",
          "180",
        ],
      },
    ];
    for (const entry of cases) {
      const result = spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          resolve(repositoryRoot, "scripts", entry.script),
          ...entry.args,
          "-PlanOnly",
        ],
        { cwd: repositoryRoot, encoding: "utf8" },
      );
      assert.notEqual(result.status, 0, entry.script);
      assert.match(result.stderr, /unique app and sidecar artifacts for windows-x64/u);
      assert.doesNotMatch(result.stderr, /Win32_Process|rendezvous/u);
    }
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});
