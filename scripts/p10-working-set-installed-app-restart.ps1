#Requires -Version 5.1

<#
.SYNOPSIS
Qualifies ADR-115 checkpoint audit continuity across an exact installed app and service restart.

.DESCRIPTION
This Windows-only acceptance harness is intentionally fail-closed and candidate-bound. It:

1. verifies one exact release-manifest digest and derives the Windows app and sidecar
   SHA-256 values from its unique artifact roles;
2. reads the authenticated per-user rendezvous and verifies its handshake;
3. reads one existing human-authorized Task working-set audit and binds its exact manifest;
4. terminates only the rendezvous-addressed sidecar PID, waits for app-supervised recovery,
   and proves the same audit is available from a new service instance;
5. terminates only the exact installed app PID (never its process tree), proves the sidecar
   remains available, relaunches the same app bytes, and proves the audit is unchanged; and
6. emits one content-free receipt.

The harness never creates project work, chooses recovery, writes a checkpoint, or enables
ADR-116/117 capabilities. -PlanOnly performs no file or process mutation. A real run requires
an explicit -Force or PowerShell confirmation.

Requirement refs: ADR-115; FR-MEM-006/009; FR-RUNTIME-008/009; NFR-REL-001.
#>

[CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = "High")]
param(
    [Parameter(Mandatory = $true)]
    [string] $ApplicationPath,
    [Parameter(Mandatory = $true)]
    [string] $CandidateManifestPath,
    [Parameter(Mandatory = $true)]
    [string] $CandidateManifestSha256,
    [Parameter(Mandatory = $true)]
    [string] $ProjectId,
    [Parameter(Mandatory = $true)]
    [string] $TaskId,
    [Parameter(Mandatory = $true)]
    [string] $CheckpointManifestSha256,
    [ValidateRange(30, 600)]
    [int] $TimeoutSeconds = 180,
    [switch] $PlanOnly,
    [switch] $DedicatedAcceptanceInstallation,
    [switch] $Force
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

$script:RouteIdentifier = '^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$'
$script:CanonicalSha256 = '^(?:sha256:)?[a-fA-F0-9]{64}$'
$script:MaximumRendezvousBytes = 8 * 1024
$script:MaximumCandidateManifestBytes = 1024 * 1024


function Resolve-AbsolutePath {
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
        throw "$Label must be absolute."
    }
    return $resolved
}


function Normalize-Sha256 {
    param(
        [Parameter(Mandatory = $true)]
        [string] $Value,
        [Parameter(Mandatory = $true)]
        [string] $Label
    )
    if ($Value -notmatch $script:CanonicalSha256) {
        throw "$Label must be one exact SHA-256 digest."
    }
    return ($Value -replace '^sha256:', '').ToLowerInvariant()
}


function Assert-FileSha256 {
    param(
        [Parameter(Mandatory = $true)]
        [string] $Path,
        [Parameter(Mandatory = $true)]
        [string] $Expected,
        [Parameter(Mandatory = $true)]
        [string] $Label
    )
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw "$Label is unavailable."
    }
    $actual = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actual -ne $Expected) {
        throw "$Label does not match the frozen candidate digest."
    }
}


