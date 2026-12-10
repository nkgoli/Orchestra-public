// Defines the installed-runtime soak assertions for long-lived session continuity and bounded recovery evidence.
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
  "p10-working-set-installed-24h-soak.ps1",
);
const libraryPath = resolve(
  repositoryRoot,
  "scripts",
  "lib",
  "p10-installed-candidate.ps1",
);

const digest = (letter) => letter.repeat(64);
let temporaryDirectory;
let candidateManifestPath;
let candidateManifestSha256;

before(async () => {
  temporaryDirectory = await mkdtemp(join(tmpdir(), "orchestra-p10-24h-soak-"));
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

/** Builds child-process arguments for the selected installed scenario. */ function argumentsFor() {
  return [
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
    "-InitialCheckpointManifestSha256",
    `sha256:${digest("c")}`,
    "-MinimumCheckpointAdvance",
    "2",
    "-MinimumRehydrations",
    "2",
    "-MaximumObservationGapSeconds",
    "180",
  ];
}

test("ADR-115: 24-hour soak plan is exact-candidate bound and explicitly narrow", () => {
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
    schemaVersion: "orchestra.p10-working-set-installed-24h-soak-plan.v1",
    candidateManifestPath,
    candidateManifestSha256,
    releaseVersion: "10.0.0-acceptance.1",
    releaseChannel: "canary",
    releaseOrdinal: 42,
    applicationPath: "C:\\Program Files\\Orchestra\\orchestra-app.exe",
    applicationSha256: digest("a"),
    sidecarSha256: digest("b"),
    initialCheckpointManifestSha256: digest("c"),
    durationSeconds: 86400,
    pollSeconds: 60,
    minimumCheckpointAdvance: 2,
    minimumRehydrations: 2,
    maximumObservationGapSeconds: 180,
    requiresNonTerminalTask: true,
    mutatesProjectState: false,
    scope: "ADR-115 working-set continuity only; not the complete M10-06 soak",
  });
});

test("ADR-115: soak contract requires 24 real hours, bounded gaps, and immutable lineage", async () => {
  const [source, library] = await Promise.all([
    readFile(scriptPath, "utf8"),
    readFile(libraryPath, "utf8"),
  ]);
  assert.match(source, /\$DurationSeconds -lt 86400/u);
  assert.match(source, /MaximumObservationGapSeconds must exceed PollSeconds/u);
  assert.match(source, /observation gap exceeded its explicit bound/u);
  assert.match(source, /working-set-audit\?limit=1000/u);
  assert.match(source, /predecessorCheckpointId -cne \$latestCheckpointId/u);
  assert.match(source, /duplicate immutable checkpoint identity/u);
  assert.match(source, /integrity\.algorithm -cne "Ed25519"/u);
  assert.match(source, /terminal transition before the soak completed/u);
  assert.match(source, /fullM10SoakClaimed = \$false/u);
  assert.match(source, /projectStateMutationsByHarness = 0/u);
  assert.match(library, /X-Orchestra-Session/u);
  assert.match(library, /unique app and sidecar artifacts for windows-x64/u);
  assert.doesNotMatch(`${source}\n${library}`, /Stop-Process|taskkill(?:\.exe)?|Remove-Item|Set-Content/iu);
  assert.doesNotMatch(
    `${source}\n${library}`,
    /Invoke-WebRequest[\s\S]{0,200}-Method\s+(?:POST|PUT|PATCH|DELETE)/iu,
  );
});

test("ADR-115: a shortened real run is refused before process observation", () => {
  const result = spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      scriptPath,
      ...argumentsFor(),
      "-DurationSeconds",
      "60",
      "-PollSeconds",
      "1",
      "-DedicatedAcceptanceInstallation",
    ],
    { cwd: repositoryRoot, encoding: "utf8" },
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /at least 24 hours/u);
  assert.doesNotMatch(result.stderr, /Win32_Process|rendezvous/u);
});
