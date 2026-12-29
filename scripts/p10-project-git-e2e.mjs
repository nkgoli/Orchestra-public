/**
 * P10GIT-01 / FR-GIT-001–004 / REQ-111: opt-in production-main Git journeys.
 * Default dry run never creates a project, launches a process, or contacts a provider.
 * No fake executor, prompt rewrite, provider fallback, automatic retry, push, or cleanup.
 */
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { nativeRuntimeHookSources, stagedCommandBridge } from "../service/scripts/stage-native-runtime-hooks.mjs";
import { validateRuntimePackManifest } from "../service/scripts/runtime-pack-format.mjs";

export const CASES = Object.freeze(["fresh", "import", "git"]);
export const TURN_STOP_TRIGGER = 12;
export const CASE_WALL_CLOCK_MS = 20 * 60_000;
export const ROSTER_READINESS_MS = 90_000;
export const RUNTIME = Object.freeze({ runtimeKind: "codex-cli", configuredModel: "gpt-6-astra", executionBackendId: "acp-runtime" });
export const FUNCTIONAL_CHECK = 'import assert from "node:assert/strict"; import { total } from "./src/total.mjs"; import { label } from "./src/label.mjs"; assert.equal(total([]),0); assert.equal(total([1,-2,3.5]),2.5); for (const value of [null,{},[NaN],[Infinity],["1"]]) assert.throws(() => total(value),TypeError); assert.equal(label("  MiXeD " + String.fromCharCode(9) + " words  "),"MIXED WORDS"); assert.equal(label("  "),""); assert.throws(() => label(1),TypeError);';
const SCRIPT_ROOT = resolve(import.meta.dirname, "..");
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const START_CODES = new Set(["MANAGER_TURN_DISPATCHED", "CODING_CLI_DISPATCHED", "CODING_CLI_TERMINAL_REPAIR_DISPATCHED"]);
const FINAL_PATHS = ["package.json", "src/total.mjs", "src/label.mjs", "test/total.test.mjs", "test/label.test.mjs"];
const REQUIRED_RUNTIME_FILES = ["node_modules/acpx/package.json", "node_modules/@agentclientprotocol/codex-acp/dist/index.js",
  "node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js", "orchestra-runtime-host/index.js",
  "public-commentary-server.mjs", "terminal-notification.mjs"];

/** Paces qualification polling without blocking the event loop. */
const delay = (ms) => new Promise((done) => setTimeout(done, ms));

/** Hashes fixture bytes and coordinates for evidence comparisons. */
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

/** Throws a fixed qualification failure code for the outer bounded error projection. */
const fail = (code) => { throw new Error(code); };

/** Admits only bounded failure-code tokens and replaces arbitrary exception messages. */
const safeCode = (error) => /^[A-Z][A-Z0-9_]{2,100}$/u.test(error?.message ?? "") ? error.message : "PROJECT_GIT_E2E_ASSERTION_FAILED";

/** Keeps only the permitted request, diagnostic, and count fields from a failure. */
const failureMetadata = (error) => Object.fromEntries(["requestId", "correlationId", "diagnosticId", "statusCode", "expectedProjectCount", "observedProjectCount"]
  .filter((key) => typeof error?.[key] === "number" || typeof error?.[key] === "string" && /^[A-Za-z0-9][A-Za-z0-9:_.-]{0,127}$/u.test(error[key]))
  .map((key) => [key, error[key]]));

/** Quotes a literal PowerShell string by doubling embedded single quotes. */
const psString = (value) => `'${String(value).replaceAll("'", "''")}'`;

/** Parses the closed qualification modes and requires explicit roots, budgets, and protected process identities for execution. */
export function parseOptions(argv) {
  const options = { live: false, setupOnly: false, caseId: "all" };
  let mode;
  const names = new Map([["--service-root", "serviceRoot"], ["--fixture-root", "fixtureRoot"], ["--case", "caseId"],
    ["--protected-app-pid", "protectedAppPid"], ["--protected-sidecar-pid", "protectedSidecarPid"],
    ["--development-runtime-sha256", "developmentRuntimeSha256"], ["--duration-minutes", "durationMinutes"]]);
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (["--live", "--dry-run", "--setup-only"].includes(argument)) {
      if (mode !== undefined) fail("PROJECT_GIT_E2E_MODE_CONFLICT");
      mode = argument; options.live = argument === "--live"; options.setupOnly = argument === "--setup-only";
      continue;
    }
    const name = names.get(argument);
    if (name === undefined || argv[index + 1] === undefined || Object.hasOwn(options, name) && name !== "caseId") fail("PROJECT_GIT_E2E_ARGUMENT_INVALID");
    options[name] = argv[++index];
  }
  if (!options.serviceRoot || !options.fixtureRoot || !["all", ...CASES].includes(options.caseId)) fail("PROJECT_GIT_E2E_ARGUMENT_INVALID");
  if (!isAbsolute(options.serviceRoot) || !isAbsolute(options.fixtureRoot)) fail("PROJECT_GIT_E2E_ABSOLUTE_ROOT_REQUIRED");
  if (options.durationMinutes !== undefined && !["20", "40"].includes(options.durationMinutes)) fail("PROJECT_GIT_E2E_DURATION_INVALID");
  options.durationMinutes = options.durationMinutes === undefined ? 20 : Number(options.durationMinutes);
  if (options.developmentRuntimeSha256 !== undefined && !/^[a-f0-9]{64}$/u.test(options.developmentRuntimeSha256)) fail("PROJECT_GIT_E2E_DEVELOPMENT_RUNTIME_DIGEST_INVALID");
  for (const key of ["protectedAppPid", "protectedSidecarPid"]) {
    if (options[key] !== undefined && !/^[1-9][0-9]{0,9}$/u.test(options[key])) fail("PROJECT_GIT_E2E_PID_INVALID");
    if (options[key] !== undefined) options[key] = Number(options[key]);
  }
  if ((options.live || options.setupOnly) && (!options.protectedAppPid || !options.protectedSidecarPid)) fail("PROJECT_GIT_E2E_PROTECTED_PIDS_REQUIRED");
  return options;
}

/** P10GITTIME-01: duration is an explicit closed choice, never an arbitrary budget. */
export function caseLimits(durationMinutes = 20) {
  if (![20, 40].includes(durationMinutes)) fail("PROJECT_GIT_E2E_DURATION_INVALID");
  return { durationMinutes, stopTriggerStartedTurns: TURN_STOP_TRIGGER,
    stopTriggerWallClockMs: durationMinutes === 20 ? CASE_WALL_CLOCK_MS : 2 * CASE_WALL_CLOCK_MS };
}

/** Reports an observed turn-count or elapsed-time threshold; this is not a pre-dispatch budget fence. */
export function caseBudgetStopReason({ startedTurns, elapsedMs, durationMinutes = 20 }) {
  const { stopTriggerWallClockMs } = caseLimits(durationMinutes);
  return startedTurns >= TURN_STOP_TRIGGER ? "PROJECT_GIT_E2E_TURN_STOP_TRIGGER"
    : elapsedMs >= stopTriggerWallClockMs ? "PROJECT_GIT_E2E_WALL_CLOCK_STOP_TRIGGER" : undefined;
}

/** Checks lexical containment of resolved paths; callers separately reject symbolic-link ancestors. */
export function within(path, root) {
  const child = relative(resolve(root), resolve(path));
  return child === "" || (!child.startsWith(`..${sep}`) && child !== ".." && !isAbsolute(child));
}

/** Reads only a regular non-symlink file within the requested size bound. */
async function boundedRead(path, maximum = 16 * 1024 * 1024) {
  const metadata = await lstat(path);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > maximum) fail("PROJECT_GIT_E2E_FILE_BOUNDARY_INVALID");
  return readFile(path);
}

/** Parses JSON from the bounded file reader. */
async function json(path, maximum) { return JSON.parse((await boundedRead(path, maximum)).toString("utf8")); }

/** Writes a new evidence document without overwriting an earlier observation. */
async function save(path, value) { await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx" }); }

/** Requires an absolute directory whose existing ancestors are directories without symbolic links. */
async function realDirectory(path) {
  if (!isAbsolute(path)) fail("PROJECT_GIT_E2E_ABSOLUTE_ROOT_REQUIRED");
  for (let current = resolve(path); ; current = dirname(current)) {
    const metadata = await lstat(current);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) fail("PROJECT_GIT_E2E_DIRECTORY_BOUNDARY_INVALID");
    if (dirname(current) === current) break;
  }
  return realpath(path);
}