function Read-CandidateManifest {
    param(
        [Parameter(Mandatory = $true)]
        [string] $Path,
        [Parameter(Mandatory = $true)]
        [string] $ExpectedSha256
    )
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw "The frozen candidate release manifest is unavailable."
    }
    $length = (Get-Item -LiteralPath $Path).Length
    if ($length -lt 1 -or $length -gt $script:MaximumCandidateManifestBytes) {
        throw "The frozen candidate release manifest is invalid."
    }
    Assert-FileSha256 `
        -Path $Path `
        -Expected $ExpectedSha256 `
        -Label "Frozen candidate release manifest"

    try {
        $manifest = Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json
    }
    catch {
        throw "The frozen candidate release manifest is invalid."
    }
    foreach ($name in @("releaseVersion", "channel", "releaseOrdinal", "artifacts")) {
        if ($null -eq $manifest.PSObject.Properties[$name]) {
            throw "The frozen candidate release manifest is invalid."
        }
    }
    $releaseVersion = [string]$manifest.releaseVersion
    $channel = [string]$manifest.channel
    try {
        $releaseOrdinal = [long]$manifest.releaseOrdinal
    }
    catch {
        throw "The frozen candidate release manifest is invalid."
    }
    if (
        [string]::IsNullOrWhiteSpace($releaseVersion) -or
        [Text.Encoding]::UTF8.GetByteCount($releaseVersion) -gt 128 -or
        $releaseVersion -match '[\x00-\x1f\x7f]' -or
        $channel -notin @("dev", "canary", "stable") -or
        $releaseOrdinal -lt 0
    ) {
        throw "The frozen candidate release manifest is invalid."
    }

    $artifacts = @($manifest.artifacts)
    $appArtifacts = @($artifacts | Where-Object { [string]$_.role -ceq "app" })
    $sidecarArtifacts = @($artifacts | Where-Object { [string]$_.role -ceq "sidecar" })
    if (
        $appArtifacts.Count -ne 1 -or
        $sidecarArtifacts.Count -ne 1 -or
        [string]$appArtifacts[0].platform -cne "windows-x64" -or
        [string]$sidecarArtifacts[0].platform -cne "windows-x64" -or
        [long]$appArtifacts[0].size -lt 1 -or
        [long]$sidecarArtifacts[0].size -lt 1
    ) {
        throw "The release manifest must contain unique app and sidecar artifacts for windows-x64."
    }
    $appSha256 = Normalize-Sha256 `
        -Value ([string]$appArtifacts[0].digest) `
        -Label "Release manifest app digest"
    $sidecarSha256 = Normalize-Sha256 `
        -Value ([string]$sidecarArtifacts[0].digest) `
        -Label "Release manifest sidecar digest"

    return [pscustomobject]@{
        releaseVersion = $releaseVersion
        channel = $channel
        releaseOrdinal = $releaseOrdinal
        applicationSha256 = $appSha256
        sidecarSha256 = $sidecarSha256
    }
}


function Get-ExactProcess {
    param(
        [Parameter(Mandatory = $true)]
        [string] $ExecutablePath,
        [Parameter(Mandatory = $true)]
        [string] $ExecutableName
    )
    $matches = @(
        Get-CimInstance Win32_Process -Filter "Name = '$ExecutableName'" |
            Where-Object {
                -not [string]::IsNullOrWhiteSpace([string]$_.ExecutablePath) -and
                [IO.Path]::GetFullPath([string]$_.ExecutablePath).Equals(
                    $ExecutablePath,
                    [StringComparison]::OrdinalIgnoreCase
                )
            }
    )
    if ($matches.Count -ne 1) {
        throw "Expected exactly one process for the exact installed $ExecutableName."
    }
    return $matches[0]
}


function Get-ProcessImagePath {
    param([Parameter(Mandatory = $true)][int] $ProcessId)
    $process = Get-CimInstance Win32_Process -Filter "ProcessId = $ProcessId"
    if (
        $null -eq $process -or
        [string]::IsNullOrWhiteSpace([string]$process.ExecutablePath)
    ) {
        throw "The rendezvous process image is unavailable."
    }
    return [IO.Path]::GetFullPath([string]$process.ExecutablePath)
}


function Read-Rendezvous {
    param([Parameter(Mandatory = $true)][string] $Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw "The installed sidecar rendezvous is unavailable."
    }
    $length = (Get-Item -LiteralPath $Path).Length
    if ($length -lt 1 -or $length -gt $script:MaximumRendezvousBytes) {
        throw "The installed sidecar rendezvous is invalid."
    }
    $record = Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json
    foreach ($name in @(
        "port", "pid", "sessionToken", "contractVersion", "serviceVersion", "instanceId"
    )) {
        if ($null -eq $record.PSObject.Properties[$name]) {
            throw "The installed sidecar rendezvous is invalid."
        }
    }
    $port = [int]$record.port
    $processId = [int]$record.pid
    $sessionToken = [string]$record.sessionToken
    $instanceId = [string]$record.instanceId
    if (
        $port -lt 1024 -or $port -gt 65535 -or
        $processId -lt 1 -or
        [Text.Encoding]::UTF8.GetByteCount($sessionToken) -lt 32 -or
        [string]::IsNullOrWhiteSpace($instanceId)
    ) {
        throw "The installed sidecar rendezvous is invalid."
    }
    return [pscustomobject]@{
        port = $port
        processId = $processId
        sessionToken = $sessionToken
        instanceId = $instanceId
    }
}


function Confirm-Handshake {
    param([Parameter(Mandatory = $true)][object] $Rendezvous)
    $response = Invoke-WebRequest `
        -Uri "http://127.0.0.1:$($Rendezvous.port)/handshake" `
        -Headers @{ "X-Orchestra-Session" = $Rendezvous.sessionToken } `
        -UseBasicParsing `
        -TimeoutSec 5
    $body = $response.Content | ConvertFrom-Json
    if (
        $response.StatusCode -ne 200 -or
        [string]$body.instanceId -ne $Rendezvous.instanceId
    ) {
        throw "The installed sidecar handshake did not bind the rendezvous instance."
    }
}


function Read-WorkingSetAudit {
    param(
        [Parameter(Mandatory = $true)][object] $Rendezvous,
        [Parameter(Mandatory = $true)][string] $EncodedProjectId,
        [Parameter(Mandatory = $true)][string] $EncodedTaskId,
        [Parameter(Mandatory = $true)][string] $ExpectedTaskId,
        [Parameter(Mandatory = $true)][string] $ExpectedManifest
    )
    $response = Invoke-WebRequest `
        -Uri (
            "http://127.0.0.1:$($Rendezvous.port)/projects/" +
            "$EncodedProjectId/tasks/$EncodedTaskId/working-set-audit?limit=256"
        ) `
        -Headers @{ "X-Orchestra-Session" = $Rendezvous.sessionToken } `
        -UseBasicParsing `
        -TimeoutSec 15
    if ($response.StatusCode -ne 200) {
        throw "The installed working-set audit was unavailable."
    }
    $audit = $response.Content | ConvertFrom-Json
    $entries = @($audit.entries)
    if (
        [string]$audit.taskId -ne $ExpectedTaskId -or
        [int]$audit.latestSequence -lt 1 -or
        $entries.Count -lt 1
    ) {
        throw "The installed working-set audit was invalid."
    }
    $latest = $entries[-1]
    if (
        [int]$latest.sequence -ne [int]$audit.latestSequence -or
        (Normalize-Sha256 `
            -Value ([string]$latest.checkpointManifestSha256) `
            -Label "Observed checkpoint manifest") -ne $ExpectedManifest
    ) {
        throw "The installed working-set audit did not match the exact checkpoint."
    }
    $bytes = [Text.Encoding]::UTF8.GetBytes([string]$response.Content)
    $hasher = [Security.Cryptography.SHA256]::Create()
    try {
        $auditHash = ([BitConverter]::ToString($hasher.ComputeHash($bytes)) -replace '-', '').ToLowerInvariant()
    }
    finally {
        $hasher.Dispose()
    }
    return [pscustomobject]@{
        latestSequence = [int]$audit.latestSequence
        checkpointManifestSha256 = $ExpectedManifest
        responseSha256 = $auditHash
    }
}


function Wait-ForReplacementSidecar {
    param(
        [Parameter(Mandatory = $true)][string] $RendezvousPath,
        [Parameter(Mandatory = $true)][int] $PreviousProcessId,
        [Parameter(Mandatory = $true)][string] $PreviousInstanceId,
        [Parameter(Mandatory = $true)][string] $ExpectedSidecarSha256,
        [Parameter(Mandatory = $true)][DateTime] $Deadline
    )
    do {
        $candidate = $null
        try {
            $candidate = Read-Rendezvous -Path $RendezvousPath
        }
        catch {
            # Atomic rendezvous replacement and process startup races are bounded below.
        }
        if (
            $null -ne $candidate -and
            $candidate.processId -ne $PreviousProcessId -and
            $candidate.instanceId -ne $PreviousInstanceId
        ) {
            $image = Get-ProcessImagePath -ProcessId $candidate.processId
            if ([IO.Path]::GetFileName($image) -ne "orchestra-sidecar.exe") {
                throw "The replacement rendezvous process is not Orchestra sidecar."
            }
            Assert-FileSha256 `
                -Path $image `
                -Expected $ExpectedSidecarSha256 `
                -Label "Replacement installed sidecar"
            Confirm-Handshake -Rendezvous $candidate
            return $candidate
        }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $Deadline)
    throw "The installed app did not supervise a replacement sidecar before the deadline."
}


