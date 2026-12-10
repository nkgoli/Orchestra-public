#Requires -Version 5.1

<#
.SYNOPSIS
Builds, removes, and freshly installs Orchestra Development.

.DESCRIPTION
This development-only recovery workflow is intentionally scoped to Orchestra:

1. build the Development MSIX package layout before changing the installed app (ADR-329);
2. stop only orchestra-app.exe and orchestra-sidecar.exe process trees;
3. remove the registered Orchestra Development package and any older NSIS or MSI
   Development installation;
4. remove Development cache state and, unless -KeepProjectData is used, permanently remove
   %USERPROFILE%\.orchestra and a pre-ADR-329 %LOCALAPPDATA%\Orchestra after an explicit
   confirmation;
5. copy the new package layout to %LOCALAPPDATA%\Orchestra Development, so a later build never
   writes over a running app, and register it there for the current user, which needs Windows
   Developer Mode;
6. launch it with this repository as its explicit working directory; and
7. wait for the freshly started sidecar rendezvous.

It does not uninstall or kill Node, Rust, MSVC, Codex, Claude, Git, WebView2, or unrelated
processes. It never removes the repository or directories outside its closed allowlist.

Requirement refs: NFR-SUP-001, NFR-REL-003; ADR-021/027/031/329.

.EXAMPLE
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\reset-orchestra-development.ps1

.EXAMPLE
.\reset-orchestra-development.ps1 -KeepProjectData

.EXAMPLE
.\reset-orchestra-development.ps1 -KeepProjectData -Force

.EXAMPLE
.\reset-orchestra-development.ps1 -PlanOnly
#>

[CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = "High")]
param(
    [switch] $KeepProjectData,
    [switch] $SkipBuild,
    [switch] $NoLaunch,
    [switch] $PlanOnly,
    [switch] $Force,
    [switch] $DisableRuntimeCapture
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

$script:ProductNames = @("Orchestra Development")
$script:ProcessNames = @("orchestra-app.exe", "orchestra-sidecar.exe")
$script:AllowedUninstallerNames = @("uninstall.exe", "uninstaller.exe")
$script:DevelopmentPackageName = "Orchestra.Desktop.Development"


function Resolve-RequiredDirectory {
    param(
        [Parameter(Mandatory = $true)]
        [string] $Path,
        [Parameter(Mandatory = $true)]
        [string] $Label
    )

    if ([string]::IsNullOrWhiteSpace($Path)) {
        throw "$Label is unavailable."
    }
    $resolved = [IO.Path]::GetFullPath($Path)
    if (-not [IO.Path]::IsPathRooted($resolved)) {
        throw "$Label did not resolve to an absolute path."
    }
    return $resolved.TrimEnd([IO.Path]::DirectorySeparatorChar)
}


function Assert-ExactChildPath {
    param(
        [Parameter(Mandatory = $true)]
        [string] $Candidate,
        [Parameter(Mandatory = $true)]
        [string] $Parent,
        [Parameter(Mandatory = $true)]
        [string[]] $AllowedRelativePaths
    )

    $candidatePath = [IO.Path]::GetFullPath($Candidate)
    $parentPath = (Resolve-RequiredDirectory -Path $Parent -Label "Allowed parent")
    foreach ($relative in $AllowedRelativePaths) {
        $allowed = [IO.Path]::GetFullPath((Join-Path $parentPath $relative))
        if ($candidatePath.Equals($allowed, [StringComparison]::OrdinalIgnoreCase)) {
            return $candidatePath
        }
    }
    throw "Refusing unexpected Orchestra path: $candidatePath"
}


function Get-UninstallEntries {
    $registryPaths = @(
        "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*",
        "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*",
        "HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*"
    )
    return @(
        Get-ItemProperty -Path $registryPaths -ErrorAction SilentlyContinue |
            Where-Object {
                $displayNameProperty = $_.PSObject.Properties["DisplayName"]
                $null -ne $displayNameProperty -and
                    $script:ProductNames -contains [string]$displayNameProperty.Value
            }
    )
}


function Get-QuotedExecutable {
    param(
        [Parameter(Mandatory = $true)]
        [string] $Command
    )

    $trimmed = $Command.Trim()
    if ($trimmed -match '^"([^"]+\.exe)"(?:\s|$)') {
        return $Matches[1]
    }
    if ($trimmed -match '^([^\s]+\.exe)(?:\s|$)') {
        return $Matches[1]
    }
    return $null
}


function Get-EntryValue {
    param(
        [Parameter(Mandatory = $true)]
        [object] $Entry,
        [Parameter(Mandatory = $true)]
        [string] $Name
    )

    $property = $Entry.PSObject.Properties[$Name]
    if ($null -eq $property -or $null -eq $property.Value) {
        return ""
    }
    return [string]$property.Value
}


function Invoke-CheckedProcess {
    param(
        [Parameter(Mandatory = $true)]
        [string] $FilePath,
        [string[]] $ArgumentList = @(),
        [int[]] $AllowedExitCodes = @(0)
    )

    $process = Start-Process `
        -FilePath $FilePath `
        -ArgumentList $ArgumentList `
        -Wait `
        -PassThru `
        -WindowStyle Hidden
    if ($AllowedExitCodes -notcontains $process.ExitCode) {
        throw "$([IO.Path]::GetFileName($FilePath)) failed with exit code $($process.ExitCode)."
    }
    return $process.ExitCode
}


function Stop-OrchestraProcesses {
    $taskkill = Join-Path $env:SystemRoot "System32\taskkill.exe"
    $processes = @(
        Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
            Where-Object { $script:ProcessNames -contains $_.Name } |
            Sort-Object @{
                Expression = {
                    if ($_.Name -eq "orchestra-sidecar.exe") { 0 } else { 1 }
                }
            }
    )
    foreach ($process in $processes) {
        Write-Host "Stopping $($process.Name) process tree (PID $($process.ProcessId))..."
        & $taskkill /PID ([string]$process.ProcessId) /T /F | Out-Null
        if ($LASTEXITCODE -notin @(0, 128)) {
            throw "Could not stop $($process.Name) (PID $($process.ProcessId))."
        }
    }
}


function Invoke-OrchestraUninstall {
    param(
        [Parameter(Mandatory = $true)]
        [object] $Entry,
        [Parameter(Mandatory = $true)]
        [string[]] $AllowedInstallRoots
    )

    $productCode = $null
    $registryKey = Get-EntryValue -Entry $Entry -Name "PSChildName"
    $uninstallString = Get-EntryValue -Entry $Entry -Name "UninstallString"
    if ($registryKey -match '^\{[0-9A-Fa-f-]{36}\}$') {
        $productCode = $registryKey
    }
    elseif ($uninstallString -match '\{[0-9A-Fa-f-]{36}\}') {
        $productCode = $Matches[0]
    }

    if ($null -ne $productCode) {
        Write-Host "Uninstalling $($Entry.DisplayName) MSI..."
        Invoke-CheckedProcess `
            -FilePath (Join-Path $env:SystemRoot "System32\msiexec.exe") `
            -ArgumentList @("/x", $productCode, "/qn", "/norestart") `
            -AllowedExitCodes @(0, 1605, 3010) | Out-Null
        return
    }

    $quietUninstall = Get-EntryValue -Entry $Entry -Name "QuietUninstallString"
    $uninstallCommand = if (-not [string]::IsNullOrWhiteSpace($quietUninstall)) {
        $quietUninstall
    }
    else {
        $uninstallString
    }
    $uninstaller = Get-QuotedExecutable -Command $uninstallCommand
    if ($null -eq $uninstaller -or -not (Test-Path -LiteralPath $uninstaller -PathType Leaf)) {
        throw "The registered Orchestra uninstaller is missing."
    }
    $uninstallerPath = [IO.Path]::GetFullPath($uninstaller)
    $isAllowed = $false
    foreach ($root in $AllowedInstallRoots) {
        $prefix = (Resolve-RequiredDirectory -Path $root -Label "Install root") +
            [IO.Path]::DirectorySeparatorChar
        if ($uninstallerPath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
            $isAllowed = $true
            break
        }
    }
    if (
        -not $isAllowed -or
        $script:AllowedUninstallerNames -notcontains [IO.Path]::GetFileName($uninstallerPath)
    ) {
        throw "Refusing unexpected registered uninstaller: $uninstallerPath"
    }

    Write-Host "Uninstalling $($Entry.DisplayName)..."
    Invoke-CheckedProcess `
        -FilePath $uninstallerPath `
        -ArgumentList @("/S") `
        -AllowedExitCodes @(0, 3010) | Out-Null
}


function Remove-ExactDirectory {
    param(
        [Parameter(Mandatory = $true)]
        [string] $Path,
        [Parameter(Mandatory = $true)]
        [string] $Parent,
        [Parameter(Mandatory = $true)]
        [string[]] $AllowedRelativePaths
    )

    $target = Assert-ExactChildPath `
        -Candidate $Path `
        -Parent $Parent `
        -AllowedRelativePaths $AllowedRelativePaths
    if (Test-Path -LiteralPath $target) {
        Write-Host "Removing $target"
        Remove-Item -LiteralPath $target -Recurse -Force
    }
}