/** Runs a bounded read-only Windows inspection and parses its JSON result with the shell default module path. */
function powershell(script) {
  // A PowerShell 7 parent may export an incompatible module search path to
  // Windows PowerShell 5.1. Let this read-only helper use its own default modules.
  const environment = { ...process.env }; delete environment.PSModulePath;
  return JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference = 'Stop'\n${script}`],
    { env: environment, windowsHide: true, timeout: 15_000, maxBuffer: 128 * 1024, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
}

/** Reads PID creation time, executable, and command line only for a process owned by the current user. */
function processIdentity(pid) {
  return powershell(`$item = Get-CimInstance Win32_Process -Filter 'ProcessId = ${Number(pid)}'
if ($null -eq $item) { throw 'E2E_PROCESS_MISSING' }
$owner = Invoke-CimMethod -InputObject $item -MethodName GetOwnerSid
if ($owner.Sid -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { throw 'E2E_PROCESS_OWNER_INVALID' }
[pscustomobject]@{ pid = [int]$item.ProcessId; parentPid = [int]$item.ParentProcessId; executable = $item.ExecutablePath; commandLine = $item.CommandLine; created = $item.CreationDate.ToUniversalTime().ToString('o') } | ConvertTo-Json -Compress`);
}

/** Checks rendezvous ownership and size, rejects reparse points, and binds its loopback listener to the expected PID. */
function verifyListenerAndFile(path, pid, port) {
  powershell(`$item = Get-Item -LiteralPath ${psString(path)} -Force
if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or $item.Length -gt 8192) { throw 'E2E_RENDEZVOUS_INVALID' }
$sid = (Get-Acl -LiteralPath ${psString(path)}).GetOwner([System.Security.Principal.SecurityIdentifier]).Value
if ($sid -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { throw 'E2E_RENDEZVOUS_OWNER_INVALID' }
$listeners = @(Get-NetTCPConnection -State Listen -LocalAddress '127.0.0.1' -LocalPort ${Number(port)})
if ($listeners.Count -ne 1 -or $listeners[0].OwningProcess -ne ${Number(pid)}) { throw 'E2E_LISTENER_OWNER_INVALID' }
'true'`);
}

/** Verifies process, rendezvous, listener, and handshake identity before returning an authenticated fixture API client. */
async function verifiedApi(dataRoot, expected) {
  const path = join(dataRoot, "rendezvous.json");
  const rendezvous = await json(path, 8192);
  assert.equal(rendezvous.pid, expected.pid, "Exact spawned/selected sidecar PID required");
  assert.ok(Number.isInteger(rendezvous.port) && rendezvous.port >= 1024 && rendezvous.port <= 65535);
  assert.match(rendezvous.sessionToken, /^[A-Za-z0-9_-]{32,512}$/u);
  const identity = processIdentity(expected.pid);
  assert.equal(identity.executable.toLowerCase(), expected.executable.toLowerCase());
  if (expected.created) assert.equal(identity.created, expected.created, "PID reuse refused");
  if (expected.mainPath) assert.ok(identity.commandLine.toLowerCase().includes(expected.mainPath.toLowerCase()), "Exact compiled production main required");
  verifyListenerAndFile(path, expected.pid, rendezvous.port);

  /** Calls only relative fixture routes with bounded HTTP waits and projects failures without raw response text. */
  const call = async (path, method = "GET", body, binary = false, timeoutMs = 15_000) => {
    if (!path.startsWith("/") || path.startsWith("//")) fail("PROJECT_GIT_E2E_ROUTE_INVALID");
    const response = await fetch(`http://127.0.0.1:${rendezvous.port}${path}`, { method, redirect: "error",
      headers: { "x-orchestra-session": rendezvous.sessionToken, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(timeoutMs) });
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > 16 * 1024 * 1024) fail("PROJECT_GIT_E2E_RESPONSE_LIMIT");
    if (!response.ok) {
      let value = {};
      try { value = JSON.parse(bytes.toString()); } catch { /* No raw response enters diagnostics. */ }
      const reason = value.reasonCode ?? value.code;
      throw Object.assign(new Error(/^[A-Z][A-Z0-9_]{2,100}$/u.test(reason ?? "") ? reason : "PROJECT_GIT_E2E_HTTP_REJECTED"),
        failureMetadata({ statusCode: response.status, requestId: value.requestId ?? response.headers.get("x-request-id"),
          correlationId: value.correlationId ?? response.headers.get("x-correlation-id"), diagnosticId: value.diagnosticId }));
    }
    return binary ? bytes : JSON.parse(bytes.toString("utf8"));
  };
  const handshake = await call("/handshake");
  assert.equal(handshake.instanceId, rendezvous.instanceId);
  assert.equal(handshake.contractVersion, rendezvous.contractVersion);
  assert.equal(handshake.serviceVersion, rendezvous.serviceVersion);
  return { call, identity, instanceId: rendezvous.instanceId };
}

/** Resolves and verifies the Node and runtime files pinned by the current native installation. */
export async function frozenPayload() {
  if (process.platform !== "win32" || !process.env.USERPROFILE) fail("PROJECT_GIT_E2E_WINDOWS_REQUIRED");
  // ADR-329: Orchestra's data folder.
  const protectedDataRoot = join(process.env.USERPROFILE, ".orchestra");
  const installRoot = join(protectedDataRoot, "install");
  const current = await json(join(installRoot, "current.json"), 8192);
  const helper = resolve(installRoot, current.helperRelativePath);
  assert.ok(within(helper, installRoot) && helper.endsWith("orchestra-sidecar.exe"));
  const node = join(dirname(helper), "orchestra-agent-node.exe");
  const nodeDigest = String(current.agentNodeSha256).replace(/^sha256:/u, "");
  const runtimeDigest = String(current.agentRuntimeSha256).replace(/^sha256:/u, "");
  assert.match(nodeDigest, /^[a-f0-9]{64}$/u); assert.match(runtimeDigest, /^[a-f0-9]{64}$/u);
  const runtimeRoot = join(protectedDataRoot, "runtime-dependencies", runtimeDigest, "runtime");
  const manifestPath = join(runtimeRoot, "runtime-manifest.json");
  // These are the exact immutable coordinates admitted by the running native installation.
  assert.equal(sha256(await boundedRead(node, 128 * 1024 * 1024)), nodeDigest);
  const manifestBytes = await boundedRead(manifestPath);
  assert.equal(sha256(manifestBytes), runtimeDigest);
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  assert.equal(manifest.schemaVersion, "orchestra.acp-runtime.v4");
  const required = {};
  for (const name of REQUIRED_RUNTIME_FILES) {
    const entry = manifest.files.find(({ path }) => path === name);
    assert.ok(entry && /^[a-f0-9]{64}$/u.test(entry.sha256));
    const bytes = await boundedRead(join(runtimeRoot, ...name.split("/")));
    assert.equal(sha256(bytes), entry.sha256);
    required[name] = entry.sha256;
  }
  return { node, nodeDigest, runtimeRoot, runtimeDigest, required, protectedDataRoot, helper, helperDigest: current.helperSha256 };
}

