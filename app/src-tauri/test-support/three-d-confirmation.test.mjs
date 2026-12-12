/** Exercise the native consent controls and private broker protocol offline. Never invoke a provider. */
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const windows = { skip: process.platform !== "win32" };
const broker = join(import.meta.dirname, "../mcp");
const checkControls = String.raw`$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$tokens = $null
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path (Get-Location) 'request-fal-asset.ps1'),[ref]$tokens,[ref]$errors)
if ($errors.Count) { throw $errors[0] }
# Evaluate only the constructor. Neither ShowDialog nor the network section is run.
$factory = $ast.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq "New-AssetPrompt"}, $true)
. ([scriptblock]::Create($factory.Extent.Text))
$form = New-AssetPrompt "Synthetic asset" ([guid]::NewGuid().ToString())
try {
    $pay = $form.Controls['Pay']
    $key = $form.Controls['Key']
    $check = $form.Controls['Consent']
    if (!$pay -or !$key.UseSystemPasswordChar -or $key.Text -or $pay.Enabled -or $check.Checked -or $form.AcceptButton) { throw 'Consent defaults' }
    if ($form.CancelButton.DialogResult -ne 'Cancel' -or !($form.Controls | Where-Object {$_.Text -eq "Synthetic asset" -and $_.ReadOnly})) { throw 'Missing safe cancel or preview' }
    $check.Checked = $true
    if ($pay.Enabled) { throw 'Key required' }
    $check.Checked = $false
    $key.Text = 'fixture'
    if ($pay.Enabled) { throw 'Key does not grant consent' }
    $check.Checked = $true
    if (!$pay.Enabled) { throw 'Explicit consent not detected' }
    $check.Checked = $false
    if ($pay.Enabled) { throw 'Consent revocation' }
} finally { $form.Dispose() }
`;

test("native approval defaults to refusal, shows the exact prompt and requires both consent and a masked key", windows, () => {
  execFileSync(join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-STA", "-Command", checkControls],
    { cwd: broker, windowsHide: true, timeout: 20_000, stdio: "pipe" });
});

test("native broker requires the matching acknowledgment and fails closed on incomplete consent", windows, async t => {
  const dir = await mkdtemp(join(tmpdir(), "orchestra-approval-test-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const target = join(dir, "approve-fal.mjs");
  await copyFile(join(broker, "approve-fal.mjs"), target);
  const { approveAsset } = await import(pathToFileURL(target).href);
  // Only the fixture is launched. It has no credentials, HTTP client or production payment logic.
  await writeFile(join(dir, "request-fal-asset.ps1"), String.raw`$packet = [Console]::ReadLine() | ConvertFrom-Json
if ($packet.prompt -eq 'decline') { [Console]::WriteLine('declined'); exit 0 }
if ($packet.prompt -eq 'broken') { [Console]::WriteLine('partial'); exit 0 }
[Console]::WriteLine('approved')
[Console]::Out.Flush()
if ([Console]::ReadLine() -cne ('submit ' + $packet.requestId)) { exit 1 }
[Console]::WriteLine('https://fixture.invalid/result')
`);
  const stages = [];
  const start = prompt => approveAsset({ prompt, requestId: randomUUID() },
    { signal: AbortSignal.timeout(15_000), progress: stage => stages.push(stage) });
  await assert.rejects(start("decline"), /THREE_D_APPROVAL_DECLINED/u);
  await assert.rejects(start("broken"), /THREE_D_APPROVAL_UNAVAILABLE/u);
  assert.deepEqual(stages, []);
  assert.equal(await start("handshake"), "https://fixture.invalid/result");
  assert.deepEqual(stages, ["submitting"]);
});