function Wait-OrchestraSidecar {
    param(
        [Parameter(Mandatory = $true)]
        [string] $RendezvousPath,
        [int] $TimeoutSeconds = 120
    )

    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    do {
        if (Test-Path -LiteralPath $RendezvousPath -PathType Leaf) {
            try {
                $record = Get-Content -LiteralPath $RendezvousPath -Raw |
                    ConvertFrom-Json
                $port = [int](Get-EntryValue -Entry $record -Name "port")
                $processId = [int](Get-EntryValue -Entry $record -Name "pid")
                $sessionToken = Get-EntryValue -Entry $record -Name "sessionToken"
                $instanceId = Get-EntryValue -Entry $record -Name "instanceId"
                if (
                    $port -ge 1024 -and
                    $processId -gt 0 -and
                    -not [string]::IsNullOrWhiteSpace($sessionToken) -and
                    -not [string]::IsNullOrWhiteSpace($instanceId) -and
                    $null -ne (Get-Process -Id $processId -ErrorAction SilentlyContinue)
                ) {
                    $handshake = Invoke-WebRequest `
                        -Uri "http://127.0.0.1:$port/handshake" `
                        -Headers @{ "x-orchestra-session" = $sessionToken } `
                        -UseBasicParsing `
                        -TimeoutSec 2
                    $handshakeBody = $handshake.Content | ConvertFrom-Json
                    if (
                        $handshake.StatusCode -eq 200 -and
                        (Get-EntryValue -Entry $handshakeBody -Name "instanceId") -eq
                            $instanceId
                    ) {
                        return
                    }
                }
            }
            catch {
                # The sidecar promotes the rendezvous atomically. A transient parse or
                # process race is retried until the bounded deadline.
            }
        }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $deadline)

    throw "Orchestra launched, but its local sidecar did not become ready within $TimeoutSeconds seconds."
}

if ($env:OS -ne "Windows_NT") {
    throw "This reset workflow supports Windows only."
}

$repoRoot = Resolve-RequiredDirectory `
    -Path (Join-Path $PSScriptRoot ".") `
    -Label "Repository root"
if (
    -not (Test-Path -LiteralPath (Join-Path $repoRoot "AGENTS.md") -PathType Leaf) -or
    -not (Test-Path -LiteralPath (Join-Path $repoRoot "app\package.json") -PathType Leaf)
) {
    throw "Run the checked-in script from an Orchestra repository."
}

