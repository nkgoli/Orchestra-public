#Requires -Version 5.1

<#
.SYNOPSIS
Observes ADR-115 checkpoint continuity during the packaged 24-hour soak.

.DESCRIPTION
This Windows-only observer covers only the Task-working-set portion of M10-05/M10-06. It
binds one exact release manifest and installed app/service, samples an authenticated human
audit for at least 24 hours, verifies gap-free immutable checkpoint lineage and signed
rehydrations, refuses a premature terminal Task transition, and emits a content-free receipt.

The broader Phase 10 soak still owns long chat, project switching, Preview, agent start/stop,
SSE reconnect, log rotation, and numerical resource budgets. This observer does not perform
those actions and does not mutate project state. -PlanOnly reads only the candidate manifest.

Requirement refs: ADR-115; FR-MEM-006/009; FR-RUNTIME-003/008/009;
PM-121/124/125; NFR-REL-001/002; NFR-PERF-001/002/003/004.
#>

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string] $ApplicationPath,
    [Parameter(Mandatory = $true)][string] $CandidateManifestPath,
    [Parameter(Mandatory = $true)][string] $CandidateManifestSha256,
    [Parameter(Mandatory = $true)][string] $ProjectId,
    [Parameter(Mandatory = $true)][string] $TaskId,
    [Parameter(Mandatory = $true)][string] $InitialCheckpointManifestSha256,
    [Parameter(Mandatory = $true)]
    [ValidateRange(1, 10000)]
    [int] $MinimumCheckpointAdvance,
    [Parameter(Mandatory = $true)]
    [ValidateRange(1, 10000)]
    [int] $MinimumRehydrations,
    [Parameter(Mandatory = $true)]
    [ValidateRange(2, 3600)]
    [int] $MaximumObservationGapSeconds,
    [ValidateRange(60, 172800)]
    [int] $DurationSeconds = 86400,
    [ValidateRange(1, 300)]
    [int] $PollSeconds = 60,
    [switch] $PlanOnly,
    [switch] $DedicatedAcceptanceInstallation
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

. (Join-Path $PSScriptRoot "lib\p10-installed-candidate.ps1")

$script:RouteIdentifier = '^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$'


