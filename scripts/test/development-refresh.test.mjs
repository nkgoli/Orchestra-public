// Exercises the bounded development refresh plan, including generated assets, retained state and relaunch commands.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdtemp, mkdir, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  developmentNpmInvocation,
  digestInputs,
  refreshCachedStage,
  runtimeInputPaths,
  sidecarInputPaths,
} from "../development-refresh.mjs";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");

test("P10PK-02 refreshes only changed or incomplete development stages", async (t) => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), "orchestra-development-refresh-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const source = path.join(fixture, "source.txt");
  const output = path.join(fixture, "output.bin");
  const state = path.join(fixture, "state", "fixture.json");
  await writeFile(source, "one", "utf8");
  let runs = 0;

  const captureOutputs = async () => {
    try {
      return [{ path: "output.bin", contents: await readFile(output, "utf8") }];
    } catch {
      return null;
    }
  };

  const run = async () => {
    runs += 1;
    await writeFile(output, `built-${runs}`, "utf8");
  };
  const options = {
    name: "fixture",
    repositoryRoot: fixture,
    statePath: state,
    inputPaths: [source],
    captureOutputs,
    run,
  };

  assert.equal((await refreshCachedStage(options)).refreshed, true);
  assert.equal(runs, 1);
  assert.equal((await refreshCachedStage(options)).refreshed, false);
  assert.equal(runs, 1);

  await writeFile(source, "two", "utf8");
  assert.equal((await refreshCachedStage(options)).refreshed, true);
  assert.equal(runs, 2);

  await unlink(output);
  assert.equal((await refreshCachedStage(options)).refreshed, true);
  assert.equal(runs, 3);

  assert.equal((await refreshCachedStage({ ...options, force: true })).refreshed, true);
  assert.equal(runs, 4);
});