$localAppData = Resolve-RequiredDirectory -Path $env:LOCALAPPDATA -Label "LOCALAPPDATA"
$roamingAppData = Resolve-RequiredDirectory -Path $env:APPDATA -Label "APPDATA"
$userProfile = Resolve-RequiredDirectory -Path $env:USERPROFILE -Label "USERPROFILE"
$layoutDirectory = Join-Path $repoRoot "target\release\msix\development"
$builtPackageManifest = Join-Path $layoutDirectory "AppxManifest.xml"
# The registered copy; the build output stays free for the next build while the app runs.
$installedLayout = Join-Path $localAppData "Orchestra Development"
$packageManifest = Join-Path $installedLayout "AppxManifest.xml"
# ADR-329: Orchestra's data folder; builds before it used %LOCALAPPDATA%\Orchestra.
$dataRoot = Join-Path $userProfile ".orchestra"
$legacyDataRoot = Join-Path $localAppData "Orchestra"
$diagnosticsRoot = Join-Path $dataRoot "diagnostics"
$retiredProviderTraceRoot = Join-Path $diagnosticsRoot "provider-traces"
$rendezvousPath = Join-Path $dataRoot "rendezvous.json"
$developmentCache = Join-Path $localAppData "com.orchestra.desktop.development"
$roamingDevelopmentCache = Join-Path $roamingAppData "com.orchestra.desktop.development"
$knownInstallDirectories = @(
    (Join-Path $localAppData "Orchestra Development"),
    (Join-Path $localAppData "Programs\Orchestra Development")
)
$allowedInstallRoots = @(
    $localAppData,
    (Resolve-RequiredDirectory -Path $env:ProgramFiles -Label "ProgramFiles"),
    (Resolve-RequiredDirectory -Path ${env:ProgramFiles(x86)} -Label "ProgramFiles(x86)")
)

$plan = [ordered]@{
    product = "Orchestra Development"
    repository = $repoRoot
    buildBeforeReset = -not $SkipBuild
    packageLayout = $layoutDirectory
    installedPackageLayout = $installedLayout
    packageName = $script:DevelopmentPackageName
    stoppedProcessNames = $script:ProcessNames
    uninstallDisplayNames = $script:ProductNames
    preserveProjectData = [bool]$KeepProjectData
    confirmationBypassed = [bool]$Force
    purgePaths = @(
        $developmentCache,
        $roamingDevelopmentCache,
        $retiredProviderTraceRoot
    ) + $(if ($KeepProjectData) { @() } else { @($dataRoot, $legacyDataRoot) })
    install = "registerPackageLayout"
    launch = -not $NoLaunch
    launchWorkingDirectory = $repoRoot
    readinessFile = $rendezvousPath
}

if ($PlanOnly) {
    $plan | ConvertTo-Json -Depth 5
    return
}

if (-not $SkipBuild) {
    Write-Host "Building the Orchestra Development package layout first..."
    Push-Location $repoRoot
    try {
        & npm.cmd run tauri:build:development -w app
        if ($LASTEXITCODE -ne 0) {
            throw "The Development package build failed with exit code $LASTEXITCODE. The installed app was not changed."
        }
    }
    finally {
        Pop-Location
    }
}

if (-not (Test-Path -LiteralPath $builtPackageManifest -PathType Leaf)) {
    throw "Expected the Orchestra Development package layout at $layoutDirectory."
}
Write-Host "Package layout ready: $layoutDirectory"

$resetAction = if ($KeepProjectData) {
    "Stop, uninstall, clean Development caches, reinstall, and launch while preserving project data"
}
else {
    "Stop, uninstall, permanently delete all local projects/events/workspaces/logs/service state, reinstall, and launch"
}
$confirmed = $Force -or
    $PSCmdlet.ShouldProcess("Orchestra Development and $dataRoot", $resetAction)
if (-not $confirmed) {
    throw "Fresh reset cancelled before any installed process or file was changed."
}