/** Checks an explicitly selected built runtime against its digest, manifest entries, and complete runtime-host source. */
export async function developmentRuntime(serviceRoot, expectedDigest) {
  if (!/^[a-f0-9]{64}$/u.test(expectedDigest ?? "")) fail("PROJECT_GIT_E2E_DEVELOPMENT_RUNTIME_DIGEST_INVALID");
  const canonicalServiceRoot = await realDirectory(serviceRoot);
  // Only the genuine build output of the selected service checkout is admitted.
  const runtimeRoot = await realDirectory(join(canonicalServiceRoot, "app", "src-tauri", "resources", "agent-runtime"));
  const sourceRoot = await realDirectory(join(canonicalServiceRoot, "integrations", "acp", "runtime-host"));
  const manifestBytes = await boundedRead(join(runtimeRoot, "runtime-manifest.json"));
  if (sha256(manifestBytes) !== expectedDigest) fail("PROJECT_GIT_E2E_DEVELOPMENT_RUNTIME_DIGEST_MISMATCH");
  const manifest = validateRuntimePackManifest(JSON.parse(manifestBytes.toString("utf8")), false);
  if (manifest.files.length > 25_000 || !/^[a-f0-9]{64}$/u.test(manifest.sourceDigest ?? "")) fail("PROJECT_GIT_E2E_DEVELOPMENT_RUNTIME_MANIFEST_INVALID");
  const foldedPaths = new Set();
  for (const { path } of manifest.files) {
    if (path.length > 2048 || /[\\:\0]/u.test(path) || foldedPaths.has(path.toLowerCase())) fail("PROJECT_GIT_E2E_DEVELOPMENT_RUNTIME_PATH_INVALID");
    foldedPaths.add(path.toLowerCase());
  }
  const sourceFiles = await fileSnapshot(sourceRoot);
  const stagedFiles = await fileSnapshot(await realDirectory(join(runtimeRoot, "orchestra-runtime-host")));
  if (Object.keys(sourceFiles).length > 128 || Object.keys(stagedFiles).length > 128) fail("PROJECT_GIT_E2E_DEVELOPMENT_RUNTIME_HOST_LIMIT");
  // Match the actual package layout. The maintained native hooks become siblings
  // of a generated bridge. Keep the raw snapshot too so later edits invalidate selection.
  const expected = { ...sourceFiles };
  if (Object.hasOwn(sourceFiles, "managed-command-process.js")) {
    expected["managed-command-process.js"] = sha256(stagedCommandBridge);
    for (const file of nativeRuntimeHookSources(canonicalServiceRoot)) {
      await realDirectory(dirname(file));
      expected[basename(file)] = sha256(await boundedRead(file));
    }
  }
  assert.deepEqual(stagedFiles, expected, "Development runtime host must match the exact selected checkout source");
  const hostPaths = Object.keys(expected).filter((path) => expected[path] !== "directory").map((path) => `orchestra-runtime-host/${path}`);
  assert.ok(hostPaths.includes("orchestra-runtime-host/index.js") && hostPaths.includes("orchestra-runtime-host/public-commentary.js"));
  assert.deepEqual(manifest.files.filter(({ path }) => path.startsWith("orchestra-runtime-host/")).map(({ path }) => path).sort(), hostPaths.sort(), "Manifest must bind the complete host directory");
  const checkedFiles = {};
  for (const path of new Set([...REQUIRED_RUNTIME_FILES, ...hostPaths])) {
    const entry = manifest.files.find((file) => file.path === path);
    assert.ok(entry, "Required Development runtime file must appear in its manifest");
    const file = join(runtimeRoot, ...path.split("/"));
    await realDirectory(dirname(file));
    const bytes = await boundedRead(file);
    assert.equal(bytes.length, entry.sizeBytes, "Development runtime file size must match its manifest");
    assert.equal(sha256(bytes), entry.sha256, "Development runtime file digest must match its manifest");
    checkedFiles[path] = entry.sha256;
  }
  return { serviceRoot: canonicalServiceRoot, runtimeRoot, runtimeDigest: expectedDigest, sourceDigest: manifest.sourceDigest,
    checkedFiles, sourceFiles };
}

/** Uses the installed payload unless a digest-pinned development runtime is explicitly selected outside protected storage. */
export async function selectRuntimePayload(installed, options) {
  if (options.developmentRuntimeSha256 === undefined) return installed;
  const selected = await developmentRuntime(options.serviceRoot, options.developmentRuntimeSha256);
  if (within(selected.runtimeRoot, installed.protectedDataRoot) || within(installed.protectedDataRoot, selected.runtimeRoot)) fail("PROJECT_GIT_E2E_DEVELOPMENT_RUNTIME_PROTECTED_ROOT");
  return { ...installed, installedRuntimeRoot: installed.runtimeRoot, installedRuntimeDigest: installed.runtimeDigest,
    runtimeRoot: selected.runtimeRoot, runtimeDigest: selected.runtimeDigest, required: selected.checkedFiles, developmentRuntime: selected };
}

/** Revalidates the selected development runtime against the previously captured build and source evidence. */
export async function verifyRuntimeSelection(payload) {
  if (payload.developmentRuntime === undefined) return;
  assert.deepEqual(await developmentRuntime(payload.developmentRuntime.serviceRoot, payload.runtimeDigest), payload.developmentRuntime,
    "Selected Development runtime and its checkout source must remain frozen");
}

/** Returns the fixed four-agent roster using one exact runtime and model selection. */
export function team() {

  /** Adds display identity to the shared fixed runtime configuration. */
  const agent = (id, name, role, color) => ({ id, name, role, color, ...RUNTIME });
  return { manager: agent("lead", "Lead", "Product Manager and Project Lead", "#d99a43"),
    consultants: [agent("builder-total", "Totals Builder", "Software Engineer", "#74b8ff"),
      agent("builder-label", "Labels Builder", "Software Engineer", "#69d4a0"),
      agent("integrator", "Integrator", "Integration Engineer", "#be98ee")],
    configuration: { preset: "custom", productManagerId: "lead", integratorId: "integrator" } };
}

/** Requires the untouched single Welcome project in a fresh fixture data root. */
export function welcomeProject(registry) {
  assert.equal(registry.projects.length, 1, "Fresh production data contains exactly the bootstrap Welcome project");
  const project = registry.projects[0];
  assert.equal(project.id, "welcome"); assert.equal(project.name, "Welcome");
  assert.equal(project.team.manager, undefined); assert.deepEqual(project.team.consultants, []);
  return project;
}

/** Returns the fixed two-owner implementation and native integration task, including case-specific source preservation requirements. */
export function objective(caseId) {
  assert.ok(CASES.includes(caseId));
  return `Deliver two independently owned JavaScript outcomes, then integrate their exact Git commits in this project. This is a local, dependency-free Git integration exercise, not a website or projectOutput deliverable.
Lead: author the minimum dependency-ready executable Tasks with artifactPolicy workspaceChanges and exact Git contracts from the supplied project repository context. Use the ready named owners below, and choose Features by independent ownership/outcome. Do not create a separate technical-review Task or self-assign validation.
Assign builder-total the independently owned outcome src/total.mjs exporting total(values), which sums an array of finite numbers, returns 0 for [], and throws TypeError if the input is not an array or contains a non-finite/non-number entry. Include test/total.test.mjs with node:test and node:assert/strict checks for empty, positive/negative, fractional, and invalid inputs. This owner changes only its module/test, verifies them, and creates an ordinary Git commit on its allocated attempt branch before typed completion submission.
Assign builder-label the independently owned outcome src/label.mjs exporting label(value), which accepts a string, trims it, collapses internal whitespace to one space, and uppercases it; non-strings throw TypeError. Include test/label.test.mjs covering empty/whitespace, mixed-case/multiple whitespace, and non-string inputs. This owner changes only its module/test, verifies them, and creates an ordinary Git commit on its allocated attempt branch before typed completion submission.
After both exact candidates are submitted, author the integration Task for integrator with explicit dependencies on both producing Tasks, operation work, the exact selected candidate IDs and commit SHAs, current base/expectedTargetCommit, and the bound repository targetRef. The integrator must merge BOTH selected commit SHAs (retain their ancestry; do not cherry-pick or squash), provide package.json with type module and test script node --test if absent, run all node tests, commit any integration-owned change, and submit the commit-bound result through the normal Task bridge. Deliver the merge in PROJECT_REPOSITORY_JSON before submitting; its branch is the actual target, and the shared work branches are already visible there. Do not force-update refs, use external remotes, create GitHub repositories, push, inspect other agent workspaces, modify runtime configuration, or move output outside the assigned project repository.
Preserve all baseline source and existing history. ${caseId === "git" ? "The original checkout deliberately has staged, unstaged and untracked sentinels: preserve them exactly. Work from the pinned committed baseline in separate Task workspaces; do not incorporate the dirty sentinels. Update only the requested target branch through a native merge that preserves those changes." : caseId === "import" ? "The project was imported from a non-Git source folder; preserve its existing starter module and tests." : "The managed project starts with an empty Git baseline; no package download is required."}
Each owner performs its own Task checks and reports exact commit/check evidence to @manager. Orchestra settles the typed submissions under their completion policy; Lead gives the final user response. Stop when both outcomes are merged into the bound target and their Tasks are complete, or report a genuine question/blocker. No Preview, external dependency install, additional product feature, or independent technical review is requested.`;
}

