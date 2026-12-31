/** Exercise portable setup with real ZIPs and shortcuts under a temporary root, without changing the user's Windows installation. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
test("portable setup verifies releases, skips current bytes, upgrades and uninstalls offline", { skip: process.platform !== "win32" }, async () => {
  const temp = await mkdtemp(path.join(tmpdir(), "Orchestra portable test "));
  try {
    const script = String.raw`
$ErrorActionPreference = 'Stop'
. .\scripts\install-portable.ps1
$base = $env:ORCHESTRA_PORTABLE_TEST_ROOT
$root = Join-Path $base 'app'
$programs = [IO.Directory]::CreateDirectory((Join-Path $base 'Start Menu')).FullName
$fixture = [IO.Directory]::CreateDirectory((Join-Path $base 'files')).FullName
[void][IO.Directory]::CreateDirectory((Join-Path $fixture 'setup'))
[void][IO.Directory]::CreateDirectory((Join-Path $fixture 'runtime-packs'))
foreach ($file in 'orchestra-app.exe','orchestra-sidecar.exe','orchestra-runner.exe','orchestra-preview-node.exe','orchestra-agent-node.exe','agent-runtime-manifest.json','runtime-packs\agent-core.pack.gz','runtime-packs\managed-mcp.pack.gz','setup\Install-Orchestra.ps1','setup\Uninstall-Orchestra.ps1','setup\development-service.ps1') {
    [IO.File]::WriteAllText((Join-Path $fixture $file), $file)
}
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = Join-Path $base 'one.zip'
[IO.Compression.ZipFile]::CreateFromDirectory($fixture, $zip)
$script:tag = 'portable-v0.0.1.1'
$script:hash = (Get-FileHash -LiteralPath $zip).Hash.ToLowerInvariant()
function Invoke-RestMethod {
    $name = 'Orchestra-windows-x64.zip'
    return @{ tag_name = $script:tag; assets = @(@{name=$name;digest="sha256:$script:hash";browser_download_url="https://github.com/nkgoli/Orchestra-public/releases/download/$script:tag/$name"}) }
}
function Initialize-OrchestraPortableRuntime {}
$argsForSetup = @{ Root=$root; Programs=$programs; ArchivePath=$zip; NoLaunch=$true }
$script:hash = ('0' * 64)
try { Invoke-OrchestraPortableSetup @argsForSetup; throw 'Accepted a corrupt ZIP' }
catch { if ($_.Exception.Message -notlike '*ZIP does not match*') { throw } }
if (@(Get-ChildItem -LiteralPath $programs).Count -or @(Get-ChildItem -LiteralPath $root -Directory).Count) { throw 'Failed install left an active version' }
$script:hash = (Get-FileHash -LiteralPath $zip).Hash.ToLowerInvariant()
Invoke-OrchestraPortableSetup @argsForSetup
$link = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $programs 'Orchestra Portable.lnk'))
if (-not (Test-Path -LiteralPath $link.TargetPath) -or $link.TargetPath -notlike '*portable-v0.0.1.1-*') { throw 'First shortcut missing' }
$argsForSetup.ArchivePath = Join-Path $base 'absent.zip'
Invoke-OrchestraPortableSetup @argsForSetup
$script:tag = 'portable-v0.0.1.2'
$argsForSetup.ArchivePath = $zip
Invoke-OrchestraPortableSetup @argsForSetup
$link = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $programs 'Orchestra Portable.lnk'))
if ($link.TargetPath -notlike '*portable-v0.0.1.2-*') { throw 'Upgrade did not switch the app' }
$script:busy = $true
$serviceMock = @(
    'function Get-DevelopmentService { param($DataRoot) [pscustomobject]@{ Digest="abcd"; Busy=$script:busy; GracefulStop=$true; Process=[IO.MemoryStream]::new() } }'
    'function Stop-DevelopmentService { param($Service) $script:stopped = $true }'
) -join [Environment]::NewLine
foreach ($version in Get-ChildItem -LiteralPath $root -Directory) { [IO.File]::WriteAllText((Join-Path $version.FullName 'setup\development-service.ps1'), $serviceMock) }
$data = Join-Path $env:USERPROFILE '.orchestra'
[void][IO.Directory]::CreateDirectory((Join-Path $data 'install'))
[IO.File]::WriteAllText((Join-Path $data 'rendezvous.json'), '{}')
$receiptPath = Join-Path $data 'install\development-launch.json'
$receipt = @{ descriptor=@{helperSha256='sha256:abcd'}; files=@(@{path=(Join-Path $base 'another-source\orchestra-sidecar.exe')}) }
[IO.File]::WriteAllText($receiptPath, ($receipt | ConvertTo-Json -Depth 5))
Stop-OrchestraPortableService $root $data
if ($script:stopped) { throw 'Stopped another installation' }
$receipt.files[0].path = '\\?\' + (Join-Path (Split-Path -LiteralPath $link.TargetPath) 'orchestra-sidecar.exe')
[IO.File]::WriteAllText($receiptPath, ($receipt | ConvertTo-Json -Depth 5))
try { Invoke-OrchestraPortableSetup -Root $root -Programs $programs -Uninstall; throw 'Removed a busy service' }
catch { if ($_.Exception.Message -notlike '*Finish active Orchestra work*') { throw } }
if (-not (Test-Path -LiteralPath $link.TargetPath)) { throw 'Busy uninstall changed the installation' }
$script:busy = $false
function Invoke-RestMethod { throw 'Uninstall went online' }
Invoke-OrchestraPortableSetup -Root $root -Programs $programs -Uninstall
Invoke-OrchestraPortableSetup -Root $root -Programs $programs -Uninstall
if (-not $script:stopped -or -not (Test-Path -LiteralPath $receiptPath)) { throw 'Offline uninstall did not stop its service and preserve data' }
if ((Test-Path -LiteralPath $root) -or @(Get-ChildItem -LiteralPath $programs).Count) { throw 'Uninstall left portable files' }
[void][IO.Directory]::CreateDirectory($root)
try { Invoke-OrchestraPortableSetup -Root $root -Programs $programs -Uninstall; throw 'Removed an unrelated directory' }
catch { if ($_.Exception.Message -notlike '*not an Orchestra portable installation*') { throw } }
exit 0
`;
    const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
      cwd: repositoryRoot, env: { ...process.env, USERPROFILE: temp, PSModulePath: path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/Modules"), ORCHESTRA_PORTABLE_TEST_ROOT: temp }, encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(result.stdout, /up to date/);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
