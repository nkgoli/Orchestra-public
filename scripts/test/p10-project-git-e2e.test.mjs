// Runs the owned temporary-repository journey for Task branches, candidate commits and project-branch integration.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { nativeRuntimeHookSources, stageNativeRuntimeHooks } from "../../service/scripts/stage-native-runtime-hooks.mjs";
import { assertSourcePreserved, assertPublicationEvidence, caseBudgetStopReason, caseLimits, CASES, CASE_WALL_CLOCK_MS, createSourceFixture, developmentRuntime, fileSnapshot, FUNCTIONAL_CHECK, git, objective,
  parseOptions, projectGitEvidence, publishedTree, RUNTIME, ROSTER_READINESS_MS, rosterReadinessEvidence, startedTurns, team, TURN_STOP_TRIGGER,
  selectRuntimePayload, verifyRuntimeSelection, waitForRosterReady, welcomeProject, within } from "../p10-project-git-e2e.mjs";

test("P10GIT: explicit dry-by-default roots and exact live release coordinates", () => {
  const serviceRoot = resolve(import.meta.dirname, "../..");
  const fixtureRoot = join(serviceRoot, "e2e-fixtures");
  assert.equal(parseOptions(["--service-root", serviceRoot, "--fixture-root", fixtureRoot]).live, false);
  const roots = ["--service-root", serviceRoot, "--fixture-root", fixtureRoot];
  assert.equal(parseOptions(roots).durationMinutes, 20, "The existing twenty-minute default remains unchanged");
  for (const minutes of ["20", "40"]) {
    const options = parseOptions([...roots, "--duration-minutes", minutes]);
    assert.equal(options.durationMinutes, Number(minutes));
    assert.equal(options.live, false, "A duration choice never grants live-provider authority");
  }
  for (const minutes of ["0", "-1", "21", "39", "41", "60", "Infinity", "NaN", "040", "40.0", "4e1", " 40", "40 ", "", "--live"]) {
    assert.throws(() => parseOptions([...roots, "--duration-minutes", minutes]), /PROJECT_GIT_E2E_DURATION_INVALID/u);
  }
  assert.throws(() => parseOptions([...roots, "--duration-minutes"]), /PROJECT_GIT_E2E_ARGUMENT_INVALID/u);
  assert.throws(() => parseOptions([...roots, "--duration-minutes", "40", "--duration-minutes", "20"]), /PROJECT_GIT_E2E_ARGUMENT_INVALID/u);
  assert.throws(() => parseOptions([...roots, "--live", "--duration-minutes", "40"]), /PROJECT_GIT_E2E_PROTECTED_PIDS_REQUIRED/u);
  assert.throws(() => parseOptions(["--service-root", "relative", "--fixture-root", fixtureRoot]));
  assert.throws(() => parseOptions(["--service-root", serviceRoot, "--fixture-root", fixtureRoot, "--live"]));
  assert.throws(() => parseOptions(["--service-root", serviceRoot, "--fixture-root", fixtureRoot, "--provider", "different"]));
  assert.equal(parseOptions(["--service-root", serviceRoot, "--fixture-root", fixtureRoot,
    "--live", "--protected-app-pid", "39264", "--protected-sidecar-pid", "27756", "--case", "git"]).caseId, "git");
  assert.equal(parseOptions(["--service-root", serviceRoot, "--fixture-root", fixtureRoot,
    "--setup-only", "--protected-app-pid", "39264", "--protected-sidecar-pid", "27756"]).setupOnly, true);
  assert.throws(() => parseOptions(["--service-root", serviceRoot, "--fixture-root", fixtureRoot, "--setup-only", "--live"]));
  assert.equal(parseOptions(["--service-root", serviceRoot, "--fixture-root", fixtureRoot, "--development-runtime-sha256", "a".repeat(64)]).developmentRuntimeSha256, "a".repeat(64));
  for (const digest of ["A".repeat(64), "a".repeat(63), `sha256:${"a".repeat(64)}`, "relative/runtime"]) {
    assert.throws(() => parseOptions(["--service-root", serviceRoot, "--fixture-root", fixtureRoot, "--development-runtime-sha256", digest]));
  }
  assert.throws(() => parseOptions(["--service-root", serviceRoot, "--fixture-root", fixtureRoot, "--development-runtime-root", serviceRoot]));
  assert.equal(within(fixtureRoot, serviceRoot), true);
  assert.equal(within(`${serviceRoot}-sibling`, serviceRoot), false);
});