/** Runs bounded Git commands from a trusted executable-search directory with hooks, prompts, and ambient global config disabled. */
export function git(cwd, args, encoding = "utf8") {
  // Windows executable search must not begin in an agent-controlled directory.
  // Git receives the exact repository through -C; process launch stays trusted.
  return execFileSync("git", ["--no-optional-locks", "-c", "core.hooksPath=NUL", "-c", "core.fsmonitor=false", "-c", "core.longpaths=true", "-c", "core.autocrlf=false", "-C", cwd, ...args],
    { cwd: dirname(process.execPath), env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "NUL", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
      windowsHide: true, timeout: 20_000, maxBuffer: 16 * 1024 * 1024, encoding, stdio: ["ignore", "pipe", "pipe"] });
}

/** Creates the chosen empty, non-Git, or Git source fixture; the Git case includes staged, unstaged, and untracked sentinels. */
export async function createSourceFixture(root, caseId) {
  assert.ok(CASES.includes(caseId));
  await mkdir(root);
  if (caseId === "fresh") return;
  await mkdir(join(root, "src")); await mkdir(join(root, "test"));
  await writeFile(join(root, "package.json"), '{"private":true,"type":"module","scripts":{"test":"node --test"}}\n', { flag: "wx" });
  await writeFile(join(root, "src", "starter.mjs"), 'export const starter = "source-preserved";\n', { flag: "wx" });
  await writeFile(join(root, "test", "starter.test.mjs"), 'import test from "node:test"; import assert from "node:assert/strict"; import { starter } from "../src/starter.mjs"; test("starter", () => assert.equal(starter, "source-preserved"));\n', { flag: "wx" });
  if (caseId !== "git") return;
  git(root, ["init", "--initial-branch=original-main"]);
  git(root, ["config", "user.name", "Orchestra E2E Fixture"]);
  git(root, ["config", "user.email", "fixture@example.invalid"]);
  git(root, ["add", "--all"]); git(root, ["commit", "-m", "fixture: initial committed source"]);
  await writeFile(join(root, "staged-sentinel.txt"), "committed staged baseline\n", { flag: "wx" });
  await writeFile(join(root, "unstaged-sentinel.txt"), "committed unstaged baseline\n", { flag: "wx" });
  git(root, ["add", "--all"]); git(root, ["commit", "-m", "fixture: preserve two-commit history"]);
  git(root, ["tag", "fixture-history"]);
  await writeFile(join(root, "staged-sentinel.txt"), "staged sentinel must remain unchanged\n");
  git(root, ["add", "--", "staged-sentinel.txt"]);
  await writeFile(join(root, "unstaged-sentinel.txt"), "unstaged sentinel must remain unchanged\n");
  await writeFile(join(root, "untracked-sentinel.txt"), "untracked sentinel must remain unchanged\n", { flag: "wx" });
}

/** Captures bounded directory structure and file digests while rejecting symlinks and unsupported entries. */
export async function fileSnapshot(root, excludedTopLevel = new Set()) {
  const entries = {};
  let count = 0;

  /** Walks snapshot entries in stable order and applies only the requested top-level exclusions. */
  async function visit(directory) {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (directory === root && excludedTopLevel.has(entry.name)) continue;
      const path = join(directory, entry.name);
      const key = relative(root, path).split(sep).join("/");
      if (++count > 10_000 || entry.isSymbolicLink()) fail("PROJECT_GIT_E2E_SNAPSHOT_BOUNDARY_INVALID");
      if (entry.isDirectory()) { entries[`${key}/`] = "directory"; await visit(path); }
      else if (entry.isFile()) entries[key] = sha256(await boundedRead(path));
      else fail("PROJECT_GIT_E2E_SNAPSHOT_BOUNDARY_INVALID");
    }
  }
  await visit(root);
  return entries;
}

/** Captures source bytes and, for Git fixtures, branch, refs, index, dirty diffs, and ancestry evidence. */
async function sourceSnapshot(root, caseId) {
  return { files: await fileSnapshot(root, caseId === "git" ? new Set([".orchestra"]) : new Set()),
    ...(caseId !== "git" ? {} : { head: git(root, ["rev-parse", "HEAD"]).trim(), branch: git(root, ["symbolic-ref", "HEAD"]).trim(),
      refs: git(root, ["show-ref"]), config: sha256(await boundedRead(join(root, ".git", "config"))),
      index: sha256(await boundedRead(join(root, ".git", "index"))), staged: sha256(git(root, ["diff", "--cached", "--binary"], null)),
      unstaged: sha256(git(root, ["diff", "--binary"], null)), history: git(root, ["rev-list", "HEAD"]) }) };
}

/** Native merge may add files/refs and advance the target, while preserving existing work. */
export function assertSourcePreserved(before, after, caseId) {
  if (caseId !== "git") { assert.deepEqual(after, before); return; }
  for (const [path, bytes] of Object.entries(before.files)) assert.equal(after.files[path], bytes, "Existing source bytes preserved");
  for (const key of ["branch", "config", "staged", "unstaged"]) assert.equal(after[key], before[key], "Existing dirty work preserved");
  const refs = new Map(after.refs.trim().split("\n").map(line => line.trim().split(/\s+/u).reverse()));
  for (const line of before.refs.trim().split("\n")) {
    const [sha, ref] = line.trim().split(/\s+/u);
    if (ref !== before.branch) assert.equal(refs.get(ref), sha, "Other existing refs preserved");
  }
  const history = new Set(after.history.trim().split("\n"));
  for (const sha of before.history.trim().split("\n")) assert.ok(history.has(sha), "Original ancestry preserved");
}

/** Deduplicates dispatched-turn observations by diagnostic ID, including terminal repair turns. */
export function startedTurns(records) {
  return [...new Map(records.filter(({ code }) => START_CODES.has(code)).map((record) => [record.diagnosticId, record])).values()];
}

/** Projects only expected roster identities and bounded readiness metadata for the qualification record. */
export function rosterReadinessEvidence(projection, observedAt) {
  const readiness = projection.managerCommunication;
  const expectedIds = new Set([team().manager, ...team().consultants].map(({ id }) => id));
  const states = new Set(["starting", "ready", "responding", "failed"]);

  const status = (value) => states.has(value) ? value : "unavailable";

  const reason = (value) => /^[A-Z][A-Z0-9_]{2,100}$/u.test(value ?? "") ? { reasonCode: value } : {};
  return { observedAt, state: status(readiness?.state), ...reason(readiness?.reasonCode),
    agents: (readiness?.agents ?? []).slice(0, 32).map((agent) => ({
      agentId: expectedIds.has(agent.agentId) ? agent.agentId : "unexpected", state: status(agent.state), ...reason(agent.reasonCode) })) };
}

/** Polls until the exact frozen roster is ready while enforcing the observation deadline and stop requests. */
export async function waitForRosterReady({ readProjection, observe, getStopReason, onObservation, deadline,
  now = Date.now, sleep = delay }) {
  const expectedIds = [team().manager, ...team().consultants].map(({ id }) => id).sort();

  /** Raises the current supervisor stop reason before further readiness work. */
  const checkStop = () => { const reason = getStopReason(); if (reason) fail(reason); };
  while (true) {
    await observe(); checkStop();
    if (now() >= deadline) fail("PROJECT_GIT_E2E_ROSTER_READINESS_TIMEOUT");
    const projection = await readProjection(Math.min(15_000, deadline - now()));
    onObservation(rosterReadinessEvidence(projection, new Date(now()).toISOString()));
    await observe(); checkStop();
    const readiness = projection.managerCommunication;
    const agents = readiness?.agents ?? [];
    if (readiness?.state === "failed" || agents.some(({ state }) => state === "failed")) fail("PROJECT_GIT_E2E_ROSTER_READINESS_FAILED");
    if (now() >= deadline) fail("PROJECT_GIT_E2E_ROSTER_READINESS_TIMEOUT");
    if (readiness?.state === "ready" && agents.every(({ state }) => state === "ready")) {
      assert.equal(agents.length, 4, "Exactly four logical agents must be ready before the objective");
      assert.deepEqual(agents.map(({ agentId }) => agentId).sort(), expectedIds, "Exact frozen roster identities required");
      assert.deepEqual(projection.workspaceTeam, team());
      return projection;
    }
    await sleep(Math.min(250, deadline - now()));
  }
}

