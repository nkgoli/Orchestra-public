/** Real Windows lifetime regression: an updater's permitted job must not own the launched desktop. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "../..");
const literal = value => `'${value.replaceAll("'", "''")}'`;

test("NFR-REL-001: the interactive desktop launch survives allowed, restricted and nested caller jobs", {
  skip: process.platform !== "win32",
}, async t => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), "orchestra job lifetime "));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const helper = path.join(root, "app/src-tauri/scripts/development-application.ps1");
  const executable = path.join(fixture, "orchestra-app.exe");
  const source = path.join(fixture, "JobFixture.cs");
  const controller = path.join(fixture, "controller.ps1");
  await writeFile(source, `using System; using System.Diagnostics; using System.IO; using System.Threading;
public static class JobFixture {
  [STAThread] public static int Main(string[] arguments) {
    if (arguments.Length == 0) {
      var binary = Process.GetCurrentProcess().MainModule.FileName;
      var child = Process.Start(new ProcessStartInfo(binary, "--service") { UseShellExecute = false, CreateNoWindow = true });
      File.WriteAllText(Path.Combine(Path.GetDirectoryName(binary), Process.GetCurrentProcess().Id + ".service"), child.Id.ToString());
      child.Dispose();
    }
    Thread.Sleep(60000); return 0;
  }
}`);
  await writeFile(controller, String.raw`$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
Add-Type -Path ${literal(source)} -OutputAssembly ${literal(executable)} -OutputType WindowsApplication
Add-Type -TypeDefinition @'
using System; using System.ComponentModel; using System.Runtime.InteropServices;
public static class FixtureJob {
  [StructLayout(LayoutKind.Sequential)] struct Basic { public long ProcessTime, JobTime; public uint Flags; public UIntPtr Min, Max; public uint Active; public UIntPtr Affinity; public uint Priority, Scheduling; }
  [StructLayout(LayoutKind.Sequential)] struct Io { public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes; }
  [StructLayout(LayoutKind.Sequential)] struct Extended { public Basic Basic; public Io Io; public UIntPtr ProcessMemory, JobMemory, PeakProcess, PeakJob; }
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref Extended limits, uint size);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool member);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  public static IntPtr Create(bool permitted) {
    IntPtr job=CreateJobObject(IntPtr.Zero, null); if(job==IntPtr.Zero) throw new Win32Exception();
    var limits=new Extended(); limits.Basic.Flags=0x2000u | (permitted ? 0x0800u : 0u);
    if(!SetInformationJobObject(job,9,ref limits,(uint)Marshal.SizeOf(typeof(Extended)))) { CloseHandle(job); throw new Win32Exception(); }
    return job;
  }
  public static void Assign(IntPtr job, IntPtr process) { if(!AssignProcessToJobObject(job,process)) throw new Win32Exception(); }
  public static bool Member(IntPtr job, IntPtr process) { bool member; if(!IsProcessInJob(process,job,out member)) throw new Win32Exception(); return member; }
  public static void Close(IntPtr job) { if(!CloseHandle(job)) throw new Win32Exception(); }
}
'@
$fixtureRoot = ${literal(fixture)}
$binary = ${literal(executable)}
$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$results = @()
foreach ($name in @('allowed', 'restricted', 'nested')) {
  $permitted = $name -ne 'restricted'
  $gate = Join-Path $fixtureRoot ($name + '.gate')
  $record = Join-Path $fixtureRoot ($name + '.json')
  $workerFile = Join-Path $fixtureRoot ($name + '.ps1')
  $workerCode = @'
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition 'namespace Orchestra { public static class DevelopmentApplicationLauncher { public static void Start() { throw new System.Exception("STALE_LAUNCHER_USED"); } } }'
. '__HELPER__'
while (-not [IO.File]::Exists('__GATE__')) { Start-Sleep -Milliseconds 20 }
$ordinary = $null
try {
  $ordinary = Start-Process -FilePath '__BINARY__' -PassThru -WindowStyle Hidden
  $independent = Start-DevelopmentApplication -AppBinary '__BINARY__' -WorkingDirectory '__ROOT__'
  [IO.File]::WriteAllText('__RECORD__', (@{ ordinary = $ordinary.Id; independent = $independent.Id } | ConvertTo-Json -Compress))
  Start-Sleep -Seconds 60
} catch {
  [IO.File]::WriteAllText('__RECORD__', (@{ error = $_.Exception.GetBaseException().Message } | ConvertTo-Json -Compress))
}
'@
  $workerCode = $workerCode.Replace('__HELPER__', ${literal(helper.replaceAll("'", "''"))}).Replace('__GATE__', $gate.Replace("'", "''")).Replace('__BINARY__', $binary.Replace("'", "''")).Replace('__ROOT__', $fixtureRoot.Replace("'", "''")).Replace('__RECORD__', $record.Replace("'", "''"))
  [IO.File]::WriteAllText($workerFile, $workerCode)
  $job = [FixtureJob]::Create($permitted)
  $outerJob = if ($name -eq 'nested') { [FixtureJob]::Create($false) } else { [IntPtr]::Zero }
  $worker = $null; $ordinary = $null; $independent = $null; $service = $null
  try {
    $worker = Start-Process -FilePath $powershell -ArgumentList @('-NoProfile', '-NonInteractive', '-File', ('"' + $workerFile + '"')) -PassThru -WindowStyle Hidden
    if ($outerJob -ne [IntPtr]::Zero) { [FixtureJob]::Assign($outerJob, $worker.Handle) }
    [FixtureJob]::Assign($job, $worker.Handle)
    [IO.File]::WriteAllText($gate, 'go')
    for ($attempt = 0; $attempt -lt 500 -and -not [IO.File]::Exists($record); $attempt++) { Start-Sleep -Milliseconds 20 }
    if (-not [IO.File]::Exists($record)) { throw 'FIXTURE_RECORD_MISSING' }
    # File publication is not atomic in this fixture: retry an incomplete first read.
    $observed = $null
    for ($attempt = 0; $attempt -lt 100 -and $null -eq $observed; $attempt++) {
      try { $observed = [IO.File]::ReadAllText($record) | ConvertFrom-Json } catch { Start-Sleep -Milliseconds 10 }
    }
    if ($null -eq $observed) { throw 'FIXTURE_RECORD_INVALID' }
    if ($observed.PSObject.Properties.Name -contains 'error') { throw $observed.error }
    $ordinary = Get-Process -Id $observed.ordinary; $null = $ordinary.Handle
    $independent = Get-Process -Id $observed.independent; $null = $independent.Handle
    $serviceRecord = Join-Path $fixtureRoot ($observed.independent.ToString() + '.service')
    for ($attempt = 0; $attempt -lt 100 -and -not [IO.File]::Exists($serviceRecord); $attempt++) { Start-Sleep -Milliseconds 20 }
    $service = Get-Process -Id ([int][IO.File]::ReadAllText($serviceRecord)); $null = $service.Handle
    if ([FixtureJob]::Member($job, $independent.Handle)) { throw 'DESKTOP_RETAINED_CALLER_JOB' }
    if ([FixtureJob]::Member($job, $service.Handle)) { throw 'SERVICE_RETAINED_CALLER_JOB' }
    if ($outerJob -ne [IntPtr]::Zero -and [FixtureJob]::Member($outerJob, $independent.Handle)) { throw 'DESKTOP_RETAINED_OUTER_CALLER_JOB' }
    if ($outerJob -ne [IntPtr]::Zero -and [FixtureJob]::Member($outerJob, $service.Handle)) { throw 'SERVICE_RETAINED_OUTER_CALLER_JOB' }
    [FixtureJob]::Close($job); $job = [IntPtr]::Zero
    if ($outerJob -ne [IntPtr]::Zero) { [FixtureJob]::Close($outerJob); $outerJob = [IntPtr]::Zero }
    if (-not $worker.WaitForExit(3000) -or -not $ordinary.WaitForExit(3000)) { throw 'PARENT_JOB_DID_NOT_STOP_ORIGINAL_CHILD' }
    $independent.Refresh()
    if ($independent.HasExited) { throw 'DESKTOP_DIED_WITH_CALLER_JOB' }
    $service.Refresh()
    if ($service.HasExited) { throw 'SERVICE_DIED_WITH_CALLER_JOB' }
    $results += @{ scenario = $name; originalChildStopped = $true; independentChildSurvived = $true; serviceSurvived = $true }
  } finally {
    if ($job -ne [IntPtr]::Zero) { [FixtureJob]::Close($job) }
    if ($outerJob -ne [IntPtr]::Zero) { [FixtureJob]::Close($outerJob) }
    foreach ($owned in @($service, $independent, $ordinary, $worker)) {
      if ($null -ne $owned) {
        if (-not $owned.HasExited) { $owned.Kill(); $null = $owned.WaitForExit(3000) }
        $owned.Dispose()
      }
    }
  }
}
$results | ConvertTo-Json -Compress
`, "utf8");
  const psRoot = path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0");
  const result = spawnSync(path.join(psRoot, "powershell.exe"), ["-NoProfile", "-NonInteractive", "-File", controller], {
    encoding: "utf8", timeout: 45_000, maxBuffer: 64 * 1024,
    env: { ...process.env, PSModulePath: path.join(psRoot, "Modules") },
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const observed = JSON.parse(result.stdout);
  assert.deepEqual(observed, ["allowed", "restricted", "nested"].map(scenario =>
    ({ independentChildSurvived: true, scenario, originalChildStopped: true, serviceSurvived: true })));
});

test("NFR-REL-001: full refresh and UI-only restart use the native independent launcher", async () => {
  const refresh = await readFile(path.join(root, "scripts/development-refresh-and-launch.ps1"), "utf8");
  const restart = await readFile(path.join(root, "scripts/p10-working-set-installed-app-restart.ps1"), "utf8");
  assert.match(refresh, /Start-DevelopmentApplication -AppBinary \$appBinary -WorkingDirectory \$repositoryRoot/u);
  assert.match(restart, /Start-DevelopmentApplication -AppBinary \$application -WorkingDirectory \$repositoryRoot/u);
  assert.ok(refresh.indexOf("$previousService.Busy") < refresh.indexOf("Start-DevelopmentApplication -AppBinary"));
});

const pwsh = [path.join(process.env.ProgramFiles ?? "", "PowerShell/7/pwsh.exe"),
  ...(process.env.PATH ?? process.env.Path ?? "").split(path.delimiter).filter(Boolean).map(directory => path.join(directory, "pwsh.exe"))]
  .find(candidate => existsSync(candidate));
test("NFR-REL-001: PowerShell 7 uses the same native launch helper without changing the service", {
  skip: process.platform !== "win32" || pwsh === undefined,
}, async t => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), "orchestra pwsh lifetime "));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const executable = path.join(fixture, "orchestra-app.exe");
  const source = path.join(fixture, "Fixture.cs");
  await writeFile(source, "using System.Threading; public static class Fixture { [System.STAThread] public static int Main() { Thread.Sleep(60000); return 0; } }");
  const windowsPs = path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0");
  const compiled = spawnSync(path.join(windowsPs, "powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command",
    `Add-Type -Path ${literal(source)} -OutputAssembly ${literal(executable)} -OutputType WindowsApplication`], {
    encoding: "utf8", timeout: 15_000, env: { ...process.env, PSModulePath: path.join(windowsPs, "Modules") },
  });
  assert.equal(compiled.status, 0, compiled.stderr);
  const result = spawnSync(pwsh, ["-NoProfile", "-NonInteractive", "-Command", `
$ErrorActionPreference = 'Stop'
. ${literal(path.join(root, "app/src-tauri/scripts/development-application.ps1"))}
$owned = $null
try {
  $owned = Start-DevelopmentApplication -AppBinary ${literal(executable)} -WorkingDirectory ${literal(fixture)}
  if ($owned.HasExited) { throw 'FIXTURE_NOT_STARTED' }
  'pwsh-launch-passed'
} finally {
  if ($null -ne $owned) { if (-not $owned.HasExited) { $owned.Kill(); $null = $owned.WaitForExit(3000) }; $owned.Dispose() }
}`], { encoding: "utf8", timeout: 15_000, env: { ...process.env, PSModulePath: path.join(path.dirname(pwsh), "Modules") } });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /pwsh-launch-passed/u);
});