function Read-SoakAudit {
    param(
        [Parameter(Mandatory = $true)][object] $Rendezvous,
        [Parameter(Mandatory = $true)][string] $EncodedProjectId,
        [Parameter(Mandatory = $true)][string] $EncodedTaskId,
        [Parameter(Mandatory = $true)][string] $ExpectedTaskId
    )
    $response = Invoke-P10AuthenticatedGet -Rendezvous $Rendezvous -Path (
        "/projects/$EncodedProjectId/tasks/$EncodedTaskId/working-set-audit?limit=1000"
    )
    $body = $response.Content | ConvertFrom-Json
    $entries = @($body.entries)
    if (
        [string]$body.taskId -ne $ExpectedTaskId -or
        [int]$body.latestSequence -lt 1 -or
        $entries.Count -lt 1 -or
        [int]$entries[-1].sequence -ne [int]$body.latestSequence
    ) {
        throw "The installed working-set soak audit was invalid."
    }
    foreach ($entry in $entries) {
        if (
            [int]$entry.sequence -lt 1 -or
            [string]::IsNullOrWhiteSpace([string]$entry.checkpointId) -or
            [string]$entry.integrity.method -notin @("signature", "installationAuthenticated")
        ) {
            throw "The installed working-set soak audit contained invalid checkpoint integrity."
        }
        Normalize-P10Sha256 -Value ([string]$entry.checkpointManifestSha256) `
            -Label "Observed checkpoint manifest" | Out-Null
    }
    foreach ($rehydration in @($body.rehydrations)) {
        if (
            [string]::IsNullOrWhiteSpace([string]$rehydration.receiptId) -or
            [string]$rehydration.integrity.algorithm -cne "Ed25519"
        ) {
            throw "The installed working-set soak audit contained invalid rehydration integrity."
        }
        Normalize-P10Sha256 -Value ([string]$rehydration.receiptHash) `
            -Label "Observed rehydration receipt hash" | Out-Null
        Normalize-P10Sha256 -Value ([string]$rehydration.checkpointManifestSha256) `
            -Label "Observed rehydration checkpoint manifest" | Out-Null
    }
    return [pscustomobject]@{
        body = $body
        responseSha256 = Get-P10TextSha256 -Value ([string]$response.Content)
    }
}


function Assert-NoTerminalTransition {
    param([Parameter(Mandatory = $true)][object] $Audit)
    $terminal = @($Audit.body.taskTransitions | Where-Object {
        [string]$_.action -in @(
            "submit_candidate",
            "project_lead_close",
            "cancel",
            "reject"
        )
    })
    if ($terminal.Count -gt 0) {
        throw "The exact Task reached a terminal transition before the soak completed."
    }
}


function Read-ExactCandidateInstance {
    param(
        [Parameter(Mandatory = $true)][string] $Application,
        [Parameter(Mandatory = $true)][string] $ApplicationSha256,
        [Parameter(Mandatory = $true)][string] $SidecarSha256,
        [Parameter(Mandatory = $true)][string] $RendezvousPath
    )
    Assert-P10FileSha256 -Path $Application -Expected $ApplicationSha256 `
        -Label "Installed application"
    $applicationProcess = Get-P10ExactProcess -ExecutablePath $Application `
        -ExecutableName "orchestra-app.exe"
    $rendezvous = Read-P10Rendezvous -Path $RendezvousPath
    $sidecarPath = Get-P10ProcessImagePath -ProcessId $rendezvous.processId
    if ([IO.Path]::GetFileName($sidecarPath) -ne "orchestra-sidecar.exe") {
        throw "The rendezvous process is not Orchestra sidecar."
    }
    Assert-P10FileSha256 -Path $sidecarPath -Expected $SidecarSha256 `
        -Label "Installed sidecar"
    Confirm-P10Handshake -Rendezvous $rendezvous
    return [pscustomobject]@{
        applicationProcessId = [int]$applicationProcess.ProcessId
        sidecarPath = $sidecarPath
        rendezvous = $rendezvous
    }
}

if ($env:OS -ne "Windows_NT") {
    throw "This installed acceptance observer supports Windows only."
}
if ($ProjectId -notmatch $script:RouteIdentifier -or $TaskId -notmatch $script:RouteIdentifier) {
    throw "ProjectId and TaskId must be exact route-safe identifiers."
}
if ($MaximumObservationGapSeconds -le $PollSeconds) {
    throw "MaximumObservationGapSeconds must exceed PollSeconds."
}

$application = Resolve-P10AbsolutePath -Path $ApplicationPath `
    -Label "Installed application"
if ([IO.Path]::GetFileName($application) -ne "orchestra-app.exe") {
    throw "ApplicationPath must name orchestra-app.exe."
}
$candidateManifest = Resolve-P10AbsolutePath -Path $CandidateManifestPath `
    -Label "Candidate release manifest"
$expectedCandidateManifestSha = Normalize-P10Sha256 `
    -Value $CandidateManifestSha256 -Label "CandidateManifestSha256"
$candidate = Read-P10CandidateManifest -Path $candidateManifest `
    -ExpectedSha256 $expectedCandidateManifestSha
$expectedCheckpointManifest = Normalize-P10Sha256 `
    -Value $InitialCheckpointManifestSha256 `
    -Label "InitialCheckpointManifestSha256"
$userProfile = Resolve-P10AbsolutePath -Path $env:USERPROFILE -Label "USERPROFILE"
# ADR-329: Orchestra's data folder is %USERPROFILE%\.orchestra.
$rendezvousPath = [IO.Path]::GetFullPath((Join-Path $userProfile ".orchestra\rendezvous.json"))
$encodedProjectId = [Uri]::EscapeDataString($ProjectId)
$encodedTaskId = [Uri]::EscapeDataString($TaskId)

$plan = [ordered]@{
    schemaVersion = "orchestra.p10-working-set-installed-24h-soak-plan.v1"
    candidateManifestPath = $candidateManifest
    candidateManifestSha256 = $expectedCandidateManifestSha
    releaseVersion = $candidate.releaseVersion
    releaseChannel = $candidate.channel
    releaseOrdinal = $candidate.releaseOrdinal
    applicationPath = $application
    applicationSha256 = $candidate.applicationSha256
    sidecarSha256 = $candidate.sidecarSha256
    initialCheckpointManifestSha256 = $expectedCheckpointManifest
    durationSeconds = $DurationSeconds
    pollSeconds = $PollSeconds
    minimumCheckpointAdvance = $MinimumCheckpointAdvance
    minimumRehydrations = $MinimumRehydrations
    maximumObservationGapSeconds = $MaximumObservationGapSeconds
    requiresNonTerminalTask = $true
    mutatesProjectState = $false
    scope = "ADR-115 working-set continuity only; not the complete M10-06 soak"
}
if ($PlanOnly) {
    $plan | ConvertTo-Json -Depth 4
    return
}
if (-not $DedicatedAcceptanceInstallation) {
    throw "A real working-set soak requires -DedicatedAcceptanceInstallation."
}
if ($DurationSeconds -lt 86400) {
    throw "A real packaged working-set soak must observe at least 24 hours."
}

$instance = Read-ExactCandidateInstance -Application $application `
    -ApplicationSha256 $candidate.applicationSha256 `
    -SidecarSha256 $candidate.sidecarSha256 -RendezvousPath $rendezvousPath
$initialAudit = Read-SoakAudit -Rendezvous $instance.rendezvous `
    -EncodedProjectId $encodedProjectId -EncodedTaskId $encodedTaskId `
    -ExpectedTaskId $TaskId
Assert-NoTerminalTransition -Audit $initialAudit
$initialEntry = @($initialAudit.body.entries)[-1]
if (
    (Normalize-P10Sha256 -Value ([string]$initialEntry.checkpointManifestSha256) `
        -Label "Initial observed checkpoint manifest") -ne $expectedCheckpointManifest
) {
    throw "The installed working-set audit did not match the exact initial checkpoint."
}

$initialSequence = [int]$initialEntry.sequence
$latestSequence = $initialSequence
$latestCheckpointId = [string]$initialEntry.checkpointId
$checkpointIds = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
$checkpointManifests = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
$rehydrationReceiptIds = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
$baselineRehydrationReceiptIds = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
$appProcessIds = [Collections.Generic.HashSet[int]]::new()
$serviceInstanceIds = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
$checkpointIds.Add($latestCheckpointId) | Out-Null
$checkpointManifests.Add($expectedCheckpointManifest) | Out-Null
foreach ($rehydration in @($initialAudit.body.rehydrations)) {
    $baselineRehydrationReceiptIds.Add([string]$rehydration.receiptId) | Out-Null
}
$appProcessIds.Add($instance.applicationProcessId) | Out-Null
$serviceInstanceIds.Add([string]$instance.rendezvous.instanceId) | Out-Null

$startedAt = [DateTime]::UtcNow
$deadline = $startedAt.AddSeconds($DurationSeconds)
$lastObservationAt = $startedAt
$maximumObservedGapSeconds = 0.0
$observations = 1
$currentRendezvous = $instance.rendezvous
$finalAudit = $initialAudit
[Console]::Error.WriteLine('{"stage":"observingWorkingSetSoak"}')

while ([DateTime]::UtcNow -lt $deadline) {
    Start-Sleep -Seconds $PollSeconds
    $observationAt = [DateTime]::UtcNow
    $gapSeconds = ($observationAt - $lastObservationAt).TotalSeconds
    if ($gapSeconds -gt $maximumObservedGapSeconds) {
        $maximumObservedGapSeconds = $gapSeconds
    }
    if ($gapSeconds -gt $MaximumObservationGapSeconds) {
        throw "The packaged working-set soak observation gap exceeded its explicit bound."
    }

    $observedInstance = Read-ExactCandidateInstance -Application $application `
        -ApplicationSha256 $candidate.applicationSha256 `
        -SidecarSha256 $candidate.sidecarSha256 -RendezvousPath $rendezvousPath
    $currentRendezvous = $observedInstance.rendezvous
    $appProcessIds.Add($observedInstance.applicationProcessId) | Out-Null
    $serviceInstanceIds.Add([string]$currentRendezvous.instanceId) | Out-Null
    $audit = Read-SoakAudit -Rendezvous $currentRendezvous `
        -EncodedProjectId $encodedProjectId -EncodedTaskId $encodedTaskId `
        -ExpectedTaskId $TaskId
    Assert-NoTerminalTransition -Audit $audit

    $observedLatest = [int]$audit.body.latestSequence
    if ($observedLatest -lt $latestSequence) {
        throw "The working-set checkpoint sequence regressed during the soak."
    }
    if ($observedLatest -gt $latestSequence) {
        $newEntries = @($audit.body.entries | Where-Object {
            [int]$_.sequence -gt $latestSequence
        } | Sort-Object { [int]$_.sequence })
        if (
            $newEntries.Count -ne ($observedLatest - $latestSequence) -or
            [int]$newEntries[0].sequence -ne ($latestSequence + 1)
        ) {
            throw "The working-set soak could not reconstruct a gap-free checkpoint tail."
        }
        foreach ($entry in $newEntries) {
            if (
                [int]$entry.sequence -ne ($latestSequence + 1) -or
                [string]$entry.predecessorCheckpointId -cne $latestCheckpointId
            ) {
                throw "The working-set checkpoint predecessor lineage changed during the soak."
            }
            $manifestSha = Normalize-P10Sha256 `
                -Value ([string]$entry.checkpointManifestSha256) `
                -Label "Observed checkpoint manifest"
            if (
                -not $checkpointIds.Add([string]$entry.checkpointId) -or
                -not $checkpointManifests.Add($manifestSha)
            ) {
                throw "The working-set soak observed duplicate immutable checkpoint identity."
            }
            $latestSequence = [int]$entry.sequence
            $latestCheckpointId = [string]$entry.checkpointId
        }
    }
    foreach ($rehydration in @($audit.body.rehydrations)) {
        $receiptId = [string]$rehydration.receiptId
        if (-not $baselineRehydrationReceiptIds.Contains($receiptId)) {
            if ([int]$rehydration.checkpointSequence -gt $latestSequence) {
                throw "A rehydration receipt referenced a future checkpoint sequence."
            }
            $rehydrationReceiptIds.Add($receiptId) | Out-Null
        }
    }
    $finalAudit = $audit
    $lastObservationAt = $observationAt
    $observations += 1
}

Assert-P10FileSha256 -Path $candidateManifest -Expected $expectedCandidateManifestSha `
    -Label "Frozen candidate release manifest at completion"
$finalInstance = Read-ExactCandidateInstance -Application $application `
    -ApplicationSha256 $candidate.applicationSha256 `
    -SidecarSha256 $candidate.sidecarSha256 -RendezvousPath $rendezvousPath
$finalAudit = Read-SoakAudit -Rendezvous $finalInstance.rendezvous `
    -EncodedProjectId $encodedProjectId -EncodedTaskId $encodedTaskId `
    -ExpectedTaskId $TaskId
Assert-NoTerminalTransition -Audit $finalAudit

$checkpointAdvance = $latestSequence - $initialSequence
if ($checkpointAdvance -lt $MinimumCheckpointAdvance) {
    throw "The working-set soak did not observe the required checkpoint advance."
}
if ($rehydrationReceiptIds.Count -lt $MinimumRehydrations) {
    throw "The working-set soak did not observe the required fresh rehydrations."
}

[ordered]@{
    schemaVersion = "orchestra.p10-working-set-installed-24h-soak.v1"
    result = "passed"
    candidateManifestSha256 = $expectedCandidateManifestSha
    releaseVersion = $candidate.releaseVersion
    releaseChannel = $candidate.channel
    releaseOrdinal = $candidate.releaseOrdinal
    applicationSha256 = $candidate.applicationSha256
    sidecarSha256 = $candidate.sidecarSha256
    initialCheckpointManifestSha256 = $expectedCheckpointManifest
    initialCheckpointSequence = $initialSequence
    finalCheckpointSequence = $latestSequence
    checkpointAdvance = $checkpointAdvance
    freshRehydrationsObserved = $rehydrationReceiptIds.Count
    observations = $observations
    maximumObservedGapSeconds = [Math]::Round($maximumObservedGapSeconds, 3)
    maximumObservationGapSeconds = $MaximumObservationGapSeconds
    durationSeconds = $DurationSeconds
    appProcessIdentitiesObserved = $appProcessIds.Count
    serviceInstanceIdentitiesObserved = $serviceInstanceIds.Count
    initialAuditResponseSha256 = $initialAudit.responseSha256
    finalAuditResponseSha256 = $finalAudit.responseSha256
    terminalTransitionsObserved = 0
    projectStateMutationsByHarness = 0
    fullM10SoakClaimed = $false
} | ConvertTo-Json -Compress