function Wait-ForExactApplication {
    param(
        [Parameter(Mandatory = $true)][string] $ExecutablePath,
        [Parameter(Mandatory = $true)][DateTime] $Deadline
    )
    do {
        try {
            return Get-ExactProcess `
                -ExecutablePath $ExecutablePath `
                -ExecutableName "orchestra-app.exe"
        }
        catch {
            Start-Sleep -Milliseconds 250
        }
    } while ([DateTime]::UtcNow -lt $Deadline)
    throw "The exact installed Orchestra app did not relaunch before the deadline."
}


function Wait-ForProcessExit {
    param(
        [Parameter(Mandatory = $true)][int] $ProcessId,
        [Parameter(Mandatory = $true)][DateTime] $Deadline
    )
    do {
        if ($null -eq (Get-Process -Id $ProcessId -ErrorAction SilentlyContinue)) {
            return
        }
        Start-Sleep -Milliseconds 100
    } while ([DateTime]::UtcNow -lt $Deadline)
    throw "The exact addressed process did not exit before the deadline."
}

if ($env:OS -ne "Windows_NT") {
    throw "This installed acceptance harness supports Windows only."
}
if ($ProjectId -notmatch $script:RouteIdentifier -or $TaskId -notmatch $script:RouteIdentifier) {
    throw "ProjectId and TaskId must be exact route-safe identifiers."
}

