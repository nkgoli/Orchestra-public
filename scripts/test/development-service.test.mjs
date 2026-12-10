/** Exercise the real PowerShell lifecycle helper with deterministic process/HTTP doubles. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import test from "node:test";
const root = path.resolve(import.meta.dirname, "../..");
const quote = value => "'" + value.replaceAll("'", "''") + "'";
test("P10DEVSERVICEROOT-01/FR-RUNTIME-005: discovery follows deferred data moves and readiness rechecks the root", { skip: process.platform !== "win32" }, async (t) => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), "orchestra-service-root-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const target = path.join(fixture, "new-root");
  const legacy = path.join(fixture, "legacy-root");
  await mkdir(legacy);
  const psRoot = path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0");
  const result = spawnSync(path.join(psRoot, "powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", `
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. ${quote(path.join(root, "app/src-tauri/scripts/development-service.ps1"))}
$target = ${quote(target)}
$legacy = ${quote(legacy)}
if ((Get-DevelopmentDataRoot -TargetRoot $target -LegacyRoot $legacy) -ne $legacy) { throw 'Deferred legacy data must stay discoverable' }
$legacyItem = Get-Item -LiteralPath $legacy
$legacyItem.Attributes = $legacyItem.Attributes -bor [IO.FileAttributes]::Hidden
if ((Get-DevelopmentDataRoot -TargetRoot $target -LegacyRoot $legacy) -ne $legacy) { throw 'A hidden real legacy directory must remain discoverable' }
$legacyItem.Attributes = $legacyItem.Attributes -band (-bnot [IO.FileAttributes]::Hidden)
if ((Get-DevelopmentDataRoot -TargetRoot $target -LegacyRoot ($legacy + '-missing')) -ne $target) { throw 'Fresh installation must choose the target' }
$legacyFile = Join-Path ${quote(fixture)} 'legacy-file'
Set-Content -LiteralPath $legacyFile -Value 'fixture'
if ((Get-DevelopmentDataRoot -TargetRoot $target -LegacyRoot $legacyFile) -ne $target) { throw 'A legacy file cannot replace the target root' }
$link = Join-Path ${quote(fixture)} 'legacy-link'
$null = New-Item -ItemType Junction -Path $link -Target $legacy
if ((Get-DevelopmentDataRoot -TargetRoot $target -LegacyRoot $link) -ne $target) { throw 'A legacy link cannot replace the target root' }
$resolver = (Get-Item Function:Get-DevelopmentDataRoot).ScriptBlock
$script:roots = @()
$script:explicitRoot = $null
$process = [pscustomobject]@{ Id = 12 }
$process | Add-Member ScriptMethod Dispose { }
$script:fixtureService = [pscustomobject]@{ Process = $process; InstanceId = 'new-instance'; Digest = 'expected'; GracefulStop = $true }
function Get-FileHash { param($LiteralPath, $Algorithm) return @{ Hash = 'expected' } }
function Start-Sleep { param($Milliseconds) if ($Milliseconds -ne 500) { throw 'Unexpected polling interval' } }
function Get-DevelopmentService {
 param($DataRoot, $MissingListenerWaitSeconds)
 if ($script:explicitRoot) {
   if ($DataRoot -ne $script:explicitRoot) { throw 'Explicit root must stay exact' }
   return $script:fixtureService
 }
 if ($DataRoot) { throw 'Automatic readiness must not freeze a root before migration' }
 $resolved = & $resolver -TargetRoot $target -LegacyRoot $legacy
 $script:roots += $resolved
 if ($resolved -eq $legacy) { $null = New-Item -ItemType Directory -Path $target; return $null }
 return $script:fixtureService
}
Wait-DevelopmentService -ExpectedBinary 'fixture' -PreviousInstanceId 'old-instance' -TimeoutSeconds 1
if ($script:roots.Count -ne 2 -or $script:roots[0] -ne $legacy -or $script:roots[1] -ne $target) { throw 'Readiness must follow migration to the new root' }
if ((& $resolver -TargetRoot $target -LegacyRoot $legacy) -ne $target) { throw 'Existing target must always win' }
$script:explicitRoot = $legacy
Wait-DevelopmentService -ExpectedBinary 'fixture' -PreviousInstanceId 'old-instance' -DataRoot $legacy
`], { encoding: "utf8", timeout: 30_000, env: { ...process.env, PSModulePath: path.join(psRoot, "Modules") } });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("P10SERVICEREFRESH-03: missing listeners distinguish exited, stalled, and inaccessible services", { skip: process.platform !== "win32" }, async (t) => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), "orchestra-service-discovery-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  await mkdir(path.join(fixture, "install"));
  await writeFile(path.join(fixture, "rendezvous.json"), JSON.stringify({ pid: 12, port: 1234, sessionToken: "fixture-".repeat(8), instanceId: "current" }));
  await writeFile(path.join(fixture, "install/current.json"), JSON.stringify({ trustMode: "development", helperRelativePath: "helper.exe", helperSha256: "sha256:expected" }));
  const psRoot = path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0");
  const result = spawnSync(path.join(psRoot, "powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", `
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. ${quote(path.join(root, "app/src-tauri/scripts/development-service.ps1"))}
$script:exited = $true
$script:disposed = 0
$script:waits = 0
$script:mode = 'missing'
$process = [pscustomobject]@{ Id = 12; Handle = 1; Path = ${quote(path.join(fixture, "install/helper.exe"))} }
$process | Add-Member ScriptMethod WaitForExit { param($timeout) $script:waits++; if ($timeout -ne 0) { throw 'Unexpected wait' }; return $script:exited }
$process | Add-Member ScriptMethod Dispose { $script:disposed++ }
$process | Add-Member ScriptMethod Kill { throw 'Must never kill' }
function Get-Process { param($Id, $ErrorAction) return $process }
function Get-FileHash { param($LiteralPath, $Algorithm) return @{ Hash = 'expected' } }
function Invoke-RestMethod { throw 'Must never contact an unverified listener' }
function Get-NetTCPConnection {
 [CmdletBinding()] param($LocalPort, $State)
 if ($script:mode -eq 'empty') { return }
 if ($script:mode -eq 'wrong') { return @{ OwningProcess = 99; LocalAddress = '127.0.0.1' } }
 $id = if ($script:mode -eq 'denied') { 'CimAccessDenied' } else { 'CmdletizationQuery_NotFound' }
 $errorRecord = New-Object System.Management.Automation.ErrorRecord ([Exception]::new('fixture failure')), $id, ([System.Management.Automation.ErrorCategory]::ObjectNotFound), $null
 $PSCmdlet.ThrowTerminatingError($errorRecord)
}
function Read-Service { Get-DevelopmentService -DataRoot ${quote(fixture)} -MissingListenerWaitSeconds 0 }
if ($null -ne (Read-Service) -or $script:disposed -ne 1) { throw 'Exited service must release its handle and be absent' }
$script:mode = 'empty'
if ($null -ne (Read-Service)) { throw 'An empty listener list must also be handled' }
$script:exited = $false
$script:mode = 'missing'
$failed = $false
try { Read-Service } catch { if ($_.Exception.Message -notmatch 'still running without a listener') { throw }; $failed = $true }
if (-not $failed) { throw 'Must report a live service, not pretend it exited' }
$waitsBefore = $script:waits
foreach ($mode in @('denied', 'wrong')) {
 $script:mode = $mode
 $failed = $false
 try { Read-Service } catch {
   if ($mode -eq 'denied' -and $_.FullyQualifiedErrorId -notlike 'CimAccessDenied*') { throw }
   if ($mode -eq 'wrong' -and $_.Exception.Message -notmatch 'listener does not match') { throw }
   $failed = $true
 }
 if (-not $failed) { throw 'Must preserve listener verification errors' }
}
if ($script:waits -ne $waitsBefore -or $script:disposed -ne 5) { throw 'Errors must release handles without entering the absent-listener wait' }
`], { encoding: "utf8", timeout: 30_000, env: { ...process.env, PSModulePath: path.join(psRoot, "Modules") } });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
test("P10SERVICEREFRESH-01/NFR-REL-001: stop receipts and running digest govern refresh", { skip: process.platform !== "win32" }, () => {
  const psRoot = path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0");
  const result = spawnSync(path.join(psRoot, "powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", `
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. ${quote(path.join(root, "app/src-tauri/scripts/development-service.ps1"))}
$script:kills = 0
$script:posts = 0
$script:wait = $true
$script:badReceipt = $false
$process = [pscustomobject]@{ Id = 12; HasExited = $false; ExitCode = 0 }
$process | Add-Member ScriptMethod Kill { $script:kills++ }
$process | Add-Member ScriptMethod WaitForExit { param($timeout) return $script:wait }
$process | Add-Member ScriptMethod Dispose { }
$service = [pscustomobject]@{ Process = $process; InstanceId = 'current'; Uri = 'http://127.0.0.1:1234'; Headers = @{ 'X-Orchestra-Session' = 'secret' }; GracefulStop = $true; Digest = 'expected' }
function Invoke-RestMethod {
 param($Method, $Uri, $Headers, $Body, $ContentType, $TimeoutSec, $MaximumRedirection)
 $script:posts++
 if (($Body | ConvertFrom-Json).instanceId -ne 'current' -or -not $Headers['Idempotency-Key']) { throw 'Missing authority fence' }
 return @{ instanceId = $(if ($script:badReceipt) { 'old' } else { 'current' }); status = 'stopping' }
}
function Refused([scriptblock] $action, [string] $pattern) {
 $failed = $false
 try { & $action } catch { if ($_.Exception.Message -notmatch $pattern) { throw }; $failed = $true }
 if (-not $failed) { throw 'Expected refusal' }
}
Stop-DevelopmentService -Service $null
Stop-DevelopmentService -Service $service
if ($script:posts -ne 1 -or $script:kills -ne 0) { throw 'Graceful shutdown must not kill' }
$script:badReceipt = $true
Refused { Stop-DevelopmentService -Service $service } 'receipt'
$script:badReceipt = $false
$script:wait = $false
Refused { Stop-DevelopmentService -Service $service -StopLegacyService -TimeoutSeconds 1 } 'timed out'
if ($script:kills -ne 0) { throw 'Timeout must not invoke legacy fallback' }
$script:wait = $true
$service.GracefulStop = $false
Refused { Stop-DevelopmentService -Service $service } 'StopLegacyService'
Stop-DevelopmentService -Service $service -StopLegacyService
if ($script:kills -ne 1) { throw 'Explicit legacy option must stop only the addressed process' }
$service.GracefulStop = $true
function Get-FileHash { param($LiteralPath, $Algorithm) return @{ Hash = 'expected' } }
$script:fixtureService = $service
function Get-DevelopmentService { param($DataRoot) return $script:fixtureService }
Wait-DevelopmentService -ExpectedBinary 'fixture' -PreviousInstanceId 'old'
Refused { Wait-DevelopmentService -ExpectedBinary 'fixture' -PreviousInstanceId 'current' } 'old or different'
$service.Digest = 'wrong'
Refused { Wait-DevelopmentService -ExpectedBinary 'fixture' -PreviousInstanceId 'old' } 'old or different'
`], { encoding: "utf8", timeout: 30_000, env: { ...process.env, PSModulePath: path.join(psRoot, "Modules") } });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr, /secret/u);
});