test("P10PK-02 source digests are recursive, deterministic, and exclude generated trees", async (t) => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), "orchestra-development-digest-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const sources = path.join(fixture, "sources");
  await mkdir(path.join(sources, "nested"), { recursive: true });
  await mkdir(path.join(sources, "node_modules"), { recursive: true });
  await writeFile(path.join(sources, "nested", "input.txt"), "authoritative", "utf8");
  await writeFile(path.join(sources, "node_modules", "generated.txt"), "first", "utf8");
  const first = await digestInputs(fixture, [sources]);
  await writeFile(path.join(sources, "node_modules", "generated.txt"), "second", "utf8");
  assert.equal(await digestInputs(fixture, [sources]), first);
  await writeFile(path.join(sources, "nested", "input.txt"), "changed", "utf8");
  assert.notEqual(await digestInputs(fixture, [sources]), first);

  // FR-GIT-006/NFR-COMP-001: use the production selector, not a duplicated digest list.
  const preparationInputs = ["service/scripts/prepare-managed-acp-runtime.mjs", "service/scripts/patch-acpx-provider-connection.mjs",
    "service/scripts/stage-native-runtime-hooks.mjs", "service/scripts/runtime-preparation-cache.mjs",
    "app/src-tauri/scripts/managed-command-process.mjs", "app/src-tauri/scripts/managed-command-entry.mjs",
    "integrations/acp/runtime-tools/launchers/serena.py"];
  const directoryInputs = new Set([

    "integrations/acp/managed-runtime", "integrations/acp/runtime-host",
    "integrations/acp/runtime-tools", "integrations/acp/browser-runtime", "integrations/acp/desktop-runtime",
  ]);
  const inputPaths = runtimeInputPaths(fixture);
  for (const candidate of new Set([...inputPaths, ...preparationInputs.map((relative) => path.join(fixture, relative))])) {
    const relative = path.relative(fixture, candidate).split(path.sep).join("/");
    const file = directoryInputs.has(relative) ? path.join(candidate, "source.txt") : candidate;
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `authoritative:${relative}`, "utf8");
  }
  let preparations = 0;
  let runtimeOutputs = null;
  const runtime = {
    name: "runtime", repositoryRoot: fixture, statePath: path.join(fixture, "cache", "runtime.json"), inputPaths,
    captureOutputs: async () => runtimeOutputs,
    run: async () => { preparations++; runtimeOutputs = [{ path: "agent-core.pack.gz", generation: preparations }]; },
  };
  let previous = await refreshCachedStage(runtime);
  assert.equal(previous.refreshed, true);
  assert.equal((await refreshCachedStage(runtime)).refreshed, false);
  for (const relative of preparationInputs) {
    await writeFile(path.join(fixture, relative), `changed:${relative}`, "utf8");
    const refreshed = await refreshCachedStage(runtime);
    assert.equal(refreshed.refreshed, true, `${relative} must invalidate prepared runtime reuse`);
    assert.notEqual(refreshed.inputDigest, previous.inputDigest, `${relative} must affect the runtime input digest`);
    assert.equal((await refreshCachedStage(runtime)).refreshed, false, "unchanged source must remain reusable");
    previous = refreshed;
  }
  assert.equal(preparations, preparationInputs.length + 1, "each independent authoritative change prepares exactly once");
  for (const relative of [
    "integrations/acp/managed-runtime/.prepared/generated.txt",
    "integrations/acp/runtime-tools/launchers/__pycache__/serena.cpython-314.pyc",
    "integrations/acp/runtime-tools/launchers/serena.pyc",
    "integrations/acp/runtime-tools/launchers/serena.pyo",
    "integrations/acp/desktop-runtime/launchers/__pycache__/windows_mcp.cpython-314.pyc",
  ]) {
    const generated = path.join(fixture, relative);
    await mkdir(path.dirname(generated), { recursive: true });
    await writeFile(generated, "generated-one", "utf8");
    assert.deepEqual(await refreshCachedStage(runtime), { refreshed: false, inputDigest: previous.inputDigest });
    await writeFile(generated, "generated-two", "utf8");
    assert.deepEqual(await refreshCachedStage(runtime), { refreshed: false, inputDigest: previous.inputDigest });
  }
  assert.equal(preparations, preparationInputs.length + 1, "generated preparation changes must not create an invalidation loop");

  // Run the maintained copy block itself, isolated from downloads and tool installation.
  // This is the same source-slice contract used below for the native GUI preparation block.
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  for (const [script, tool, launcher] of [
    ["prepare-runtime-tools.mjs", "runtime-tools", "serena.py"],
    ["prepare-desktop-runtime.mjs", "desktop-runtime", "windows_mcp.py"],
  ]) {
    const maintained = await readFile(path.join(repositoryRoot, "app/src-tauri/scripts", script), "utf8");
    const start = maintained.indexOf('await cp(path.join(sourceRoot, "launchers"), path.join(preparedRoot, "launchers"), {');
    const end = maintained.indexOf("\n});", start) + "\n});".length;
    assert.ok(start >= 0 && end > start, script + " must retain the maintained launcher copy");
    const sourceRoot = path.join(fixture, "integrations/acp", tool);
    await writeFile(path.join(sourceRoot, "launchers", launcher), "maintained launcher", "utf8");
    const output = path.join(fixture, "copied-" + tool);
    await new AsyncFunction("cp", "path", "sourceRoot", "preparedRoot", maintained.slice(start, end))(
      cp, path, sourceRoot, output,
    );
    assert.equal(await readFile(path.join(output, "launchers", launcher), "utf8"), "maintained launcher");
    await assert.rejects(stat(path.join(output, "launchers", "__pycache__")), { code: "ENOENT" });
    if (tool === "runtime-tools") {
      for (const bytecode of ["serena.pyc", "serena.pyo"]) {
        await assert.rejects(stat(path.join(output, "launchers", bytecode)), { code: "ENOENT" });
        assert.equal(await readFile(path.join(sourceRoot, "launchers", bytecode), "utf8"), "generated-two",
          "source bytecode remains untouched");
      }
    }
  }

  // ADR-242: the sidecar bundles shared wire code outside service/src.
  const sidecarPaths = sidecarInputPaths(fixture);
  for (const candidate of sidecarPaths) {
    const relative = path.relative(fixture, candidate).split(path.sep).join("/");
    const file = ["runner/src", "service/src", "schemas/wire"].includes(relative)
      ? path.join(candidate, "source.txt") : candidate;
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "initial", "utf8");
  }
  let builds = 0;
  let sidecarOutputs = null;
  const sidecar = {
    name: "sidecar", repositoryRoot: fixture, statePath: path.join(fixture, "cache", "sidecar.json"), inputPaths: sidecarPaths,
    captureOutputs: async () => sidecarOutputs,
    run: async () => { builds++; sidecarOutputs = [{ path: "sidecar.exe", generation: builds }]; },
  };
  assert.equal((await refreshCachedStage(sidecar)).refreshed, true);
  assert.equal((await refreshCachedStage(sidecar)).refreshed, false);
  const changes = [
    "schemas/wire/records.mjs", "schemas/package.json",
    "app/src-tauri/scripts/sidecar-packaging.mjs", "app/src-tauri/scripts/prepare-sidecar-node.ps1",
  ];
  for (const relative of changes) {
    await writeFile(path.join(fixture, relative), "changed", "utf8");
    assert.equal((await refreshCachedStage(sidecar)).refreshed, true, `${relative} must invalidate the bundled sidecar`);
    assert.equal((await refreshCachedStage(sidecar)).refreshed, false);
  }
  assert.equal(builds, 1 + changes.length);
});