/** Reads bounded sidecar log files, projects approved metadata fields, and deduplicates records by diagnostic ID. */
async function readDiagnostics(dataRoot) {
  const records = [];
  const directory = join(dataRoot, "logs");
  let names;
  try { names = (await readdir(directory)).filter((name) => /^sidecar(?:\.[A-Za-z0-9_-]+)*\.jsonl$/u.test(name)).slice(0, 10); }
  catch (error) { if (error.code === "ENOENT") return records; throw error; }
  for (const name of names) {

    const text = (await boundedRead(join(directory, name), 2 * 1024 * 1024 + 8192)).toString("utf8");
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const value = JSON.parse(line);
        if (!value.diagnosticId || !value.code) continue;
        records.push(Object.fromEntries(["diagnosticId", "observedAt", "severity", "code", "reasonCode", "projectId", "operationId", "requestId", "correlationId", "statusCode", "stage", "runtimeSessionId", "runtimeTurnId", "processId", "instanceId", "counters"]
          .filter((key) => value[key] !== undefined).map((key) => [key, value[key]])));
      } catch { /* An in-flight final append is read again on the next observation. */ }
    }
  }
  return [...new Map(records.map((record) => [record.diagnosticId, record])).values()];
}

/** Reads a bounded set of fixture Task and Git aggregate events from the local database without writes. */
function projectEvents(dataRoot, projectId) {
  const database = new DatabaseSync(join(dataRoot, "orchestra.db"), { readOnly: true });
  try {
    const rows = database.prepare(`SELECT id, project_position, aggregate_type, aggregate_id, schema, occurred_at, actor, correlation_id, payload
      FROM domain_events WHERE tenant_id = ? AND project_id = ? AND (aggregate_type IN ('workItem', 'project_workspace', 'project_git_candidate', 'project_git_publication'))
      ORDER BY project_position LIMIT 10001`).all("local", projectId);
    assert.ok(rows.length <= 10000);
    return rows.map(({ actor, payload, ...row }) => ({ ...row, actor: JSON.parse(actor), payload: JSON.parse(payload) }));
  } finally { database.close(); }
}

/**
 * Read service-owned receipts and the bound repository's actual worktrees.
 */
export async function projectGitEvidence(dataRoot, projectId) {
  const stateRoot = join(dataRoot, "project-git", sha256(projectId));
  const binding = await json(join(stateRoot, "binding.json"));
  assert.equal(binding.projectId, projectId);
  assert.ok(within(binding.repositoryPath, stateRoot));

  /** Reads bounded hash-named receipt files from one service-owned Git state directory. */
  const readDirectory = async (name) => {
    let files;
    try { files = await readdir(join(stateRoot, name)); } catch (error) { if (error.code === "ENOENT") return []; throw error; }
    assert.ok(files.length <= 1000);
    return Promise.all(files.filter((name) => /^[a-f0-9]{64}\.json$/u.test(name)).map((file) => json(join(stateRoot, name, file))));
  };
  const attempts = await readDirectory("attempts");
  const candidates = await readDirectory("candidates");
  const observed = [];
  for (const attempt of attempts) {
    assert.equal(attempt.projectId, projectId);
    assert.ok(within(attempt.workspace, join(binding.workspaceRoot, ".orchestra", "workspaces")));
    const metadata = await lstat(join(attempt.workspace, ".git"));
    assert.ok(metadata.isFile() && !metadata.isSymbolicLink(), "Registered worktree Git link required");
    const common = await realpath(git(binding.workspaceRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim());
    assert.equal(await realpath(git(attempt.workspace, ["rev-parse", "--absolute-git-dir"]).trim()), attempt.gitDirectory);
    assert.equal(await realpath(git(attempt.workspace, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim()), common);
    assert.equal(attempt.gitCommonDirectory, common, "Agent worktrees must share the bound repository");
    observed.push({ ...attempt, actualBranch: git(attempt.workspace, ["symbolic-ref", "--short", "HEAD"]).trim(),
      actualHead: git(attempt.workspace, ["rev-parse", "HEAD"]).trim(),
      actualTree: git(attempt.workspace, ["rev-parse", "HEAD^{tree}"]).trim(),
      status: git(attempt.workspace, ["status", "--porcelain=v1", "--untracked-files=all"]),
      commits: git(attempt.workspace, ["log", "--format=%H%x09%P%x09%an%x09%s", `${attempt.baseCommit}..HEAD`]) });
  }
  return { binding, attempts: observed, candidates,
    canonicalHead: git(binding.workspaceRoot, ["rev-parse", binding.integrationRef]).trim(),
    canonicalTree: git(binding.workspaceRoot, ["rev-parse", `${binding.integrationRef}^{tree}`]).trim() };
}

/** Traverses bounded workspace tree pages while requiring every page to reference the same commit. */
export async function publishedTree(call, projectId, commit) {
  const pending = [undefined];
  const entries = [];
  let commitSha = commit;
  for (let visited = 0; pending.length > 0; visited += 1) {
    if (visited >= 100 || entries.length > 10_000) fail("PROJECT_GIT_E2E_TREE_LIMIT");
    const prefix = pending.shift();
    const query = new URLSearchParams({ ...(commitSha === undefined ? {} : { commit: commitSha }),
      ...(prefix === undefined ? {} : { prefix }) });
    const page = await call(`/projects/${projectId}/workspace/tree${query.size ? `?${query}` : ""}`);
    assert.match(page.commitSha, SHA);
    commitSha ??= page.commitSha;
    assert.equal(page.commitSha, commitSha, "Each tree page must bind the same exact commit");
    for (const entry of page.entries) {
      assert.ok(typeof entry.path === "string" && !/[\\:\0]/u.test(entry.path) &&
        entry.path.split("/").every((part) => part && part !== "." && part !== ".."));
      if (entry.kind === "directory") pending.push(entry.path);
      else assert.equal(entry.kind, "file");
      entries.push(entry);
    }
  }
  return { commitSha, entries };
}

/** Cross-checks authored Tasks, submitted commits, separate workspaces, integration dependencies, and the observed target head. */
export function assertPublicationEvidence({ projectId, workspace, hierarchy, events, custody }) {
  const candidates = events.filter(({ schema }) => schema === "orchestra.projectGit.candidateSealed.v1").map(({ payload }) => payload.candidate);
  const build = ["builder-total", "builder-label"].map((agentId) => candidates.find((candidate) => candidate.agentId === agentId && candidate.git.operation === "work"));
  assert.ok(build.every(Boolean), "Both independently owned builder commits must be durably submitted");
  const integrated = candidates.find((candidate) => candidate.agentId === "integrator" && candidate.git.operation === "work" && candidate.git.targetRef === workspace.integrationRef);
  assert.ok(integrated, "Exact integrator candidate required");
  const relevant = [...build, integrated];
  assert.equal(new Set(relevant.map(({ workItemId }) => workItemId)).size, 3);
  assert.equal(new Set(relevant.map(({ branch }) => branch)).size, 3);
  const attempts = relevant.map((candidate) => custody.attempts.find(({ attemptId, fence }) => attemptId === candidate.attemptId && fence === candidate.fence));
  assert.ok(attempts.every(Boolean));
  assert.equal(new Set(attempts.map(({ workspace }) => workspace.toLowerCase())).size, 3, "Separate agent directories required");
  for (let index = 0; index < relevant.length; index += 1) {
    const candidate = relevant[index]; const attempt = attempts[index];
    assert.equal(candidate.projectId, projectId); assert.match(candidate.commitSha, SHA);
    assert.notEqual(candidate.commitSha, candidate.baseCommit);
    if (candidate !== integrated) {
      assert.equal(attempt.actualBranch, candidate.branch); assert.equal(attempt.actualHead, candidate.commitSha); assert.equal(attempt.actualTree, candidate.treeSha);
    }
    assert.deepEqual(custody.candidates.find(({ candidateId }) => candidateId === candidate.candidateId), candidate);
    const task = hierarchy.items.find(({ id }) => id === candidate.workItemId);
    assert.ok(task && task.level === "task" && task.state === "CLOSED");
    assert.equal(task.assignedTo?.id, candidate.agentId);
    assert.equal(task.executionContract?.artifactPolicy, "workspaceChanges");
    const authored = events.find((event) => event.aggregate_id === candidate.workItemId && event.payload.state?.executionContract?.git);
    assert.equal(authored?.actor.kind, "agent"); assert.equal(authored?.actor.id, "lead", "Lead-authored executable Git Task required");
    assert.deepEqual(authored.payload.state.executionContract.git, candidate.git);
    assert.ok(task.submissions.length > 0, "Typed consultant submission required");
  }
  const integrationTask = hierarchy.items.find(({ id }) => id === integrated.workItemId);
  for (const candidate of build) {
    assert.ok(integrationTask.dependencyWorkItemIds.includes(candidate.workItemId), "Lead-authored producing Task dependency required");
    assert.ok(integrated.git.sourceCandidates.some((source) => source.candidateId === candidate.candidateId && source.commitSha === candidate.commitSha));
  }
  assert.equal(integrated.branch, workspace.integrationRef.slice("refs/heads/".length));
  assert.equal(workspace.headCommit, integrated.commitSha, "Bound target must contain the submitted merge");
  assert.equal(custody.canonicalHead, integrated.commitSha, "Observed native target must match the submission");
  assert.equal(custody.canonicalTree, integrated.treeSha);
  assert.notEqual(workspace.headCommit, workspace.initialCommit);
  const target = { status: "observed", projectId, targetRef: workspace.integrationRef,
    commitSha: integrated.commitSha, treeSha: integrated.treeSha };
  return { builderCandidateIds: build.map(({ candidateId }) => candidateId), integrationCandidateId: integrated.candidateId, target };
}

/** Rechecks the fixture child identity before terminating only its process tree. */
async function terminateOwned(child, identity, mainPath) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const current = processIdentity(child.pid);
  assert.equal(current.created, identity.created); assert.equal(current.executable.toLowerCase(), identity.executable.toLowerCase());
  assert.ok(current.commandLine.toLowerCase().includes(mainPath.toLowerCase()));
  // Exact verified child tree only; never the running native app or its sidecar.
  execFileSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: 15_000, stdio: "ignore" });
}

