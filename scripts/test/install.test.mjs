/** Exercise the source installer's decisions with simulated tools. Nothing is downloaded, installed or built. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "../..");
const installer = path.join(root, "install.ps1");
const quote = (value) => `'${value.replaceAll("'", "''")}'`;

// Windows PowerShell 5.1 is what people run. ORCHESTRA_TEST_PWSH lets other systems run the same decisions.
const windows = process.platform === "win32";
const shell = windows
  ? path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe")
  : process.env.ORCHESTRA_TEST_PWSH;
const options = { skip: shell === undefined ? "needs Windows PowerShell or ORCHESTRA_TEST_PWSH" : false };

// Every function that touches the computer records its call instead. Tests replace these again where needed.
const simulated = `
. ${quote(installer)}
$script:calls = @()
$script:ready = @{ git = $true; rust = $true; cpp = $true; webview = $true; node = $true }
function Write-Host { }
function Assert-OrchestraPlatform { }
function Update-OrchestraPath { }
function Test-OrchestraCommand { param($Name) switch ($Name) { 'git.exe' { $script:ready.git } 'rustup.exe' { $script:ready.rust } default { $true } } }
function Test-OrchestraCppTools { $script:ready.cpp }
function Test-OrchestraWebView { $script:ready.webview }
function Test-OrchestraNode { $script:ready.node }
function winget.exe {
  $id = $args[[array]::IndexOf($args, '--id') + 1]
  $script:calls += "winget $id"
  $key = @{ 'Git.Git' = 'git'; 'Rustlang.Rustup' = 'rust'; 'Microsoft.VisualStudio.2022.BuildTools' = 'cpp'; 'Microsoft.EdgeWebView2Runtime' = 'webview' }[$id]
  $script:ready[$key] = $true
  $global:LASTEXITCODE = 0
}
function Find-OrchestraVisualStudio { return @() }
function Install-OrchestraNode { $script:calls += 'node'; $script:ready.node = $true }
function git.exe { $script:calls += "git $($args -join ' ')"; $global:LASTEXITCODE = 0 }
function Install-OrchestraRustToolchain { $script:calls += 'toolchain'; return '1.88-x86_64-pc-windows-msvc' }
function Invoke-OrchestraBuild { param($Path, $Toolchain) $script:calls += "build $Toolchain" }
function New-OrchestraShortcut { $script:calls += 'shortcut' }
`;

/** Run one PowerShell body outside any Orchestra Task and return its trimmed output. */
function powershell(body) {
  const env = { ...process.env };
  delete env.ORCHESTRA_AGENT_BRIDGE_URL;
  delete env.ORCHESTRA_AGENT_BRIDGE_TOKEN;
  if (windows) env.PSModulePath = path.join(path.dirname(shell), "Modules");
  const result = spawnSync(shell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", `$ErrorActionPreference = 'Stop'\n${body}`],
    { encoding: "utf8", timeout: 60_000, env });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout.trim();
}