$application = Resolve-AbsolutePath -Path $ApplicationPath -Label "Installed application"
if ([IO.Path]::GetFileName($application) -ne "orchestra-app.exe") {
    throw "ApplicationPath must name orchestra-app.exe."
}
$candidateManifest = Resolve-AbsolutePath `
    -Path $CandidateManifestPath `
    -Label "Candidate release manifest"
$expectedCandidateManifestSha = Normalize-Sha256 `
    -Value $CandidateManifestSha256 `
    -Label "CandidateManifestSha256"
$candidate = Read-CandidateManifest `
    -Path $candidateManifest `
    -ExpectedSha256 $expectedCandidateManifestSha
$expectedApplicationSha = $candidate.applicationSha256
$expectedSidecarSha = $candidate.sidecarSha256
$expectedManifest = Normalize-Sha256 `
    -Value $CheckpointManifestSha256 `
    -Label "CheckpointManifestSha256"
$userProfile = Resolve-AbsolutePath -Path $env:USERPROFILE -Label "USERPROFILE"
# ADR-329: Orchestra's data folder is %USERPROFILE%\.orchestra.
$rendezvousPath = [IO.Path]::GetFullPath((Join-Path $userProfile ".orchestra\rendezvous.json"))
$repositoryRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot ".."))
. (Join-Path $repositoryRoot 'app\src-tauri\scripts\development-application.ps1')
$encodedProjectId = [Uri]::EscapeDataString($ProjectId)
$encodedTaskId = [Uri]::EscapeDataString($TaskId)

$plan = [ordered]@{
    schemaVersion = "orchestra.p10-working-set-installed-app-restart-plan.v2"
    candidateManifestPath = $candidateManifest
    candidateManifestSha256 = $expectedCandidateManifestSha
    releaseVersion = $candidate.releaseVersion
    releaseChannel = $candidate.channel
    releaseOrdinal = $candidate.releaseOrdinal
    applicationPath = $application
    applicationSha256 = $expectedApplicationSha
    sidecarSha256 = $expectedSidecarSha
    checkpointManifestSha256 = $expectedManifest
    rendezvousPath = $rendezvousPath
    serviceRestart = "exact rendezvous PID only"
    appRestart = "exact installed path PID only; sidecar process tree excluded"
    auditReads = 3
    timeoutSeconds = $TimeoutSeconds
    mutatesProjectState = $false
    requiresDedicatedAcceptanceInstallation = $true
}
if ($PlanOnly) {
    $plan | ConvertTo-Json -Depth 4
    return
}
if (-not $DedicatedAcceptanceInstallation) {
    throw "A real restart run requires -DedicatedAcceptanceInstallation."
}

Assert-FileSha256 `
    -Path $application `
    -Expected $expectedApplicationSha `
    -Label "Installed application"
$applicationProcess = Get-ExactProcess `
    -ExecutablePath $application `
    -ExecutableName "orchestra-app.exe"
$initialRendezvous = Read-Rendezvous -Path $rendezvousPath
$initialSidecarPath = Get-ProcessImagePath -ProcessId $initialRendezvous.processId
if ([IO.Path]::GetFileName($initialSidecarPath) -ne "orchestra-sidecar.exe") {
    throw "The rendezvous process is not Orchestra sidecar."
}
Assert-FileSha256 `
    -Path $initialSidecarPath `
    -Expected $expectedSidecarSha `
    -Label "Installed sidecar"