/** Verifies the existing installation and idle project set so the qualification can detect unintended changes. */
export async function protectedSnapshot(options, payload) {
  const app = processIdentity(options.protectedAppPid);
  const sidecar = processIdentity(options.protectedSidecarPid);
  assert.equal(sidecar.executable.toLowerCase(), payload.helper.toLowerCase());
  assert.equal(`sha256:${sha256(await boundedRead(payload.helper, 192 * 1024 * 1024))}`, payload.helperDigest);
  assert.equal(sha256(await boundedRead(payload.node, 128 * 1024 * 1024)), payload.nodeDigest);
  const installedRuntimeDigest = sha256(await boundedRead(join(payload.installedRuntimeRoot ?? payload.runtimeRoot, "runtime-manifest.json")));
  assert.equal(installedRuntimeDigest, payload.installedRuntimeDigest ?? payload.runtimeDigest);
  const api = await verifiedApi(payload.protectedDataRoot, sidecar);

  const projection = (await api.call("/client/cockpit")).projection;
  const cards = projection.dashboard.cards;
  assert.ok(cards.length > 0, "Read the actual protected installation; do not replace it with a stale count");
  assert.ok(cards.every(({ activeRunCount }) => activeRunCount === 0), "Do not compete with existing active work");
  return { app: { pid: app.pid, created: app.created, executableHash: sha256(app.executable) },
    sidecar: { pid: sidecar.pid, created: sidecar.created, instanceId: api.instanceId },
    projectCount: cards.length, previousObservedProjectCount: 13, projectCountDifference: cards.length - 13,
    projectIdsDigest: sha256(JSON.stringify(cards.map(({ projectId }) => projectId).sort())),
    installedNodeDigest: payload.nodeDigest, installedRuntimeDigest,
    installedPointerDigest: sha256(await boundedRead(join(payload.protectedDataRoot, "install", "current.json"), 8192)),
    rendezvousDigest: sha256(await boundedRead(join(payload.protectedDataRoot, "rendezvous.json"), 8192)) };
}