test("P10PK-03 invokes npm through Node instead of spawning a Windows command shim", () => {
  const npmCli = path.join(repositoryRoot, "fixture", "npm-cli.js");
  assert.deepEqual(
    developmentNpmInvocation(
      { ORCHESTRA_DEVELOPMENT_NPM_CLI: npmCli },
      "C:\\runtime\\node.exe",
    ),
    {
      executable: "C:\\runtime\\node.exe",
      arguments: [npmCli],
    },
  );
  assert.throws(
    () => developmentNpmInvocation({
      ORCHESTRA_DEVELOPMENT_NPM_CLI: "C:\\runtime\\npm.cmd",
    }),
    /NPM_CLI_UNAVAILABLE/u,
  );
});

test("P10PK-02/P10DEVLAUNCH-01 launcher prepares runtime before an unpackaged debug app", async (t) => {
  const launcher = await readFile(
    path.join(repositoryRoot, "scripts", "development-refresh-and-launch.ps1"),
    "utf8",
  );
  assert.match(launcher, /OrchestraDevelopmentCache\\v1/u);
  assert.match(launcher, /npm_config_cache/u);
  assert.match(launcher, /npm_config_cache/u);
  assert.match(launcher, /package-lock\.json/u);
  assert.match(launcher, /\.orchestra-workspace-lock/u);
  assert.match(launcher, /\bci --ignore-scripts --prefer-offline\b/u);
  assert.match(
    launcher,
    /run tauri --workspace '@orchestra\/app' -- build --debug --no-bundle --features development-bundle/u,
  );
  assert.match(launcher, /target\\debug\\orchestra-app\.exe/u);
  assert.match(launcher, /Start-Process -FilePath \$appBinary -ArgumentList/u);
  assert.match(launcher, /-Wait -PassThru -WindowStyle Hidden/u);
  assert.match(launcher, /\$runtimePreparation\.ExitCode/u);
  assert.ok(launcher.indexOf("--prepare-development-agent-dependencies-from") <
    launcher.indexOf("Launching Orchestra Development without packaging or reinstalling"));
  assert.doesNotMatch(launcher, /-- dev --features development-bundle/u);
  assert.doesNotMatch(launcher, /stage-development-runtime-install-media/u);

  // Windows GUI executables do not have the same synchronous invocation contract
  // as console commands. Execute the production preparation block against a real
  // delayed GUI fixture, including a path with spaces and a failing exit code.
  if (process.platform !== "win32") return;
  const fixture = await mkdtemp(path.join(os.tmpdir(), "orchestra preparation ordering "));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const packs = path.join(fixture, "app", "src-tauri", "resources", "agent-runtime-packs");
  await mkdir(packs, { recursive: true });
  const executable = path.join(fixture, "runtime preparation fixture.exe");
  const source = path.join(fixture, "Preparation.cs");
  await writeFile(source, `using System;
using System.IO;
using System.Threading;
public static class Preparation {
  [STAThread] public static int Main(string[] args) {
    if (args.Length != 2 || args[0] != "--prepare-development-agent-dependencies-from") return 91;
    Thread.Sleep(300);
    File.AppendAllText(Path.Combine(args[1], "order.txt"), "prepared\\n");
    return int.Parse(File.ReadAllText(Path.Combine(args[1], "exit-code.txt")));
  }
}`, "utf8");

  const literal = (value) => `'${value.replaceAll("'", "''")}'`;
  const windowsPowerShell = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0");

  const run = (script) => spawnSync(path.join(windowsPowerShell, "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8", timeout: 30_000,
      env: { ...process.env, PSModulePath: path.join(windowsPowerShell, "Modules") },
    });
  const compiled = run(`$ErrorActionPreference = 'Stop'; Add-Type -Path ${literal(source)} -OutputAssembly ${literal(executable)} -OutputType WindowsApplication`);
  assert.equal(compiled.status, 0, compiled.stderr);
  const preparationStart = launcher.indexOf("        $runtimePackRoot = ");
  const launchStart = launcher.indexOf("        Write-Host 'Launching Orchestra Development");
  assert.ok(preparationStart >= 0 && launchStart > preparationStart);
  const preparation = launcher.slice(preparationStart, launchStart);
  for (const exitCode of [0, 17]) {
    await writeFile(path.join(packs, "exit-code.txt"), String(exitCode), "utf8");
    await writeFile(path.join(packs, "order.txt"), "", "utf8");
    const result = run(`$ErrorActionPreference = 'Stop'
$global:LASTEXITCODE = 0
$repositoryRoot = ${literal(fixture)}
$appBinary = ${literal(executable)}
${preparation}
[IO.File]::AppendAllText(${literal(path.join(packs, "order.txt"))}, "launched\n")`);
    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(result.status === 0, exitCode === 0, result.stderr);
    assert.equal(await readFile(path.join(packs, "order.txt"), "utf8"),
      exitCode === 0 ? "prepared\nlaunched\n" : "prepared\n",
      "the GUI launch must wait for successful preparation and remain absent after failure");
  }
});