/** Make a disposable folder that is removed when the test ends. */
async function temporary(t) {
  const folder = await mkdtemp(path.join(os.tmpdir(), "orchestra-install-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}

/** Make a folder that looks like an earlier Orchestra download. */
async function checkout(folder) {
  await mkdir(path.join(folder, "scripts"), { recursive: true });
  await mkdir(path.join(folder, ".git"));
  await writeFile(path.join(folder, "scripts", "development-refresh-and-launch.ps1"), "");
}

test("the installer is safe to pipe and pins the repository's Node version", async () => {
  const source = await readFile(installer, "utf8");
  // Windows PowerShell 5.1 reads a file without a BOM in the local code page.
  assert.match(source, /^[\t\r\n\x20-\x7e]*$/u);
  // `exit` would close the window of someone who piped the script to iex.
  assert.doesNotMatch(source, /^\s*exit\b/mu);
  const version = (await readFile(path.join(root, ".nvmrc"), "utf8")).trim();
  assert.ok(source.includes(`Version = '${version}'`), "update the installer's Node version and checksum with .nvmrc");
  assert.ok(source.includes(`https://nodejs.org/dist/v${version}/node-v${version}-win-x64.zip`));
});

test("a new computer gets every missing tool, then the source, build and Start menu entry", options, async (t) => {
  const target = path.join(await temporary(t), "new folder");
  const calls = powershell(`${simulated}
foreach ($key in @($script:ready.Keys)) { $script:ready[$key] = $false }
Install-Orchestra -SourceDirectory ${quote(target)}
$script:calls -join "\`n"`).split(/\r?\n/u);
  assert.deepEqual(calls, [
    "winget Git.Git",
    "winget Rustlang.Rustup",
    "winget Microsoft.VisualStudio.2022.BuildTools",
    "winget Microsoft.EdgeWebView2Runtime",
    "node",
    `git clone --config core.longpaths=true https://github.com/nkgoli/Orchestra-public.git ${target}`,
    "toolchain",
    "build 1.88-x86_64-pc-windows-msvc",
    "shortcut",
  ]);
});

test("running it again installs nothing and fast-forwards a clean main checkout", options, async (t) => {
  const target = await temporary(t);
  await checkout(target);
  const calls = powershell(`${simulated}
function git.exe { $script:calls += "git $($args[2])"; $global:LASTEXITCODE = 0; if ($args[2] -eq 'branch') { 'main' } }
Install-Orchestra -SourceDirectory ${quote(target)}
$script:calls -join ','`);
  assert.equal(calls, "git branch,git status,git pull,toolchain,build 1.88-x86_64-pc-windows-msvc,shortcut");
});

test("local edits and other branches are built without being updated", options, async (t) => {
  const target = await temporary(t);
  await checkout(target);
  for (const [branch, change] of [["main", " M README.md"], ["feature", ""]]) {
    const calls = powershell(`${simulated}
function git.exe {
  $script:calls += "git $($args[2])"; $global:LASTEXITCODE = 0
  if ($args[2] -eq 'branch') { ${quote(branch)} } elseif (${quote(change)}) { ${quote(change)} }
}
Install-Orchestra -SourceDirectory ${quote(target)}
$script:calls -join ','`);
    assert.equal(calls, "git branch,git status,toolchain,build 1.88-x86_64-pc-windows-msvc,shortcut");
  }
});

test("an unrelated folder is refused and left alone", options, async (t) => {
  const target = await temporary(t);
  await writeFile(path.join(target, "mine.txt"), "keep");
  const output = powershell(`${simulated}
try { Install-Orchestra -SourceDirectory ${quote(target)} } catch { $_.Exception.Message }
"calls: $($script:calls.Count)"`);
  assert.match(output, /isn't an Orchestra checkout/u);
  assert.match(output, /calls: 0$/u);
  assert.deepEqual(await readdir(target), ["mine.txt"]);
});

test("a tool that is still missing after its installer stops before the download", options, async (t) => {
  const target = path.join(await temporary(t), "source");
  const output = powershell(`${simulated}
$script:ready.cpp = $false
function winget.exe { $script:calls += 'winget'; $global:LASTEXITCODE = 1602 }
try { Install-Orchestra -SourceDirectory ${quote(target)} } catch { $_.Exception.Message }
$script:calls -join ','`);
  assert.match(output, /C\+\+ build tools.*exit code 1602/u);
  assert.match(output, /winget$/u);
});

test("a blocked Start menu does not turn a finished installation into a failure", options, async (t) => {
  const target = path.join(await temporary(t), "source");
  const output = powershell(`${simulated}
function New-OrchestraShortcut { throw 'blocked' }
Install-Orchestra -SourceDirectory ${quote(target)} 3>&1 | ForEach-Object { "$_" }`);
  assert.match(output, /ready and open.*could not be added to the Start menu/u);
});

test("the private Node copy is verified before it is kept", options, async (t) => {
  const cache = await temporary(t);
  const output = powershell(`${simulated}
. ${quote(installer)}
function Get-OrchestraNodeRelease { [pscustomobject]@{ Version = '1.0.0'; Name = 'node-test'; Url = 'https://example.invalid/'; Sha256 = $script:expected } }
function Join-Path { param($Path, $ChildPath)
  if ($ChildPath -like 'OrchestraDevelopmentCache*') { return ${quote(cache)} }
  Microsoft.PowerShell.Management\\Join-Path $Path $ChildPath }
function Invoke-WebRequest { param($Uri, $OutFile, [switch] $UseBasicParsing) [IO.File]::WriteAllText($OutFile, 'archive') }
function Expand-OrchestraArchive { param($Archive, $Destination)
  $folder = New-Item -ItemType Directory -Path (Join-Path $Destination 'node-test')
  [IO.File]::WriteAllText((Join-Path $folder.FullName 'node.exe'), 'node') }
$script:expected = 'wrong'
try { Install-OrchestraNode } catch { $_.Exception.Message }
"left: $(@(Get-ChildItem -LiteralPath ${quote(cache)} -Force).Count)"
$sha = [Security.Cryptography.SHA256]::Create()
$script:expected = -join ($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes('archive')) | ForEach-Object { $_.ToString('x2') })
Install-OrchestraNode
"left: $(@(Get-ChildItem -LiteralPath ${quote(cache)} -Force).Name -join ',')"
"first on PATH: $(($env:Path -split ';')[0])"`);
  assert.match(output, /did not match its published checksum/u);
  assert.match(output, /left: 0\r?\nleft: node-test/u);
  assert.ok(output.endsWith(`first on PATH: ${path.join(cache, "node-test")}`), output);
});

test("piping the script reports an error without changing or closing the caller's window", options, () => {
  // The marker makes every computer refuse before anything is detected or installed.
  const output = powershell(`
$ErrorActionPreference = 'Continue'
$env:ORCHESTRA_AGENT_BRIDGE_URL = 'http://127.0.0.1:1'
$before = $env:Path
try { Get-Content -Raw -LiteralPath ${quote(installer)} | Invoke-Expression } catch { $_.Exception.Message }
"preference: $ErrorActionPreference; path kept: $($before -ceq $env:Path)"`);
  assert.match(output, windows ? /outside Orchestra/u : /Orchestra needs x64 Windows/u);
  assert.match(output, /preference: Continue; path kept: True$/u);
});