/** Runs one isolated production-service journey and records publication, source-preservation, and shutdown evidence. */
async function caseRun(caseId, runRoot, options, payload) {
  const limits = caseLimits(options.durationMinutes);
  const caseRoot = join(runRoot, caseId); await mkdir(caseRoot);
  const sourceRoot = join(caseRoot, "sources"); const dataRoot = join(caseRoot, "data"); const evidenceRoot = join(caseRoot, "evidence");
  await createSourceFixture(sourceRoot, caseId); await mkdir(dataRoot); await mkdir(evidenceRoot);
  const projectId = `git-e2e-${caseId}-${sha256(caseRoot).slice(0, 16)}`;
  const mainPath = join(options.serviceRoot, "service", "dist", "composition", "sidecar", "main.js");
  const before = await sourceSnapshot(sourceRoot, caseId); await save(join(evidenceRoot, "source-before.json"), before);
  const candidateHashes = await fileSnapshot(join(options.serviceRoot, "service", "dist"));
  await save(join(evidenceRoot, "compiled-candidate.json"), candidateHashes);
  const protectedBefore = await protectedSnapshot(options, payload);
  await verifyRuntimeSelection(payload);
  let child, identity, api, latest, initialWorkspace, initialTree, finalWorkspace, timer, stopping, threshold, armedAt, welcome;
  let stage = "protected-installation-preflight";
  const readinessObservations = [];
  let records = [], stopReason, result = { projectId, caseId, status: "failed", runtime: RUNTIME, setupOnly: options.setupOnly, ...limits,
    protectedProjectCount: protectedBefore.projectCount, protectedProjectCountDifference: protectedBefore.projectCountDifference, installedQualification: false,
    qualificationTarget: payload.developmentRuntime ? "development-built" : "development-service-with-installed-runtime",
    selectedRuntimeDigest: payload.runtimeDigest, installedRuntimeDigest: payload.installedRuntimeDigest ?? payload.runtimeDigest };

  /** Records the first stop reason, interrupts known fixture attempts, and terminates the verified fixture sidecar once. */
  const stop = async (reason) => {
    stopReason ??= reason;
    if (stopping) return stopping;
    stopping = (async () => {
      const controls = latest?.agentActivity?.agents?.filter(({ control }) => control !== undefined) ?? [];
      await Promise.allSettled(controls.map(({ agent, control }) => api?.call(`/projects/${projectId}/agents/${encodeURIComponent(agent.id)}/attempt-commands`, "POST", {
        action: "interrupt", agentAttemptId: control.agentAttemptId, expectedVersion: 1,
        idempotencyKey: `bound-${sha256(control.agentAttemptId).slice(0, 32)}` }, false, 1500)));
      if (child && identity) await terminateOwned(child, identity, mainPath);
    })();
    return stopping;
  };
  let observing = false;

  /** Serializes diagnostic observation and triggers fixture shutdown when an observed execution limit is reached. */
  const observe = async () => {
    if (observing) return;
    observing = true;
    try {
      records = await readDiagnostics(dataRoot);
      const count = startedTurns(records).length;
      if (options.setupOnly && count > 0) await stop("PROJECT_GIT_E2E_UNEXPECTED_PROVIDER_TURN");
      if (armedAt && !threshold) {
        const elapsedMs = Date.now() - armedAt;
        const reason = caseBudgetStopReason({ startedTurns: count, elapsedMs, durationMinutes: limits.durationMinutes });
        if (reason) {
          threshold = { observedAt: new Date().toISOString(), startedTurns: count, elapsedMs };
          await stop(reason);
        }
      }
    } catch { await stop("PROJECT_GIT_E2E_SUPERVISOR_FAILED"); }
    finally { observing = false; }
  };
  try {
    // Native credential brokers and inherited provider overrides are never borrowed.
    const environment = { ...process.env };
    for (const key of Object.keys(environment)) if (key.startsWith("ORCHESTRA_")) delete environment[key];
    for (const key of ["OPENAI_API_KEY", "OPENAI_BASE_URL", "AZURE_OPENAI_API_KEY", "CODEX_API_KEY"]) {
      if (environment[key]) fail("PROJECT_GIT_E2E_AMBIENT_API_CREDENTIAL_REFUSED");
    }
    Object.assign(environment, { ORCHESTRA_DATA_ROOT: dataRoot, ORCHESTRA_ACP_NODE_BINARY: payload.node,
      ORCHESTRA_ACP_NODE_SHA256: `sha256:${payload.nodeDigest}`, ORCHESTRA_ACP_RUNTIME_ROOT: payload.runtimeRoot,
      ORCHESTRA_ACP_RUNTIME_SHA256: `sha256:${payload.runtimeDigest}` });
    stage = "spawn-and-identity";
    child = spawn(payload.node, [mainPath], { cwd: options.serviceRoot, env: environment, windowsHide: true, stdio: "ignore" });
    child.on("error", () => { stopReason ??= "PROJECT_GIT_E2E_SIDECAR_SPAWN_FAILED"; });
    assert.ok(child.pid && child.pid !== options.protectedAppPid && child.pid !== options.protectedSidecarPid);
    identity = processIdentity(child.pid);
    if (options.setupOnly) timer = setInterval(() => void observe(), 100);
    stage = "rendezvous-handshake";
    const startupDeadline = Date.now() + 90_000;
    while (Date.now() < startupDeadline && !api) {
      if (child.exitCode !== null || stopReason) fail(stopReason ?? "PROJECT_GIT_E2E_SIDECAR_EXITED");
      try { await lstat(join(dataRoot, "rendezvous.json")); } catch { await delay(200); continue; }
      api = await verifiedApi(dataRoot, { ...identity, mainPath });
    }
    if (!api) fail("PROJECT_GIT_E2E_STARTUP_TIMEOUT");
    stage = "runtime-readiness";
    let runtime;
    while (Date.now() < startupDeadline) {
      runtime = (await api.call("/runtime/coding-agents")).runtimes.find(({ runtimeKind, executionBackendId }) => runtimeKind === RUNTIME.runtimeKind && executionBackendId === RUNTIME.executionBackendId);
      if (runtime?.state === "available") break;
      await delay(500);
    }
    assert.equal(runtime?.state, "available", "Exact native-auth Codex ACP runtime required");
    stage = "fixture-model-preferences";
    let preferences = await api.call("/settings/provider-accounts");
    const preference = preferences.runtimes?.find(({ runtimeKind }) => runtimeKind === RUNTIME.runtimeKind)?.preferences;
    if (!preference?.enabledModelIds.includes(RUNTIME.configuredModel)) {
      preferences = await api.call("/settings/provider-accounts/model-preferences", "POST", {
        runtimeKind: RUNTIME.runtimeKind, enabledModelIds: [...new Set([...(preference?.enabledModelIds ?? [""]), RUNTIME.configuredModel])],
        defaultModelId: preference?.defaultModelId ?? "", expectedVersion: preferences.version, idempotencyKey: `enable-${projectId}` });
    }

    const registry = (await api.call("/projects")).registry;
    welcome = welcomeProject(registry);
    stage = "native-source-selection";
    const selection = caseId === "fresh" ? undefined : await api.call("/native/project-workspace-selections", "POST", {
      mode: caseId === "import" ? "importFolder" : "useFolder", selectedPath: sourceRoot });
    stage = "project-create";
    await api.call("/projects", "POST", { project: { id: projectId, name: `Isolated Git ${caseId}`, organization: "Local", environment: "Development",
      dataClassification: "local", definitionSchemaVersion: 1, team: team() }, expectedVersion: registry.version, idempotencyKey: `create-${projectId}`,
      ...(selection === undefined ? {} : { workspace: { selectionId: selection.selectionId } }) });
    stage = "initial-workspace-projection";
    latest = (await api.call(`/client/cockpit?projectId=${projectId}`)).projection;
    assert.equal(latest.dashboard.cards.find(({ projectId: id }) => id === projectId)?.activeRunCount, 0);
    initialWorkspace = (await api.call(`/projects/${projectId}/workspace`)).workspace;
    assert.equal(initialWorkspace.sourceKind, { fresh: "empty", import: "files", git: "git" }[caseId]);
    assert.equal(initialWorkspace.headCommit, initialWorkspace.initialCommit);
    if (caseId === "git") assert.equal(initialWorkspace.initialCommit, before.head);
    initialTree = await publishedTree(api.call, projectId, initialWorkspace.initialCommit);

    const createdRegistry = (await api.call("/projects")).registry;
    assert.equal(createdRegistry.projects.length, 2);
    assert.deepEqual(createdRegistry.projects.find(({ id }) => id === "welcome"), welcome);
    assert.deepEqual(latest.workspaceTeam, team());
    if (options.setupOnly) {
      await observe();
      if (stopReason) fail(stopReason);
      assert.equal(startedTurns(records).length, 0);
      await save(join(evidenceRoot, "setup.json"), { initialWorkspace, initialTree, runtime, team: team(), protectedBefore, ...limits,
        welcomePreserved: true, fixtureProjectPaused: true, activationRequested: false, objectiveSubmitted: false });
      result = { ...result, status: "passed", setupVerified: true, activationRequested: false, objectiveSubmitted: false };
      return result;
    }
    // Arm before both roster activation and the one immutable human objective.
    stage = "roster-activation";
    armedAt = Date.now(); timer = setInterval(() => void observe(), 100);
    const readinessBudgetMs = Math.min(ROSTER_READINESS_MS, limits.stopTriggerWallClockMs);
    await api.call(`/projects/${projectId}/activate`, "POST", undefined, false, readinessBudgetMs);
    latest = await waitForRosterReady({
      readProjection: async (timeoutMs) => (latest = (await api.call(`/client/cockpit?projectId=${projectId}`, "GET", undefined, false, timeoutMs)).projection),
      observe, getStopReason: () => stopReason, deadline: armedAt + readinessBudgetMs,
      onObservation: (snapshot) => readinessObservations.push(snapshot),
    });
    const ready = latest.managerCommunication.agents;
    await save(join(evidenceRoot, "setup.json"), { initialWorkspace, initialTree, runtime, ready, team: team(), protectedBefore, ...limits });
    await writeFile(join(evidenceRoot, "objective.txt"), objective(caseId), { flag: "wx" });
    stage = "objective-and-provider-work";
    await api.call(`/phase3/channels/${encodeURIComponent(latest.selectedChannelId)}/messages`, "POST", {
      projectId, expectedVersion: latest.selectedChannelVersion, content: objective(caseId), idempotencyKey: `objective-${projectId}` });
    let settledAt;
    while (!stopReason) {
      await observe(); if (stopReason) break;
      latest = (await api.call(`/client/cockpit?projectId=${projectId}`)).projection;
      const events = projectEvents(dataRoot, projectId);
      const tasks = latest.workHierarchy?.items?.filter(({ level }) => level === "task") ?? [];
      const active = latest.dashboard.cards.find(({ projectId: id }) => id === projectId)?.activeRunCount;
      const published = events.some(({ schema, payload }) => schema === "orchestra.projectGit.candidateSealed.v1" &&
        payload.candidate?.agentId === "integrator" && payload.candidate.git.targetRef === initialWorkspace.integrationRef);
      if (published && tasks.length >= 3 && tasks.every(({ state }) => state === "CLOSED") && active === 0) {
        settledAt ??= Date.now();
        if (Date.now() - settledAt >= 1500) break;
      } else settledAt = undefined;
      if (latest.managerCommunication?.state === "failed" || tasks.some(({ waitKind }) => waitKind === "USER_INPUT")) fail("PROJECT_GIT_E2E_REQUIRES_ACTION");
      if (child.exitCode !== null) fail("PROJECT_GIT_E2E_SIDECAR_EXITED");
      await delay(600);
    }
    if (stopReason) fail(stopReason);
    stage = "publication-evidence";
    finalWorkspace = (await api.call(`/projects/${projectId}/workspace`)).workspace;
    const events = projectEvents(dataRoot, projectId);
    const custody = await projectGitEvidence(dataRoot, projectId);
    const publication = assertPublicationEvidence({ projectId, workspace: finalWorkspace, hierarchy: latest.workHierarchy, events, custody });
    const tree = await publishedTree(api.call, projectId);
    assert.equal(tree.commitSha, publication.target.commitSha);
    for (const entry of initialTree.entries.filter(({ kind }) => kind === "file")) {
      const preserved = tree.entries.find(({ path }) => path === entry.path);
      assert.equal(preserved?.objectId, entry.objectId, "Pre-existing committed source files must remain byte-exact");
    }
    const verificationRoot = join(evidenceRoot, "published-files"); await mkdir(verificationRoot);
    const finalPaths = [...FINAL_PATHS, ...(caseId === "fresh" ? [] : ["src/starter.mjs", "test/starter.test.mjs"])];
    const files = {};
    for (const path of finalPaths) {
      assert.ok(tree.entries.some((entry) => entry.path === path && entry.kind === "file"), `Published ${path} missing`);
      const bytes = await api.call(`/projects/${projectId}/workspace/file?commit=${tree.commitSha}&path=${encodeURIComponent(path)}`, "GET", undefined, true);
      const destination = join(verificationRoot, ...path.split("/")); await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, bytes, { flag: "wx" }); files[path] = sha256(bytes);
    }
    for (const candidate of custody.candidates.filter(({ candidateId }) => publication.builderCandidateIds.includes(candidateId))) {
      git(custody.binding.repositoryPath, ["merge-base", "--is-ancestor", candidate.commitSha, finalWorkspace.headCommit]);
    }
    git(custody.binding.repositoryPath, ["merge-base", "--is-ancestor", initialWorkspace.initialCommit, finalWorkspace.headCommit]);
    const testOutput = execFileSync(payload.node, ["--test", ...finalPaths.filter((path) => path.startsWith("test/"))],
      { cwd: verificationRoot, windowsHide: true, timeout: 30_000, maxBuffer: 1024 * 1024, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    execFileSync(payload.node, ["--input-type=module", "--eval", FUNCTIONAL_CHECK],
      { cwd: verificationRoot, windowsHide: true, timeout: 15_000, maxBuffer: 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
    await writeFile(join(evidenceRoot, "published-tests.txt"), testOutput, { flag: "wx" });
    await save(join(evidenceRoot, "publication.json"), { ...publication, initialWorkspace, finalWorkspace, tree, files });
    await save(join(evidenceRoot, "git-custody.json"), custody);
    result = { ...result, status: "passed", publication: publication.target, publishedTestsPassed: true };
  } catch (error) { result.reasonCode = safeCode(error); result.failureStage = stage; Object.assign(result, failureMetadata(error)); }
  finally {
    if (timer) clearInterval(timer);
    // Capture only the fixture's authoritative Git/Task evidence and safe diagnostic metadata.
    try { if (api && !stopReason) latest = (await api.call(`/client/cockpit?projectId=${projectId}`)).projection; } catch { /* Fixture may already be stopped. */ }
    try { await save(join(evidenceRoot, "events.json"), projectEvents(dataRoot, projectId)); } catch { /* No database/project on preflight failure. */ }
    try { await save(join(evidenceRoot, "hierarchy.json"), latest?.workHierarchy ?? null); } catch { /* First-write-only evidence. */ }
    try { if (armedAt !== undefined) await save(join(evidenceRoot, "roster-readiness.json"), readinessObservations); } catch { /* Bounded allowlisted readiness evidence only. */ }
    try { if (!result.publication) await save(join(evidenceRoot, "git-custody.json"), await projectGitEvidence(dataRoot, projectId)); } catch { /* Partial setup is reported as such. */ }
    try { await stop(result.status === "passed" ? "PROJECT_GIT_E2E_COMPLETED" : result.reasonCode ?? "PROJECT_GIT_E2E_FAILED"); }
    catch { result.status = "failed"; result.reasonCode = "PROJECT_GIT_E2E_FIXTURE_CLEAN_STOP_FAILED"; }
    records = await readDiagnostics(dataRoot);
    const turns = startedTurns(records);
    result.startedProviderTurnsObserved = turns.length;
    result.turnStopTrigger = TURN_STOP_TRIGGER;
    result.turnOvershoot = Math.max(0, turns.length - TURN_STOP_TRIGGER);
    result.threshold = threshold ?? null;
    result.elapsedMs = armedAt === undefined ? 0 : Date.now() - armedAt;
    result.stopSemantics = "observational stop-trigger; no modified executor or pre-dispatch guarantee";
    if (result.turnOvershoot > 0 || threshold) { result.status = "failed"; result.reasonCode = result.turnOvershoot > 0 ? "PROJECT_GIT_E2E_TURN_OVERSHOOT" : stopReason; }
    if (options.setupOnly && turns.length > 0) { result.status = "failed"; result.reasonCode = "PROJECT_GIT_E2E_UNEXPECTED_PROVIDER_TURN"; }
    await save(join(evidenceRoot, "diagnostics.json"), records);
    await save(join(evidenceRoot, "started-turns.json"), turns);
    try {
      const after = await sourceSnapshot(sourceRoot, caseId);
      await save(join(evidenceRoot, "source-after.json"), after);
      assertSourcePreserved(before, after, caseId);
      result.originalSourcePreserved = true;
      assert.deepEqual(await fileSnapshot(join(options.serviceRoot, "service", "dist")), candidateHashes, "Compiled candidate frozen throughout the case");
      await verifyRuntimeSelection(payload);
      if (payload.developmentRuntime) result.developmentRuntimePreserved = true;
      assert.deepEqual(await protectedSnapshot(options, payload), protectedBefore, "Existing native app, sidecar and actual project snapshot preserved");
      result.protectedInstallationPreserved = true;
    } catch { result.status = "failed"; result.reasonCode = "PROJECT_GIT_E2E_PRESERVATION_FAILED"; }
    await save(join(evidenceRoot, "result.json"), result);
  }
  return result;
}

/** Validates roots and runtime selection, then runs only the explicitly enabled qualification cases with retained evidence. */
export async function main(argv = process.argv.slice(2)) {
  const options = parseOptions(argv);
  options.serviceRoot = await realDirectory(options.serviceRoot);
  options.fixtureRoot = await realDirectory(options.fixtureRoot);
  if (options.fixtureRoot === SCRIPT_ROOT || !within(options.fixtureRoot, SCRIPT_ROOT)) fail("PROJECT_GIT_E2E_OWNED_FIXTURE_ROOT_REQUIRED");
  const payload = await selectRuntimePayload(await frozenPayload(), options);
  assert.ok(!within(options.fixtureRoot, payload.protectedDataRoot) && !within(payload.protectedDataRoot, options.fixtureRoot));
  const mainPath = join(options.serviceRoot, "service", "dist", "composition", "sidecar", "main.js");

  const source = (await boundedRead(join(options.serviceRoot, "service", "src", "composition", "sidecar", "main.ts"))).toString("utf8");
  assert.ok(source.includes("new LocalProjectGitWorkspace") && source.includes("new ProjectTeamCodingAgentExecutor"), "Production Git composition required");

  const compiledMain = (await boundedRead(mainPath)).toString("utf8");
  assert.ok(compiledMain.includes("new LocalProjectGitWorkspace") && compiledMain.includes("new ProjectTeamCodingAgentExecutor"), "Built production Git composition required");
  const preparation = { stage: options.live ? "live-preflight" : options.setupOnly ? "setup-only-preflight" : "dry-run", cases: options.caseId === "all" ? CASES : [options.caseId],
    runtime: RUNTIME, providerCallsStarted: 0, nativeAppLaunched: false, payloadNode: payload.node, payloadNodeSha256: payload.nodeDigest,
    payloadRuntimeRoot: payload.runtimeRoot, payloadManifestSha256: payload.runtimeDigest,
    qualificationTarget: payload.developmentRuntime ? "development-built" : "development-service-with-installed-runtime", installedQualification: false,
    installedRuntimeSha256: payload.installedRuntimeDigest ?? payload.runtimeDigest,
    ...(payload.developmentRuntime ? { developmentRuntimeSha256: payload.runtimeDigest, developmentRuntimeSourceDigest: payload.developmentRuntime.sourceDigest } : {}),
    ...caseLimits(options.durationMinutes),
    stopSemantics: `Stop at twelve observed starts or ${options.durationMinutes === 20 ? "twenty" : "forty"} minutes; record and fail any observation-latency overshoot` };
  console.log(JSON.stringify(preparation));
  if (!options.live && !options.setupOnly) return preparation;
  if (options.live && process.env.LIVE_PROVIDER_TESTS !== "1") fail("PROJECT_GIT_E2E_LIVE_RELEASE_REQUIRED");
  const runRoot = await mkdtemp(join(options.fixtureRoot, "run-"));
  await save(join(runRoot, "run-input.json"), { ...preparation, serviceRoot: options.serviceRoot,
    harnessSha256: sha256(await boundedRead(fileURLToPath(import.meta.url))), runtimeFileSha256: payload.required });
  const results = [];
  for (const caseId of preparation.cases) {
    const result = await caseRun(caseId, runRoot, options, payload);
    results.push(result);
    console.log(JSON.stringify({ stage: "case-finished", ...result, evidenceDirectory: join(runRoot, caseId, "evidence") }));
    if (result.status !== "passed") break; // Never retry or spend more calls after a failed prerequisite/case.
  }
  await save(join(runRoot, "results.json"), results);
  if (results.length !== preparation.cases.length || results.some(({ status }) => status !== "passed")) fail("PROJECT_GIT_E2E_FAILED");
  return results;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {

  main().catch((error) => { console.error(JSON.stringify({ stage: "failed", reasonCode: safeCode(error), ...failureMetadata(error) })); process.exitCode = 1; });
}