Stop-OrchestraProcesses

foreach ($package in @(Get-AppxPackage -Name $script:DevelopmentPackageName)) {
    Write-Host "Removing the registered $($package.Name) $($package.Version) package..."
    Remove-AppxPackage -Package $package.PackageFullName
}

# Older Development builds installed through NSIS or MSI.
foreach ($entry in @(Get-UninstallEntries)) {
    Invoke-OrchestraUninstall -Entry $entry -AllowedInstallRoots $allowedInstallRoots
}

# A stopped sidecar must never be rediscovered through an old ephemeral descriptor.
if (Test-Path -LiteralPath $rendezvousPath -PathType Leaf) {
    Remove-Item -LiteralPath $rendezvousPath -Force
}

Remove-ExactDirectory `
    -Path $developmentCache `
    -Parent $localAppData `
    -AllowedRelativePaths @("com.orchestra.desktop.development")
Remove-ExactDirectory `
    -Path $roamingDevelopmentCache `
    -Parent $roamingAppData `
    -AllowedRelativePaths @("com.orchestra.desktop.development")
foreach ($installDirectory in $knownInstallDirectories) {
    Remove-ExactDirectory `
        -Path $installDirectory `
        -Parent $localAppData `
        -AllowedRelativePaths @(
            "Orchestra Development",
            "Programs\Orchestra Development"
        )
}
if (Test-Path -LiteralPath $diagnosticsRoot -PathType Container) {
    Remove-ExactDirectory `
        -Path $retiredProviderTraceRoot `
        -Parent $diagnosticsRoot `
        -AllowedRelativePaths @("provider-traces")
}
if (-not $KeepProjectData) {
    Remove-ExactDirectory `
        -Path $dataRoot `
        -Parent $userProfile `
        -AllowedRelativePaths @(".orchestra")
    Remove-ExactDirectory `
        -Path $legacyDataRoot `
        -Parent $localAppData `
        -AllowedRelativePaths @("Orchestra")
}

if (Test-Path -LiteralPath $installedLayout) {
    throw "The previous Orchestra Development folder could not be removed: $installedLayout"
}
Write-Host "Copying the package layout to $installedLayout..."
Copy-Item -LiteralPath $layoutDirectory -Destination $installedLayout -Recurse

Write-Host "Registering the Orchestra Development package for the current user..."
try {
    Add-AppxPackage -Register $packageManifest -ForceApplicationShutdown
}
catch {
    throw "Windows refused to register the Development package: $($_.Exception.Message) If Developer Mode is off, turn it on (Settings > System > For developers), then run this again."
}

if ($NoLaunch) {
    Write-Host "Fresh installation complete. Launch was skipped by request."
    return
}

# Launching the executable directly keeps this repository as the working directory and passes the
# runtime-capture setting; the Start menu entry launches the same files with package identity.
$application = Join-Path $installedLayout "orchestra-app.exe"
Write-Host "Launching $application from repository $repoRoot"
$previousRuntimeCapture = $env:ORCHESTRA_DEBUG_RUNTIME_CAPTURE
try {
    if (-not $DisableRuntimeCapture) {
        $env:ORCHESTRA_DEBUG_RUNTIME_CAPTURE = "1"
        Write-Host "Development runtime failure capture is enabled."
    }
    Start-Process -FilePath $application -WorkingDirectory $repoRoot | Out-Null
}
finally {
    if ($null -eq $previousRuntimeCapture) {
        Remove-Item Env:ORCHESTRA_DEBUG_RUNTIME_CAPTURE -ErrorAction SilentlyContinue
    }
    else {
        $env:ORCHESTRA_DEBUG_RUNTIME_CAPTURE = $previousRuntimeCapture
    }
}
Wait-OrchestraSidecar -RendezvousPath $rendezvousPath

Write-Host "Orchestra Development is freshly registered and its local sidecar is ready."