Confirm-Handshake -Rendezvous $initialRendezvous
$initialAudit = Read-WorkingSetAudit `
    -Rendezvous $initialRendezvous `
    -EncodedProjectId $encodedProjectId `
    -EncodedTaskId $encodedTaskId `
    -ExpectedTaskId $TaskId `
    -ExpectedManifest $expectedManifest

$action = "Restart the exact installed sidecar and app, then verify retained ADR-115 audit lineage"
if (-not ($Force -or $PSCmdlet.ShouldProcess($application, $action))) {
    throw "Installed ADR-115 restart acceptance was cancelled before process mutation."
}

$applicationStopped = $false
try {
    # Service restart first, while the original app still owns native supervision.
    Stop-Process -Id $initialRendezvous.processId -Force
    Wait-ForProcessExit `
        -ProcessId $initialRendezvous.processId `
        -Deadline ([DateTime]::UtcNow.AddSeconds($TimeoutSeconds))
    $serviceDeadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    $replacementRendezvous = Wait-ForReplacementSidecar `
        -RendezvousPath $rendezvousPath `
        -PreviousProcessId $initialRendezvous.processId `
        -PreviousInstanceId $initialRendezvous.instanceId `
        -ExpectedSidecarSha256 $expectedSidecarSha `
        -Deadline $serviceDeadline
    $serviceRestartAudit = Read-WorkingSetAudit `
        -Rendezvous $replacementRendezvous `
        -EncodedProjectId $encodedProjectId `
        -EncodedTaskId $encodedTaskId `
        -ExpectedTaskId $TaskId `
        -ExpectedManifest $expectedManifest

    # App restart must not stop the independently supervised sidecar.
    Stop-Process -Id ([int]$applicationProcess.ProcessId) -Force
    $applicationStopped = $true
    Wait-ForProcessExit `
        -ProcessId ([int]$applicationProcess.ProcessId) `
        -Deadline ([DateTime]::UtcNow.AddSeconds($TimeoutSeconds))
    Confirm-Handshake -Rendezvous $replacementRendezvous
    Assert-FileSha256 `
        -Path $application `
        -Expected $expectedApplicationSha `
        -Label "Installed application before relaunch"
    $reopened = Start-DevelopmentApplication -AppBinary $application -WorkingDirectory $repositoryRoot
    $reopened.Dispose()
    $appDeadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    Wait-ForExactApplication -ExecutablePath $application -Deadline $appDeadline | Out-Null
    $applicationStopped = $false
    $afterAppRendezvous = Read-Rendezvous -Path $rendezvousPath
    if (
        $afterAppRendezvous.processId -ne $replacementRendezvous.processId -or
        $afterAppRendezvous.instanceId -ne $replacementRendezvous.instanceId
    ) {
        throw "The sidecar identity changed during the app-only restart."
    }
    Confirm-Handshake -Rendezvous $afterAppRendezvous
    $appRestartAudit = Read-WorkingSetAudit `
        -Rendezvous $afterAppRendezvous `
        -EncodedProjectId $encodedProjectId `
        -EncodedTaskId $encodedTaskId `
        -ExpectedTaskId $TaskId `
        -ExpectedManifest $expectedManifest

    if (
        $initialAudit.latestSequence -ne $serviceRestartAudit.latestSequence -or
        $initialAudit.latestSequence -ne $appRestartAudit.latestSequence -or
        $initialAudit.responseSha256 -ne $serviceRestartAudit.responseSha256 -or
        $initialAudit.responseSha256 -ne $appRestartAudit.responseSha256
    ) {
        throw "The content-minimized working-set audit changed across restart boundaries."
    }

    [ordered]@{
        schemaVersion = "orchestra.p10-working-set-installed-app-restart.v2"
        result = "passed"
        candidateManifestSha256 = $expectedCandidateManifestSha
        releaseVersion = $candidate.releaseVersion
        releaseChannel = $candidate.channel
        releaseOrdinal = $candidate.releaseOrdinal
        applicationSha256 = $expectedApplicationSha
        sidecarSha256 = $expectedSidecarSha
        checkpointManifestSha256 = $expectedManifest
        latestCheckpointSequence = $initialAudit.latestSequence
        auditResponseSha256 = $initialAudit.responseSha256
        serviceRestarts = 1
        appRestarts = 1
        serviceInstanceChanged = $true
        sidecarSurvivedAppRestart = $true
        projectStateMutations = 0
    } | ConvertTo-Json -Compress
}
finally {
    # A harness failure after the app-only stop must not leave the user's shell down.
        if ($applicationStopped) {
            try {
                Assert-FileSha256 `
                    -Path $application `
                    -Expected $expectedApplicationSha `
                    -Label "Installed application recovery"
                $reopened = Start-DevelopmentApplication -AppBinary $application -WorkingDirectory $repositoryRoot
                $reopened.Dispose()
        }
        catch {
            # Preserve the original acceptance failure; recovery is best effort only.
        }
    }
}
