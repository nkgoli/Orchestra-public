// Exercises the development reset plan against bounded Orchestra-owned state while preserving project source files.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

const repo = resolve(import.meta.dirname, "..", "..");
const scriptPath = join(repo, "reset-orchestra-development.ps1");

test("P4-87: reset plan is scoped, build-first, and explicit about data loss", async () => {
  const result = spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      scriptPath,
      "-PlanOnly",
    ],
    { cwd: repo, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout);

  assert.equal(plan.product, "Orchestra Development");
  assert.equal(plan.buildBeforeReset, true);
  assert.deepEqual(plan.stoppedProcessNames, [
    "orchestra-app.exe",
    "orchestra-sidecar.exe",
  ]);
  assert.deepEqual(plan.uninstallDisplayNames, ["Orchestra Development"]);
  assert.equal(plan.preserveProjectData, false);
  // ADR-329: the Development package layout is registered, not installed from an NSIS setup.
  assert.equal(plan.install, "registerPackageLayout");
  assert.equal(plan.packageName, "Orchestra.Desktop.Development");
  assert.match(plan.packageLayout, /\\target\\release\\msix\\development$/u);
  // The app runs from a registered copy, so the next build never writes over its files.
  assert.match(plan.installedPackageLayout, /\\Orchestra Development$/u);
  assert.equal(plan.launch, true);
  assert.equal(plan.launchWorkingDirectory, repo);
  assert.ok(
    plan.purgePaths.every((path) => /\\(\.orchestra|Orchestra|provider-traces|com\.orchestra\.desktop\.development)$/u.test(path)),
  );
  assert.ok(plan.purgePaths.some((path) => /\\\.orchestra$/u.test(path)));
  assert.ok(plan.purgePaths.some((path) => /\\provider-traces$/u.test(path)));
  assert.match(plan.readinessFile, /\\\.orchestra\\rendezvous\.json$/u);
});

test("P4-87: KeepProjectData excludes the event-store root from deletion", () => {
  const result = spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      scriptPath,
      "-PlanOnly",
      "-KeepProjectData",
    ],
    { cwd: repo, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout);

  assert.equal(plan.preserveProjectData, true);
  assert.equal(
    plan.purgePaths.some((path) => /\\(\.orchestra|Orchestra)$/u.test(path)),
    false,
  );
  assert.equal(
    plan.purgePaths.some((path) => /\\provider-traces$/u.test(path)),
    true,
  );
});

test("P4-87: destructive implementation has no broad process or shell escape hatch", async () => {
  const source = await readFile(scriptPath, "utf8");
  const build = source.indexOf('npm.cmd run tauri:build:development');
  const stop = source.lastIndexOf("Stop-OrchestraProcesses");
  const install = source.lastIndexOf('Write-Host "Registering the Orchestra Development package');
  const launch = source.lastIndexOf("Start-Process -FilePath $application");

  assert.ok(build >= 0 && build < stop, "the package must build before stop/uninstall");
  assert.ok(stop < install && install < launch, "reset order must be stop → install → launch");
  assert.doesNotMatch(source, /Invoke-Expression|iex\s/u);
  assert.doesNotMatch(source, /Stop-Process\s+.*(?:node|codex|claude|cargo)/iu);
  assert.doesNotMatch(source, /Remove-Item\s+[^\\r\\n]*(?:\$env:LOCALAPPDATA|~|\\\*)/iu);
  assert.match(source, /CmdletBinding\(SupportsShouldProcess = \$true/u);
  assert.match(source, /AllowedRelativePaths/u);
  assert.match(source, /PSObject\.Properties\["DisplayName"\]/u);
  // ADR-329: only the Development package identity is removed and registered.
  assert.match(source, /Get-AppxPackage -Name \$script:DevelopmentPackageName/u);
  assert.match(source, /Remove-AppxPackage -Package \$package\.PackageFullName/u);
  assert.match(source, /Add-AppxPackage -Register \$packageManifest/u);
  assert.match(source, /-Path \$dataRoot `\s*-Parent \$userProfile `\s*-AllowedRelativePaths @\("\.orchestra"\)/u);
  assert.match(source, /127\.0\.0\.1:\$port\/handshake/u);
  assert.match(source, /"x-orchestra-session" = \$sessionToken/u);
  assert.match(
    source,
    /Start-Process -FilePath \$application -WorkingDirectory \$repoRoot/u,
  );
  assert.doesNotMatch(source, /-WorkingDirectory [^\r\n]*System32/iu);
});