test("ADR-239: development preparation does not install external MCPs", async () => {
  const scripts = JSON.parse(await readFile(path.join(repositoryRoot, "service/package.json"), "utf8")).scripts;
  assert.equal(scripts["prepare:acp-runtime"], "node scripts/prepare-managed-acp-runtime.mjs");
  // Verify the real source tree: fixture-generated inputs previously concealed a
  // reference to the deleted Python launcher.
  for (const input of [...runtimeInputPaths(repositoryRoot), ...sidecarInputPaths(repositoryRoot)]) {
    const metadata = await stat(input);
    assert.ok(metadata.isFile() || metadata.isDirectory());
  }
});

test("P10SAFERELAUNCH-01 quits the addressed shell and refuses to build while it is locked", {
  skip: process.platform !== "win32",
}, async (t) => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), "orchestra graceful quit "));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const executable = path.join(fixture, "quit-fixture.exe");
  const source = path.join(fixture, "Quit.cs");
  await writeFile(source, `using System;
using System.Diagnostics;
using System.IO;
using System.Threading;
public static class Quit {
  [STAThread] public static int Main(string[] args) {
    string root = AppDomain.CurrentDomain.BaseDirectory;
    if (args.Length == 2 && args[0] == "--quit-for-rebuild") {
      if (File.Exists(Path.Combine(root, "hang"))) Thread.Sleep(10000);
      if (!File.Exists(Path.Combine(root, "ignore"))) {
        using (var signal = EventWaitHandle.OpenExisting("orchestra-quit-test-" + args[1])) signal.Set();
      }
      return 0;
    }
    int pid = Process.GetCurrentProcess().Id;
    using (var signal = new EventWaitHandle(false, EventResetMode.ManualReset, "orchestra-quit-test-" + pid)) {
      File.WriteAllText(Path.Combine(root, "ready"), "ready");
      signal.WaitOne();
      File.WriteAllText(Path.Combine(root, "closed"), "clean exit");
    }
    return 0;
  }
}`, "utf8");
  const literal = (value) => `'${value.replaceAll("'", "''")}'`;
  const windowsPowerShell = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0");
  const run = (script, env = {}) => spawnSync(path.join(windowsPowerShell, "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8", timeout: 30_000,
      env: { ...process.env, PSModulePath: path.join(windowsPowerShell, "Modules"), ...env },
    });
  const result = run(`$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
Add-Type -Path ${literal(source)} -OutputAssembly ${literal(executable)} -OutputType WindowsApplication
. ${literal(path.join(repositoryRoot, "app/src-tauri/scripts/stop-development-app.ps1"))}
$binary = ${literal(executable)}
$root = Split-Path -Parent $binary
$otherRoot = Join-Path $root 'other checkout'
$null = New-Item -ItemType Directory -Path $otherRoot
$otherBinary = Join-Path $otherRoot 'quit-fixture.exe'
Copy-Item -LiteralPath $binary -Destination $otherBinary
function Start-Fixture([string] $file) {
  $ready = Join-Path (Split-Path -Parent $file) 'ready'
  Remove-Item -LiteralPath $ready -ErrorAction SilentlyContinue
  $started = Start-Process -FilePath $file -PassThru -WindowStyle Hidden
  for ($attempt = 0; $attempt -lt 40 -and -not (Test-Path -LiteralPath $ready); $attempt++) { Start-Sleep -Milliseconds 50 }
  if (-not (Test-Path -LiteralPath $ready)) { Stop-Process -Id $started.Id; throw 'Fixture did not start' }
  return $started
}
$other = Start-Fixture $otherBinary
$target = $null
try {
  Stop-DevelopmentAppForBuild -AppBinary $binary -TimeoutSeconds 2
  $target = Start-Fixture $binary
  Stop-DevelopmentAppForBuild -AppBinary $binary -TimeoutSeconds 2
  if (-not $target.HasExited -or -not (Test-Path -LiteralPath (Join-Path $root 'closed'))) { throw 'Clean exit not observed' }
  if ($other.HasExited) { throw 'Another checkout was stopped' }

  foreach ($mode in @('ignore', 'hang')) {
    $marker = Join-Path $root $mode
    Set-Content -LiteralPath $marker -Value 'enabled'
    $target = Start-Fixture $binary
    $blocked = $false
    try { Stop-DevelopmentAppForBuild -AppBinary $binary -TimeoutSeconds 1 }
    catch { $blocked = $_.Exception.Message -match 'Quit Orchestra' }
    if (-not $blocked -or $target.HasExited) { throw 'Unresponsive original must stay alive and block the build' }
    Stop-Process -Id $target.Id
    $null = $target.WaitForExit(2000)
    Remove-Item -LiteralPath $marker
  }
  Stop-DevelopmentAppForBuild -AppBinary $binary -IncludeOtherCheckouts -TimeoutSeconds 2
  if (-not $other.HasExited) { throw 'Explicit refresh must quit the older checkout desktop as well' }
  $lock = [IO.File]::Open($binary, 'Open', 'Read', 'Read')
  try {
    $blocked = $false
    try { Stop-DevelopmentAppForBuild -AppBinary $binary -TimeoutSeconds 1 }
    catch { $blocked = $_.Exception.Message -match 'locked or not writable' }
    if (-not $blocked) { throw 'File lock must block the build' }
  } finally { $lock.Dispose() }
} finally {
  foreach ($owned in @($target, $other)) {
    if ($null -ne $owned -and -not $owned.HasExited) { Stop-Process -Id $owned.Id; $null = $owned.WaitForExit(2000) }
  }
}`);
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stdout + result.stderr);

  // A managed turn must report before its host is stopped. Test the real launcher
  // entry point: no dependencies, processes or build stages may be touched first.
  const guarded = run(`& ${literal(path.join(repositoryRoot, "scripts/development-refresh-and-launch.ps1"))}`, {
    ORCHESTRA_AGENT_BRIDGE_URL: "fixture-bridge",
    ORCHESTRA_AGENT_BRIDGE_TOKEN: "fixture-secret",
  });
  assert.notEqual(guarded.status, 0);
  assert.match(guarded.stderr, /external PowerShell/u);
  assert.doesNotMatch(guarded.stdout + guarded.stderr, /fixture-secret|Refreshing|Building/u);
});