test("P10GIT: frozen four-agent native-auth assignment and exact integration objective", async () => {
  assert.deepEqual(RUNTIME, { runtimeKind: "codex-cli", configuredModel: "gpt-6-astra", executionBackendId: "acp-runtime" });
  const roster = team();
  assert.deepEqual([roster.manager, ...roster.consultants].map(({ id }) => id), ["lead", "builder-total", "builder-label", "integrator"]);
  assert.ok([roster.manager, ...roster.consultants].every((agent) => agent.providerProfileId === undefined && agent.configuredModel === "gpt-6-astra"));
  for (const caseId of CASES) {
    assert.match(objective(caseId), /merge BOTH selected commit SHAs/u);
    assert.match(objective(caseId), /explicit dependencies on both producing Tasks/u);
    assert.match(objective(caseId), /Do not create a separate technical-review Task/u);
  }
  const source = await readFile(new URL("../p10-project-git-e2e.mjs", import.meta.url), "utf8");
  assert.match(source, /spawn\(payload.node, \[mainPath\]/u);
  assert.doesNotMatch(source, /startSidecar\(|workExecutorFactory\s*:|persistentSessionFactory\s*:/u);
  assert.match(source, /if \(!options.live && !options.setupOnly\) return preparation/u);
  assert.match(source, /LIVE_PROVIDER_TESTS/u);
  assert.match(source, /if \(result.status !== "passed"\) break/u);
  assert.match(source, /readOnly: true/u);
  assert.doesNotMatch(source, /git\([^\n]+\["push"/u);
});

const fixtureDigest = (value) => createHash("sha256").update(value).digest("hex");

/** Builds the deterministic runtime used by the Git end-to-end test. */ async function runtimeFixture() {
  const parent = resolve(import.meta.dirname, "../..");
  const root = await mkdtemp(join(parent, ".p10-git-runtime-contract-"));
  const runtimeRoot = join(root, "app/src-tauri/resources/agent-runtime");
  const sourceRoot = join(root, "integrations/acp/runtime-host");
  const launcherSourceRoot = join(root, "integrations/acp/orchestra-runtime-host");
  const contents = {
    "node_modules/acpx/package.json": "fixture acpx",
    "node_modules/@agentclientprotocol/codex-acp/dist/index.js": "fixture codex",
    "node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js": "fixture claude",
    "orchestra-runtime-host/index.js": "fixture host",
    "orchestra-runtime-host/public-commentary.js": "fixture permission module",
    "orchestra-runtime-host/helpers/fixture.js": "fixture nested helper",
    "public-commentary-server.mjs": "fixture bridge",
    "terminal-notification.mjs": "fixture terminal",
    "managed-mcp/launch-manifest.json": "fixture managed manifest",
  };
  for (const [path, content] of Object.entries(contents)) {
    const destination = join(runtimeRoot, path); await mkdir(dirname(destination), { recursive: true }); await writeFile(destination, content);
    if (path.startsWith("orchestra-runtime-host/")) {
      const source = join(sourceRoot, path.slice("orchestra-runtime-host/".length)); await mkdir(dirname(source), { recursive: true }); await writeFile(source, content);
    }
    if (path.startsWith("orchestra-runtime-host/")) {
      const source = join(launcherSourceRoot, path.slice("orchestra-runtime-host/".length)); await mkdir(dirname(source), { recursive: true }); await writeFile(source, content);
    }
  }
  const manifest = { schemaVersion: "orchestra.acp-runtime.v4", sourceDigest: fixtureDigest("fixture sources"),
    packs: ["agent-core", "managed-mcp"].map((id) => ({ id, fileName: `${id}.pack.gz`, sizeBytes: 1, sha256: fixtureDigest(id) })),
    files: Object.entries(contents).map(([path, content]) => ({ path,
      pack: path.startsWith("managed-mcp/") ? "managed-mcp" : "agent-core",
      sizeBytes: Buffer.byteLength(content), sha256: fixtureDigest(content) })) };
  const manifestPath = join(runtimeRoot, "runtime-manifest.json");

  const writeManifest = async () => { const bytes = JSON.stringify(manifest); await writeFile(manifestPath, bytes); return fixtureDigest(bytes); };
  const expectedDigest = await writeManifest();
  return { root, runtimeRoot, sourceRoot, contents, manifest, manifestPath, expectedDigest, writeManifest,

    /** Releases the fixture resources registered by this test. */ async cleanup() { assert.ok(within(root, parent) && root !== parent && root.includes(".p10-git-runtime-contract-")); await rm(root, { recursive: true }); } };
}

test("P10GIT: Development runtime opt-in preserves installed coordinates and requires exact built source", async () => {
  const fixture = await runtimeFixture();
  try {
    const installed = { node: "verified-installed-node", nodeDigest: "1".repeat(64), helper: "verified-installed-helper", helperDigest: "sha256:installed",
      runtimeRoot: join(fixture.root, "protected-installed/runtime"), runtimeDigest: "2".repeat(64), required: { original: "3".repeat(64) },
      protectedDataRoot: join(fixture.root, "protected-installed") };
    const before = structuredClone(installed);
    assert.equal(await selectRuntimePayload(installed, { serviceRoot: fixture.root }), installed, "Default remains the original installed payload");
    const selected = await selectRuntimePayload(installed, { serviceRoot: fixture.root, developmentRuntimeSha256: fixture.expectedDigest });
    assert.deepEqual(installed, before, "The installed descriptor is never mutated");
    for (const key of ["node", "nodeDigest", "helper", "helperDigest", "protectedDataRoot"]) assert.equal(selected[key], installed[key]);
    assert.equal(selected.installedRuntimeRoot, installed.runtimeRoot); assert.equal(selected.installedRuntimeDigest, installed.runtimeDigest);
    assert.equal(selected.runtimeRoot.toLowerCase(), fixture.runtimeRoot.toLowerCase()); assert.equal(selected.runtimeDigest, fixture.expectedDigest);
    assert.equal(selected.required["orchestra-runtime-host/public-commentary.js"], fixtureDigest("fixture permission module"));
    for (const [path, content] of Object.entries(fixture.contents).filter(([path]) => path.startsWith("orchestra-runtime-host/"))) {
      assert.equal(selected.required[path], fixtureDigest(content), "Every launcher and nested source file is manifest-bound");
      assert.equal(selected.developmentRuntime.sourceFiles[path.slice("orchestra-runtime-host/".length)], fixtureDigest(content));
    }
    await verifyRuntimeSelection(selected);
    await assert.rejects(selectRuntimePayload({ ...installed, protectedDataRoot: fixture.root }, { serviceRoot: fixture.root, developmentRuntimeSha256: fixture.expectedDigest }), /PROTECTED_ROOT/u);
  } finally { await fixture.cleanup(); }
});

test("P10GIT: packaged native hooks and the generated bridge stay bound to their sources", async () => {
  const fixture = await runtimeFixture();
  try {
    const hooks = nativeRuntimeHookSources(fixture.root);
    const bridge = "managed-command-process.js";
    await writeFile(join(fixture.sourceRoot, bridge), "fixture source bridge");
    for (const file of hooks) {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, "fixture hook " + basename(file));
    }
    await stageNativeRuntimeHooks(fixture.root, fixture.runtimeRoot);
    for (const file of [bridge, ...hooks.map(file => basename(file))]) {
      const path = "orchestra-runtime-host/" + file;
      const bytes = await readFile(join(fixture.runtimeRoot, path));
      fixture.manifest.files.push({ path, pack: "agent-core", sizeBytes: bytes.length, sha256: fixtureDigest(bytes) });
    }
    const digest = await fixture.writeManifest();
    const runtime = await developmentRuntime(fixture.root, digest);
    assert.equal(runtime.checkedFiles["orchestra-runtime-host/" + basename(hooks[0])], fixtureDigest("fixture hook " + basename(hooks[0])));
    await writeFile(hooks[0], "edited after packaging");
    await assert.rejects(developmentRuntime(fixture.root, digest), /must match the exact selected checkout source/u);
    await writeFile(hooks[0], "fixture hook " + basename(hooks[0]));
    await writeFile(join(fixture.runtimeRoot, "orchestra-runtime-host", bridge), "unexpected rewrite");
    await assert.rejects(developmentRuntime(fixture.root, digest), /must match the exact selected checkout source/u);
  } finally { await fixture.cleanup(); }
});

test("P10GIT: Development runtime digest, manifest and Windows path errors fail before any spawn", async () => {
  const fixture = await runtimeFixture();
  try {
    await assert.rejects(developmentRuntime(fixture.root, "0".repeat(64)), /DIGEST_MISMATCH/u);
    await assert.rejects(developmentRuntime(fixture.root, "invalid"), /DIGEST_INVALID/u);
    await assert.rejects(developmentRuntime("relative", fixture.expectedDigest), /ABSOLUTE_ROOT_REQUIRED/u);
    const original = structuredClone(fixture.manifest);
    for (const path of ["../escape", "C:/escape", "orchestra-runtime-host/../escape", "NODE_MODULES/ACPX/PACKAGE.JSON"]) {
      fixture.manifest.files.push({ ...original.files[0], path }); const digest = await fixture.writeManifest();
      await assert.rejects(developmentRuntime(fixture.root, digest)); fixture.manifest.files.pop();
    }
    const launcherIndex = fixture.manifest.files.findIndex(({ path }) => path === "orchestra-runtime-host/index.js");
    const launcher = structuredClone(fixture.manifest.files[launcherIndex]);
    for (const changed of [{ sizeBytes: launcher.sizeBytes + 1 }, { sha256: "0".repeat(64) }]) {
      fixture.manifest.files[launcherIndex] = { ...launcher, ...changed };
      await assert.rejects(developmentRuntime(fixture.root, await fixture.writeManifest()), /file (?:size|digest) must match/u);
    }
    fixture.manifest.files.splice(launcherIndex, 1);
    await assert.rejects(developmentRuntime(fixture.root, await fixture.writeManifest()), /complete host directory/u);
    fixture.manifest.files.splice(launcherIndex, 0, launcher);
    fixture.manifest.files.push({ ...launcher, path: "orchestra-runtime-host/unlisted.py" });
    await assert.rejects(developmentRuntime(fixture.root, await fixture.writeManifest()), /complete host directory/u);
    fixture.manifest.files.pop();
    fixture.manifest.packs.pop(); const invalidManifest = await fixture.writeManifest();
    await assert.rejects(developmentRuntime(fixture.root, invalidManifest), /RUNTIME_DEPENDENCY_MANIFEST_INVALID/u);
    const source = await readFile(new URL("../p10-project-git-e2e.mjs", import.meta.url), "utf8");
    const mainSource = source.slice(source.indexOf("export async function main("));
    assert.ok(mainSource.indexOf("selectRuntimePayload(await frozenPayload(), options)") < mainSource.indexOf("await mkdtemp("));
  } finally { await fixture.cleanup(); }
});

test("P10GIT: staged runtime required files and host sources must remain byte-exact throughout the case", async () => {
  const fixture = await runtimeFixture();
  try {
    const selected = await developmentRuntime(fixture.root, fixture.expectedDigest);
    const payload = { runtimeDigest: fixture.expectedDigest, developmentRuntime: selected };
    const permissionFile = join(fixture.runtimeRoot, "orchestra-runtime-host/public-commentary.js");
    await writeFile(permissionFile, "changed staged permission module");
    await assert.rejects(verifyRuntimeSelection(payload), /exact selected checkout source/u);
    await writeFile(permissionFile, "fixture permission module");
    await writeFile(join(fixture.sourceRoot, "public-commentary.js"), "changed checkout source");
    await assert.rejects(verifyRuntimeSelection(payload), /exact selected checkout source/u);
    await writeFile(join(fixture.sourceRoot, "public-commentary.js"), "fixture permission module");
    for (const [path, content] of Object.entries(fixture.contents).filter(([path]) => path.startsWith("orchestra-runtime-host/"))) {
      const staged = join(fixture.runtimeRoot, path);
      const source = join(fixture.sourceRoot, path.slice("orchestra-runtime-host/".length));
      await writeFile(staged, "tampered staged launcher");
      await assert.rejects(verifyRuntimeSelection(payload), /host must match the exact selected checkout source/u);
      await writeFile(staged, content);
      await writeFile(source, "tampered source launcher");
      await assert.rejects(verifyRuntimeSelection(payload), /host must match the exact selected checkout source/u);
      // Equal source/stage tampering still fails the pinned manifest digest.
      const tampered = `X${content.slice(1)}`;
      await writeFile(source, tampered); await writeFile(staged, tampered);
      await assert.rejects(verifyRuntimeSelection(payload), /file digest must match/u);
      await writeFile(source, content); await writeFile(staged, content);
    }
    for (const directory of [fixture.sourceRoot, join(fixture.runtimeRoot, "orchestra-runtime-host")]) {
      const extra = join(directory, "untracked-launcher.py");
      await writeFile(extra, "extra launcher");
      await assert.rejects(verifyRuntimeSelection(payload), /host must match the exact selected checkout source/u);
      await rm(extra);
    }
    await verifyRuntimeSelection(payload);
    const requiredFile = join(fixture.runtimeRoot, "node_modules/acpx/package.json");
    await writeFile(requiredFile, "bad fixture!");
    await assert.rejects(verifyRuntimeSelection(payload), /file (?:size|digest) must match/u);
    await rm(requiredFile);
    await assert.rejects(verifyRuntimeSelection(payload), { code: "ENOENT" });
    await writeFile(requiredFile, "fixture acpx");
    await writeFile(fixture.manifestPath, "{}");
    await assert.rejects(verifyRuntimeSelection(payload), /DIGEST_MISMATCH/u);
  } finally { await fixture.cleanup(); }
});

test("P10GIT: Development runtime never admits a reparse-backed staged host directory", async () => {
  const fixture = await runtimeFixture();
  try {
    const host = join(fixture.runtimeRoot, "orchestra-runtime-host");
    assert.ok(within(host, fixture.root) && host !== fixture.root);
    await rm(host, { recursive: true });
    await symlink(fixture.sourceRoot, host, "junction");
    await assert.rejects(developmentRuntime(fixture.root, fixture.expectedDigest), /DIRECTORY_BOUNDARY_INVALID/u);
  } finally { await fixture.cleanup(); }
  for (const side of ["source", "stage"]) {
    for (const nested of [false, true]) {
      const launcherFixture = await runtimeFixture();
      try {
        const source = launcherFixture.sourceRoot;
        const stage = join(launcherFixture.runtimeRoot, "orchestra-runtime-host");
        const link = join(side === "source" ? source : stage, ...(nested ? ["helpers"] : []));
        const target = join(side === "source" ? stage : source, ...(nested ? ["helpers"] : []));
        assert.ok(within(link, launcherFixture.root) && link !== launcherFixture.root);
        await rm(link, { recursive: true });
        await symlink(target, link, "junction");
        await assert.rejects(developmentRuntime(launcherFixture.root, launcherFixture.expectedDigest),
          nested ? /SNAPSHOT_BOUNDARY_INVALID/u : /DIRECTORY_BOUNDARY_INVALID/u);
      } finally { await launcherFixture.cleanup(); }
    }
  }
});

test("P10GIT: production Welcome bootstrap is empty, exact, and retained", () => {
  const welcome = { id: "welcome", name: "Welcome", team: { consultants: [] } };
  assert.equal(welcomeProject({ projects: [welcome] }), welcome);
  assert.throws(() => welcomeProject({ projects: [] }));
  assert.throws(() => welcomeProject({ projects: [{ ...welcome, team: team() }] }));
});

test("P10GIT: functional probe executes true tab whitespace against correct and incorrect modules", async () => {
  const parent = resolve(import.meta.dirname, "../..");
  const root = await mkdtemp(join(parent, ".p10-git-functional-contract-"));
  try {
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src", "total.mjs"), 'export function total(values) { if (!Array.isArray(values) || values.some(x => typeof x !== "number" || !Number.isFinite(x))) throw new TypeError(); return values.reduce((a,b) => a+b,0); }');
    const correct = 'export function label(value) { if (typeof value !== "string") throw new TypeError(); return value.trim().replace(/\\s+/g," ").toUpperCase(); }';
    await writeFile(join(root, "src", "label.mjs"), correct);
    execFileSync(process.execPath, ["--input-type=module", "--eval", FUNCTIONAL_CHECK], { cwd: root, windowsHide: true, timeout: 5000, stdio: "pipe" });
    await writeFile(join(root, "src", "label.mjs"), correct.replace("/\\s+/g", "/ +/g"));
    assert.throws(() => execFileSync(process.execPath, ["--input-type=module", "--eval", FUNCTIONAL_CHECK], { cwd: root, windowsHide: true, timeout: 5000, stdio: "pipe" }));
  } finally {
    assert.ok(within(root, parent) && root !== parent && root.includes(".p10-git-functional-contract-"));
    await rm(root, { recursive: true });
  }
});

test("P10GIT: an agent-workspace git.exe cannot shadow the trusted Git invocation", async () => {
  const parent = resolve(import.meta.dirname, "../..");
  const root = await mkdtemp(join(parent, ".p10-git-shadow-contract-"));
  try {
    // An invalid executable is sufficient to catch workspace-first resolution;
    // no executable payload is introduced or run by this regression fixture.
    await writeFile(join(root, "git.exe"), "not a Windows executable");
    assert.match(git(root, ["--version"]), /^git version /u);
    const source = await readFile(new URL("../p10-project-git-e2e.mjs", import.meta.url), "utf8");
    assert.match(source, /cwd: dirname\(process.execPath\)/u);
    assert.match(source, /"core.autocrlf=false", "-C", cwd, \.\.\.args/u);
    assert.match(source, /"core.longpaths=true"/u);
    git(root, ["init", "--initial-branch=fixture"]);
    git(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "Fixture"]);
    const longRef = `refs/heads/${"long-ref-".repeat(24)}`;
    git(root, ["update-ref", longRef, "HEAD"]);
    assert.equal(git(root, ["rev-parse", longRef]), git(root, ["rev-parse", "HEAD"]));
  } finally {
    assert.ok(within(root, parent) && root !== parent && root.includes(".p10-git-shadow-contract-"));
    await rm(root, { recursive: true });
  }
});

test("P10GIT: observed start accounting deduplicates metadata and includes correction turns", () => {
  const records = [
    { diagnosticId: "d1", code: "MANAGER_TURN_DISPATCHED" },
    { diagnosticId: "d2", code: "CODING_CLI_DISPATCHED" },
    { diagnosticId: "d3", code: "CODING_CLI_TERMINAL_REPAIR_DISPATCHED" },
    { diagnosticId: "d4", code: "ACP_HOST_READY" },
    { diagnosticId: "d1", code: "MANAGER_TURN_DISPATCHED" },
  ];
  assert.deepEqual(startedTurns(records).map(({ diagnosticId }) => diagnosticId), ["d1", "d2", "d3"]);
  assert.equal(TURN_STOP_TRIGGER, 12); assert.equal(CASE_WALL_CLOCK_MS, 1_200_000);
  assert.deepEqual(caseLimits(), { durationMinutes: 20, stopTriggerStartedTurns: 12, stopTriggerWallClockMs: 1_200_000 });
  assert.deepEqual(caseLimits(40), { durationMinutes: 40, stopTriggerStartedTurns: 12, stopTriggerWallClockMs: 2_400_000 });
  for (const durationMinutes of [0, 21, 39, 41, 60, Infinity, NaN, "40", null]) {
    assert.throws(() => caseLimits(durationMinutes), /PROJECT_GIT_E2E_DURATION_INVALID/u);
    assert.throws(() => caseBudgetStopReason({ startedTurns: 0, elapsedMs: 0, durationMinutes }), /PROJECT_GIT_E2E_DURATION_INVALID/u);
  }
  for (const durationMinutes of [20, 40]) {
    const wallClockMs = caseLimits(durationMinutes).stopTriggerWallClockMs;
    assert.equal(caseBudgetStopReason({ startedTurns: 11, elapsedMs: wallClockMs - 1, durationMinutes }), undefined);
    assert.equal(caseBudgetStopReason({ startedTurns: 11, elapsedMs: wallClockMs, durationMinutes }), "PROJECT_GIT_E2E_WALL_CLOCK_STOP_TRIGGER");
    assert.equal(caseBudgetStopReason({ startedTurns: 11, elapsedMs: wallClockMs + 1, durationMinutes }), "PROJECT_GIT_E2E_WALL_CLOCK_STOP_TRIGGER");
    for (const elapsedMs of [0, CASE_WALL_CLOCK_MS, wallClockMs]) {
      assert.equal(caseBudgetStopReason({ startedTurns: 12, elapsedMs, durationMinutes }), "PROJECT_GIT_E2E_TURN_STOP_TRIGGER");
      assert.equal(caseBudgetStopReason({ startedTurns: 13, elapsedMs, durationMinutes }), "PROJECT_GIT_E2E_TURN_STOP_TRIGGER");
    }
  }
  assert.equal(caseBudgetStopReason({ startedTurns: 11, elapsedMs: CASE_WALL_CLOCK_MS }), "PROJECT_GIT_E2E_WALL_CLOCK_STOP_TRIGGER");
  assert.equal(caseBudgetStopReason({ startedTurns: 11, elapsedMs: CASE_WALL_CLOCK_MS, durationMinutes: 40 }), undefined);
});

/** Builds the runtime readiness projection used by the Git journey. */ function readinessProjection(state, agentStates = Array(4).fill(state)) {
  const roster = team();
  return { workspaceTeam: roster, managerCommunication: { state,
    agents: [roster.manager, ...roster.consultants].map(({ id }, index) => ({ agentId: id, state: agentStates[index] })) } };
}

test("P10GIT: asynchronous starting roster reaches exact ready state before the objective", async () => {
  const projections = [readinessProjection("starting"), readinessProjection("starting", ["ready", "ready", "starting", "ready"]), readinessProjection("ready")];
  const observations = []; let clock = 0, reads = 0, supervisorChecks = 0;
  const projection = await waitForRosterReady({ deadline: ROSTER_READINESS_MS, now: () => clock,
    readProjection: async () => projections[reads++], observe: async () => { supervisorChecks += 1; }, getStopReason: () => undefined,
    onObservation: (snapshot) => observations.push(snapshot), sleep: async (ms) => { clock += ms; } });
  assert.equal(ROSTER_READINESS_MS, 90_000);
  assert.deepEqual(projection, readinessProjection("ready")); assert.equal(reads, 3); assert.equal(clock, 500);
  assert.equal(supervisorChecks, 6); assert.deepEqual(observations.map(({ state }) => state), ["starting", "starting", "ready"]);
  const source = await readFile(new URL("../p10-project-git-e2e.mjs", import.meta.url), "utf8");
  assert.ok(source.indexOf("latest = await waitForRosterReady(") < source.indexOf('stage = "objective-and-provider-work"'));
  assert.match(source, /readinessBudgetMs = Math\.min\(ROSTER_READINESS_MS, limits\.stopTriggerWallClockMs\)/u);
  assert.match(source, /deadline: armedAt \+ readinessBudgetMs/u);
  assert.match(source, /durationMinutes: limits\.durationMinutes/u);
  assert.match(source, /result = \{[^\n]+\.\.\.limits/u);
  assert.match(source, /\.\.\.caseLimits\(options\.durationMinutes\)/u);
});

test("P10GIT: failed roster stops immediately with allowlisted readiness evidence", async () => {
  const projection = readinessProjection("starting", ["ready", "failed", "starting", "starting"]);
  projection.managerCommunication.agents[1].reasonCode = "PROVIDER_AUTH_FAILED";
  projection.managerCommunication.agents[1].rawOutput = "must not enter evidence";
  projection.managerCommunication.secret = "must not enter evidence";
  let reads = 0, sleeps = 0; const observations = [];
  await assert.rejects(waitForRosterReady({ deadline: 90_000, now: () => 0,
    readProjection: async () => { reads += 1; return projection; }, observe: async () => {}, getStopReason: () => undefined,
    onObservation: (snapshot) => observations.push(snapshot), sleep: async () => { sleeps += 1; } }), /PROJECT_GIT_E2E_ROSTER_READINESS_FAILED/u);
  assert.equal(reads, 1); assert.equal(sleeps, 0);
  assert.equal(observations[0].agents[1].reasonCode, "PROVIDER_AUTH_FAILED");
  assert.doesNotMatch(JSON.stringify(observations), /must not enter|rawOutput|secret/u);
  const unexpected = readinessProjection("starting"); unexpected.managerCommunication.agents[0].agentId = "arbitrary content";
  assert.equal(rosterReadinessEvidence(unexpected, "now").agents[0].agentId, "unexpected");
});

test("P10GIT: roster timeout and supervisor stop cannot post an objective or extend the bound", async () => {
  let clock = 0, reads = 0;
  await assert.rejects(waitForRosterReady({ deadline: 1000, now: () => clock,
    readProjection: async () => { reads += 1; return readinessProjection("starting"); }, observe: async () => {}, getStopReason: () => undefined,
    onObservation: () => {}, sleep: async (ms) => { clock += ms; } }), /PROJECT_GIT_E2E_ROSTER_READINESS_TIMEOUT/u);
  assert.equal(clock, 1000); assert.equal(reads, 4);
  reads = 0;
  await assert.rejects(waitForRosterReady({ deadline: 90_000, now: () => 0,
    readProjection: async () => { reads += 1; return readinessProjection("ready"); }, observe: async () => {},
    getStopReason: () => "PROJECT_GIT_E2E_TURN_STOP_TRIGGER", onObservation: () => {}, sleep: async () => {} }), /PROJECT_GIT_E2E_TURN_STOP_TRIGGER/u);
  assert.equal(reads, 0);
  for (const durationMinutes of [20, 40]) {
    const elapsedMs = caseLimits(durationMinutes).stopTriggerWallClockMs;
    await assert.rejects(waitForRosterReady({ deadline: elapsedMs + ROSTER_READINESS_MS, now: () => elapsedMs,
      readProjection: async () => { reads += 1; return readinessProjection("ready"); }, observe: async () => {},
      getStopReason: () => caseBudgetStopReason({ startedTurns: 11, elapsedMs, durationMinutes }),
      onObservation: () => {}, sleep: async () => {} }), /PROJECT_GIT_E2E_WALL_CLOCK_STOP_TRIGGER/u);
    assert.equal(reads, 0, "Even a ready roster cannot outlive the selected overall duration");
    await assert.rejects(waitForRosterReady({ deadline: ROSTER_READINESS_MS, now: () => 0,
      readProjection: async () => { reads += 1; return readinessProjection("ready"); }, observe: async () => {},
      getStopReason: () => caseBudgetStopReason({ startedTurns: 12, elapsedMs: 0, durationMinutes }),
      onObservation: () => {}, sleep: async () => {} }), /PROJECT_GIT_E2E_TURN_STOP_TRIGGER/u);
    assert.equal(reads, 0, "The extended duration never raises the twelve-start stop trigger");
  }
  await assert.rejects(waitForRosterReady({ deadline: 90_000, now: () => clock,
    readProjection: async () => { clock = 90_000; return readinessProjection("ready"); }, observe: async () => {}, getStopReason: () => undefined,
    onObservation: () => {}, sleep: async () => {} }), /PROJECT_GIT_E2E_ROSTER_READINESS_TIMEOUT/u);
});

test("P10GIT: four ready states cannot substitute different logical agent identities", async () => {
  const projection = readinessProjection("ready"); projection.managerCommunication.agents[3].agentId = "other-agent";
  await assert.rejects(waitForRosterReady({ deadline: 90_000, now: () => 0, readProjection: async () => projection,
    observe: async () => {}, getStopReason: () => undefined, onObservation: () => {}, sleep: async () => {} }), /Exact frozen roster identities/u);
});

test("P10GIT: paged directory trees remain pinned to one exact commit", async () => {
  const commitSha = "a".repeat(40);
  const calls = [];
  const tree = await publishedTree(async (route) => {
    calls.push(route);
    return { commitSha, entries: route.includes("prefix=src") ? [{ path: "src/total.mjs", kind: "file", objectId: "b".repeat(40) }] :
      [{ path: "src", kind: "directory", objectId: "c".repeat(40) }] };
  }, "fixture");
  assert.equal(tree.entries.length, 2);
  assert.ok(calls[1].includes(`commit=${commitSha}`));
  assert.ok(calls[1].includes("prefix=src"));
});

test("P10GIT: local source fixtures preserve history and staged/unstaged/untracked bytes", async () => {
  const parent = resolve(import.meta.dirname, "../..");
  const root = await mkdtemp(join(parent, ".p10-git-harness-contract-"));
  try {
    for (const caseId of CASES) {
      const source = join(root, caseId);
      await createSourceFixture(source, caseId);
      const before = await fileSnapshot(source, new Set([".orchestra"]));
      if (caseId === "fresh") assert.deepEqual(before, {});
      if (caseId === "import") assert.ok(before["src/starter.mjs"] && !before[".git/"]);
      if (caseId === "git") {
        const status = execFileSync("git", ["--no-optional-locks", "status", "--porcelain=v1"], { cwd: source, windowsHide: true, encoding: "utf8" });
        assert.match(status, /^M  staged-sentinel.txt$/mu);
        assert.match(status, /^ M unstaged-sentinel.txt$/mu);
        assert.match(status, /^\?\? untracked-sentinel.txt$/mu);
        assert.equal(execFileSync("git", ["rev-list", "--count", "HEAD"], { cwd: source, windowsHide: true, encoding: "utf8" }).trim(), "2");
        await mkdir(join(source, ".orchestra"));
        await writeFile(join(source, ".orchestra", "owned-attempt.txt"), "owned new subtree");
        assert.deepEqual(await fileSnapshot(source, new Set([".orchestra"])), before);
        const projectId = "linked-harness", dataRoot = join(root, "data"), stateRoot = join(dataRoot, "project-git", fixtureDigest(projectId));
        const workspace = join(source, ".orchestra", "workspaces", "owner", "repository");
        git(source, ["worktree", "add", "--quiet", "-b", "feature/harness", workspace, "HEAD"]);
        const head = git(workspace, ["rev-parse", "HEAD"]).trim();
        const attempt = { projectId, workspace, baseCommit: head,
          gitDirectory: await realpath(git(workspace, ["rev-parse", "--absolute-git-dir"]).trim()),
          gitCommonDirectory: await realpath(join(source, ".git")) };
        await mkdir(join(stateRoot, "attempts"), { recursive: true });
        await writeFile(join(stateRoot, "binding.json"), JSON.stringify({ projectId, repositoryPath: join(stateRoot, "repository.git"),
          workspaceRoot: source, integrationRef: "refs/heads/original-main" }));
        const attemptPath = join(stateRoot, "attempts", "1".repeat(64) + ".json");
        await writeFile(attemptPath, JSON.stringify(attempt));
        assert.equal((await projectGitEvidence(dataRoot, projectId)).canonicalHead, head);
        await writeFile(attemptPath, JSON.stringify({ ...attempt, gitCommonDirectory: stateRoot }));
        await assert.rejects(projectGitEvidence(dataRoot, projectId), /share the bound repository/u);
        const original = { files: before, branch: "refs/heads/main", refs: "a refs/heads/main\nb refs/heads/topic", config: "c", staged: "s", unstaged: "u", history: "a" };
        const merged = { ...original, files: { ...before, "new.txt": "new bytes" }, refs: "m refs/heads/main\nb refs/heads/topic\nw refs/heads/work", history: "m\na" };
        assertSourcePreserved(original, merged, "git");
        assert.throws(() => assertSourcePreserved(original, { ...merged, staged: "lost" }, "git"));
        assert.throws(() => assertSourcePreserved(original, { ...merged, history: "m" }, "git"));
        await writeFile(join(source, "untracked-sentinel.txt"), "changed bytes");
        assert.notDeepEqual(await fileSnapshot(source, new Set([".orchestra"])), before);
      }
    }
  } finally {
    assert.ok(within(root, parent) && root !== parent && root.includes(".p10-git-harness-contract-"));
    await rm(root, { recursive: true });
  }
});

/** Builds the Git proof and evidence fixture for publication checks. */ function proofFixture() {
  const projectId = "fixture-project";
  const base = "a".repeat(40);
  const candidates = ["builder-total", "builder-label", "integrator"].map((agentId, index) => ({ candidateId: `candidate-${index}`,
    projectId, workItemId: `task-${index}`, agentId, attemptId: `attempt-${index}`, fence: index + 1,
    repositoryId: "repository-fixture", repositoryGeneration: 1, baseCommit: base,
    commitSha: String(index + 1).repeat(40), treeSha: String(index + 4).repeat(40), branch: `orchestra/attempt/task-${index}`,
    changedPaths: [index === 0 ? "src/total.mjs" : "src/label.mjs"], git: { repositoryId: "repository-fixture", repositoryGeneration: 1,
      baseCommit: base, operation: "work" } }));
  candidates[2].branch = "orchestra/fixture";
  candidates[2].git = { ...candidates[2].git, sourceCandidates: candidates.slice(0, 2).map(({ candidateId, commitSha }) => ({ candidateId, commitSha })),
    targetRef: "refs/heads/orchestra/fixture", expectedTargetCommit: base };
  const items = candidates.map((candidate) => ({ id: candidate.workItemId, level: "task", state: "CLOSED", assignedTo: { id: candidate.agentId },
    executionContract: { artifactPolicy: "workspaceChanges" }, submissions: [{}], dependencyWorkItemIds: candidate.agentId === "integrator" ? ["task-0", "task-1"] : [] }));
  const events = candidates.flatMap((candidate) => [{ aggregate_id: candidate.workItemId, actor: { kind: "agent", id: "lead" },
    payload: { state: { executionContract: { git: candidate.git } } } },
  { schema: "orchestra.projectGit.candidateSealed.v1", payload: { candidate } }]);
  const receipt = { status: "applied", projectId, candidateId: "candidate-2", targetRef: "refs/heads/orchestra/fixture",
    previousCommit: base, commitSha: candidates[2].commitSha };
  events.push({ schema: "orchestra.projectGit.publication.v1", payload: { phase: "completed", receipt } });
  return { projectId, workspace: { initialCommit: base, headCommit: receipt.commitSha, integrationRef: receipt.targetRef },
    hierarchy: { items }, events, custody: { candidates, canonicalHead: receipt.commitSha, canonicalTree: candidates[2].treeSha,
      attempts: candidates.map((candidate, index) => ({ ...candidate, workspace: `C:/fixture/attempt-${index}`, actualBranch: candidate.branch,
        actualHead: candidate.commitSha, actualTree: candidate.treeSha, status: "" })) } };
}

test("P10GIT: green scoring requires exact published commits, ownership, isolation and dependencies", () => {
  assert.equal(assertPublicationEvidence(proofFixture()).target.status, "observed");
  const closedOnly = proofFixture(); closedOnly.events = closedOnly.events.filter(({ schema }) => schema !== "orchestra.projectGit.publication.v1");
  assert.equal(assertPublicationEvidence(closedOnly).target.status, "observed", "Native merge needs no legacy publication receipt");
  const unmerged = proofFixture(); unmerged.custody.canonicalHead = unmerged.workspace.initialCommit;
  assert.throws(() => assertPublicationEvidence(unmerged), /Observed native target/u);
  const separateCheckout = proofFixture(); separateCheckout.custody.attempts[2].actualBranch = "orchestra/work-integrator";
  separateCheckout.custody.attempts[2].actualHead = separateCheckout.workspace.initialCommit;
  assert.equal(assertPublicationEvidence(separateCheckout).target.status, "observed");
  const sameWorkspace = proofFixture(); sameWorkspace.custody.attempts[1].workspace = sameWorkspace.custody.attempts[0].workspace;
  assert.throws(() => assertPublicationEvidence(sameWorkspace), /Separate agent directories/u);
  const wrongAuthor = proofFixture(); wrongAuthor.events[0].actor.id = "integrator";
  assert.throws(() => assertPublicationEvidence(wrongAuthor), /Lead-authored/u);
  const noDependencies = proofFixture(); noDependencies.hierarchy.items[2].dependencyWorkItemIds = [];
  assert.throws(() => assertPublicationEvidence(noDependencies), /dependency/u);
  const mismatchedReceipt = proofFixture(); mismatchedReceipt.workspace.headCommit = "b".repeat(40);
  assert.throws(() => assertPublicationEvidence(mismatchedReceipt));
});
