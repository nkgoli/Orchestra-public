#Requires -Version 5.1

<#
.SYNOPSIS
Observes ADR-115 continuity across an installed remote-worker disconnect and explicit handover.

.DESCRIPTION
This Windows-only acceptance observer is read-only and fail-closed. It verifies the exact
release manifest, installed app, rendezvous sidecar, authenticated handshake, enrolled worker,
and initial remote-attempt checkpoint. It then waits for a human-caused worker disconnect and
an ordinary Project Lead-authored handover. The final audit must prove that the separately
fenced successor rehydrated the exact checkpoint, committed a successor checkpoint under the
expected runtime/model, and submitted through the normal Task lifecycle.

The observer never disconnects or revokes a worker, writes a checkpoint, authors a handover,
chooses an owner/provider, or mutates project state. -PlanOnly reads only the candidate manifest.

Requirement refs: ADR-115; FR-MEM-006/009; FR-REMOTE-003/007/008;
FR-RUNTIME-003/008/009; PM-124/125; NFR-REL-001.
#>

[CmdletBinding()]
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
    [string] $WorkerNodeId,
    [Parameter(Mandatory = $true)]
    [string] $InitialCheckpointManifestSha256,
    [Parameter(Mandatory = $true)]
    [string] $RemoteLogicalAgentId,
    [Parameter(Mandatory = $true)]
    [string] $RemoteAttemptId,
    [Parameter(Mandatory = $true)]
    [string] $RemoteRuntimeProfileId,
    [Parameter(Mandatory = $true)]
    [string] $RemoteModelProfileId,
    [Parameter(Mandatory = $true)]
    [string] $SuccessorLogicalAgentId,
    [Parameter(Mandatory = $true)]
    [string] $SuccessorAttemptId,
    [Parameter(Mandatory = $true)]
    [string] $SuccessorRuntimeProfileId,
    [Parameter(Mandatory = $true)]
    [string] $SuccessorModelProfileId,
    [Parameter(Mandatory = $true)]
    [string] $SuccessorDestination,
    [ValidateRange(120, 7200)]
    [int] $TimeoutSeconds = 1800,
    [ValidateRange(250, 5000)]
    [int] $PollMilliseconds = 1000,
    [switch] $PlanOnly,
    [switch] $DedicatedAcceptanceInstallation
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

$script:RouteIdentifier = '^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$'
$script:WorkerIdentifier = '^worker:[A-Za-z0-9-]{1,128}$'
$script:CanonicalSha256 = '^(?:sha256:)?[a-fA-F0-9]{64}$'
$script:MaximumCandidateManifestBytes = 1024 * 1024
$script:MaximumRendezvousBytes = 8 * 1024


function Resolve-AbsolutePath {
    param(
        [Parameter(Mandatory = $true)][string] $Path,
        [Parameter(Mandatory = $true)][string] $Label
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
        [Parameter(Mandatory = $true)][string] $Value,
        [Parameter(Mandatory = $true)][string] $Label
    )
    if ($Value -notmatch $script:CanonicalSha256) {
        throw "$Label must be one exact SHA-256 digest."
    }
    return ($Value -replace '^sha256:', '').ToLowerInvariant()
}


function Assert-FileSha256 {
    param(
        [Parameter(Mandatory = $true)][string] $Path,
        [Parameter(Mandatory = $true)][string] $Expected,
        [Parameter(Mandatory = $true)][string] $Label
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
        [Parameter(Mandatory = $true)][string] $Path,
        [Parameter(Mandatory = $true)][string] $ExpectedSha256
    )
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw "The frozen candidate release manifest is unavailable."
    }
    $length = (Get-Item -LiteralPath $Path).Length
    if ($length -lt 1 -or $length -gt $script:MaximumCandidateManifestBytes) {
        throw "The frozen candidate release manifest is invalid."
    }
    Assert-FileSha256 -Path $Path -Expected $ExpectedSha256 `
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
    $app = @($artifacts | Where-Object { [string]$_.role -ceq "app" })
    $sidecar = @($artifacts | Where-Object { [string]$_.role -ceq "sidecar" })
    if (
        $app.Count -ne 1 -or $sidecar.Count -ne 1 -or
        [string]$app[0].platform -cne "windows-x64" -or
        [string]$sidecar[0].platform -cne "windows-x64" -or
        [long]$app[0].size -lt 1 -or [long]$sidecar[0].size -lt 1
    ) {
        throw "The release manifest must contain unique app and sidecar artifacts for windows-x64."
    }
    return [pscustomobject]@{
        releaseVersion = $releaseVersion
        channel = $channel
        releaseOrdinal = $releaseOrdinal
        applicationSha256 = Normalize-Sha256 -Value ([string]$app[0].digest) `
            -Label "Release manifest app digest"
        sidecarSha256 = Normalize-Sha256 -Value ([string]$sidecar[0].digest) `
            -Label "Release manifest sidecar digest"
    }
}


function Get-ExactProcess {
    param(
        [Parameter(Mandatory = $true)][string] $ExecutablePath,
        [Parameter(Mandatory = $true)][string] $ExecutableName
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
    if ($null -eq $process -or [string]::IsNullOrWhiteSpace([string]$process.ExecutablePath)) {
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
    foreach ($name in @("port", "pid", "sessionToken", "instanceId")) {
        if ($null -eq $record.PSObject.Properties[$name]) {
            throw "The installed sidecar rendezvous is invalid."
        }
    }
    $port = [int]$record.port
    $processId = [int]$record.pid
    $sessionToken = [string]$record.sessionToken
    $instanceId = [string]$record.instanceId
    if (
        $port -lt 1024 -or $port -gt 65535 -or $processId -lt 1 -or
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


function Invoke-AuthenticatedGet {
    param(
        [Parameter(Mandatory = $true)][object] $Rendezvous,
        [Parameter(Mandatory = $true)][string] $Path,
        [ValidateRange(1, 30)][int] $TimeoutSec = 15
    )
    $response = Invoke-WebRequest `
        -Uri "http://127.0.0.1:$($Rendezvous.port)$Path" `
        -Headers @{ "X-Orchestra-Session" = $Rendezvous.sessionToken } `
        -UseBasicParsing `
        -TimeoutSec $TimeoutSec
    if ($response.StatusCode -ne 200) {
        throw "The installed acceptance observation was unavailable."
    }
    return $response
}


function Confirm-Handshake {
    param([Parameter(Mandatory = $true)][object] $Rendezvous)
    $response = Invoke-AuthenticatedGet -Rendezvous $Rendezvous -Path "/handshake" -TimeoutSec 5
    $body = $response.Content | ConvertFrom-Json
    if ([string]$body.instanceId -ne $Rendezvous.instanceId) {
        throw "The installed sidecar handshake did not bind the rendezvous instance."
    }
}


function Get-RemoteWorker {
    param(
        [Parameter(Mandatory = $true)][object] $Rendezvous,
        [Parameter(Mandatory = $true)][string] $ExpectedNodeId
    )
    $response = Invoke-AuthenticatedGet -Rendezvous $Rendezvous `
        -Path "/runtime/remote-workers"
    $body = $response.Content | ConvertFrom-Json
    $workers = @($body.workers | Where-Object { [string]$_.nodeId -ceq $ExpectedNodeId })
    if ($workers.Count -ne 1) {
        throw "The exact enrolled remote worker is unavailable."
    }
    $state = [string]$workers[0].connectionState
    if ($state -notin @("online", "offline", "degraded")) {
        throw "The exact enrolled remote worker state is invalid."
    }
    return [pscustomobject]@{ nodeId = $ExpectedNodeId; connectionState = $state }
}


function Get-TextSha256 {
    param([Parameter(Mandatory = $true)][string] $Value)
    $hasher = [Security.Cryptography.SHA256]::Create()
    try {
        $bytes = [Text.Encoding]::UTF8.GetBytes($Value)
        return ([BitConverter]::ToString($hasher.ComputeHash($bytes)) -replace '-', '').ToLowerInvariant()
    }
    finally {
        $hasher.Dispose()
    }
}


function Read-WorkingSetAudit {
    param(
        [Parameter(Mandatory = $true)][object] $Rendezvous,
        [Parameter(Mandatory = $true)][string] $EncodedProjectId,
        [Parameter(Mandatory = $true)][string] $EncodedTaskId,
        [Parameter(Mandatory = $true)][string] $ExpectedTaskId
    )
    $response = Invoke-AuthenticatedGet -Rendezvous $Rendezvous -Path (
        "/projects/$EncodedProjectId/tasks/$EncodedTaskId/working-set-audit?limit=256"
    )
    $body = $response.Content | ConvertFrom-Json
    $entries = @($body.entries)
    if (
        [string]$body.taskId -ne $ExpectedTaskId -or
        [int]$body.latestSequence -lt 1 -or
        $entries.Count -lt 1 -or
        [int]$entries[-1].sequence -ne [int]$body.latestSequence
    ) {
        throw "The installed working-set audit was invalid."
    }
    return [pscustomobject]@{
        body = $body
        responseSha256 = Get-TextSha256 -Value ([string]$response.Content)
    }
}


function Get-InitialCheckpoint {
    param(
        [Parameter(Mandatory = $true)][object] $Audit,
        [Parameter(Mandatory = $true)][string] $ExpectedManifest,
        [Parameter(Mandatory = $true)][string] $ExpectedAgentId,
        [Parameter(Mandatory = $true)][string] $ExpectedAttemptId,
        [Parameter(Mandatory = $true)][string] $ExpectedRuntimeProfileId,
        [Parameter(Mandatory = $true)][string] $ExpectedModelProfileId
    )
    $entry = @($Audit.body.entries)[-1]
    if (
        (Normalize-Sha256 -Value ([string]$entry.checkpointManifestSha256) `
            -Label "Observed checkpoint manifest") -ne $ExpectedManifest -or
        [string]$entry.logicalAgentId -cne $ExpectedAgentId -or
        [string]$entry.attemptId -cne $ExpectedAttemptId -or
        [string]$entry.runtimeProfileId -cne $ExpectedRuntimeProfileId -or
        [string]$entry.modelProfileId -cne $ExpectedModelProfileId -or
        [string]$entry.integrity.method -notin @("signature", "installationAuthenticated")
    ) {
        throw "The installed working-set audit did not match the exact remote checkpoint."
    }
    return [pscustomobject]@{
        checkpointId = [string]$entry.checkpointId
        sequence = [int]$entry.sequence
        checkpointManifestSha256 = $ExpectedManifest
        assignmentGeneration = [int]$entry.assignmentGeneration
        leaseGeneration = [int]$entry.leaseGeneration
        fence = [int]$entry.fence
    }
}


function Find-SuccessorProof {
    param(
        [Parameter(Mandatory = $true)][object] $Audit,
        [Parameter(Mandatory = $true)][object] $InitialCheckpoint,
        [Parameter(Mandatory = $true)][string] $ExpectedAgentId,
        [Parameter(Mandatory = $true)][string] $ExpectedAttemptId,
        [Parameter(Mandatory = $true)][string] $ExpectedRuntimeProfileId,
        [Parameter(Mandatory = $true)][string] $ExpectedModelProfileId,
        [Parameter(Mandatory = $true)][string] $ExpectedDestination
    )
    $handover = @($Audit.body.taskTransitions | Where-Object {
        [string]$_.action -ceq "handover" -and
        $null -ne $_.owner -and
        [string]$_.owner.id -ceq $ExpectedAgentId
    }) | Select-Object -Last 1
    $rehydration = @($Audit.body.rehydrations | Where-Object {
        [string]$_.checkpointId -ceq $InitialCheckpoint.checkpointId -and
        [int]$_.checkpointSequence -eq $InitialCheckpoint.sequence -and
        [string]$_.logicalAgentId -ceq $ExpectedAgentId -and
        [string]$_.attemptId -ceq $ExpectedAttemptId -and
        [string]$_.destination -ceq $ExpectedDestination
    }) | Select-Object -Last 1
    $successorCheckpoint = @($Audit.body.entries | Where-Object {
        [string]$_.predecessorCheckpointId -ceq $InitialCheckpoint.checkpointId -and
        [int]$_.sequence -gt $InitialCheckpoint.sequence -and
        [string]$_.logicalAgentId -ceq $ExpectedAgentId -and
        [string]$_.attemptId -ceq $ExpectedAttemptId -and
        [string]$_.runtimeProfileId -ceq $ExpectedRuntimeProfileId -and
        [string]$_.modelProfileId -ceq $ExpectedModelProfileId
    }) | Select-Object -First 1
    $submission = @($Audit.body.taskTransitions | Where-Object {
        [string]$_.action -ceq "submit_candidate" -and
        $null -ne $_.submission -and
        $null -ne $_.submission.submittedBy -and
        [string]$_.submission.submittedBy.agentAttemptId -ceq $ExpectedAttemptId
    }) | Select-Object -Last 1
    if (
        $null -eq $handover -or $null -eq $rehydration -or
        $null -eq $successorCheckpoint -or $null -eq $submission
    ) {
        return $null
    }
    if (
        [int]$handover.assignmentGeneration -le $InitialCheckpoint.assignmentGeneration -or
        [string]$rehydration.integrity.algorithm -cne "Ed25519"
    ) {
        throw "The successor audit lineage was invalid."
    }
    return [pscustomobject]@{
        handoverAssignmentGeneration = [int]$handover.assignmentGeneration
        rehydrationReceiptId = [string]$rehydration.receiptId
        rehydrationReceiptHash = Normalize-Sha256 -Value ([string]$rehydration.receiptHash) `
            -Label "Rehydration receipt hash"
        successorCheckpointId = [string]$successorCheckpoint.checkpointId
        successorCheckpointSequence = [int]$successorCheckpoint.sequence
        successorCheckpointManifestSha256 = Normalize-Sha256 `
            -Value ([string]$successorCheckpoint.checkpointManifestSha256) `
            -Label "Successor checkpoint manifest"
        terminalSubmissionId = [string]$submission.submission.submissionId
    }
}

if ($env:OS -ne "Windows_NT") {
    throw "This installed acceptance observer supports Windows only."
}
$coordinates = @(
    $ProjectId, $TaskId, $RemoteLogicalAgentId, $RemoteAttemptId,
    $RemoteRuntimeProfileId, $RemoteModelProfileId, $SuccessorLogicalAgentId,
    $SuccessorAttemptId, $SuccessorRuntimeProfileId, $SuccessorModelProfileId,
    $SuccessorDestination
)
if ($coordinates | Where-Object { $_ -notmatch $script:RouteIdentifier }) {
    throw "Acceptance coordinates must be exact route-safe identifiers."
}
if ($WorkerNodeId -notmatch $script:WorkerIdentifier) {
    throw "WorkerNodeId must be an exact remote worker identifier."
}
if ($RemoteAttemptId -ceq $SuccessorAttemptId) {
    throw "Remote and successor attempts must be separately fenced."
}

$application = Resolve-AbsolutePath -Path $ApplicationPath -Label "Installed application"
if ([IO.Path]::GetFileName($application) -ne "orchestra-app.exe") {
    throw "ApplicationPath must name orchestra-app.exe."
}
$candidateManifest = Resolve-AbsolutePath -Path $CandidateManifestPath `
    -Label "Candidate release manifest"
$expectedCandidateManifestSha = Normalize-Sha256 -Value $CandidateManifestSha256 `
    -Label "CandidateManifestSha256"
$candidate = Read-CandidateManifest -Path $candidateManifest `
    -ExpectedSha256 $expectedCandidateManifestSha
$expectedCheckpointManifest = Normalize-Sha256 `
    -Value $InitialCheckpointManifestSha256 `
    -Label "InitialCheckpointManifestSha256"
$userProfile = Resolve-AbsolutePath -Path $env:USERPROFILE -Label "USERPROFILE"
# ADR-329: Orchestra's data folder is %USERPROFILE%\.orchestra.
$rendezvousPath = [IO.Path]::GetFullPath((Join-Path $userProfile ".orchestra\rendezvous.json"))
$encodedProjectId = [Uri]::EscapeDataString($ProjectId)
$encodedTaskId = [Uri]::EscapeDataString($TaskId)

$plan = [ordered]@{
    schemaVersion = "orchestra.p10-working-set-installed-remote-handover-plan.v1"
    candidateManifestPath = $candidateManifest
    candidateManifestSha256 = $expectedCandidateManifestSha
    releaseVersion = $candidate.releaseVersion
    releaseChannel = $candidate.channel
    releaseOrdinal = $candidate.releaseOrdinal
    applicationPath = $application
    applicationSha256 = $candidate.applicationSha256
    sidecarSha256 = $candidate.sidecarSha256
    workerNodeId = $WorkerNodeId
    initialCheckpointManifestSha256 = $expectedCheckpointManifest
    remoteAttemptId = $RemoteAttemptId
    successorAttemptId = $SuccessorAttemptId
    successorRuntimeProfileId = $SuccessorRuntimeProfileId
    successorModelProfileId = $SuccessorModelProfileId
    successorDestination = $SuccessorDestination
    observesWorkerDisconnect = $true
    requiresProjectLeadHandover = $true
    requiresSuccessorCheckpoint = $true
    requiresTerminalSubmission = $true
    mutatesProjectState = $false
    timeoutSeconds = $TimeoutSeconds
}
if ($PlanOnly) {
    $plan | ConvertTo-Json -Depth 4
    return
}
if (-not $DedicatedAcceptanceInstallation) {
    throw "A real remote-handover observation requires -DedicatedAcceptanceInstallation."
}

Assert-FileSha256 -Path $application -Expected $candidate.applicationSha256 `
    -Label "Installed application"
Get-ExactProcess -ExecutablePath $application -ExecutableName "orchestra-app.exe" | Out-Null
$rendezvous = Read-Rendezvous -Path $rendezvousPath
$sidecarPath = Get-ProcessImagePath -ProcessId $rendezvous.processId
if ([IO.Path]::GetFileName($sidecarPath) -ne "orchestra-sidecar.exe") {
    throw "The rendezvous process is not Orchestra sidecar."
}
Assert-FileSha256 -Path $sidecarPath -Expected $candidate.sidecarSha256 `
    -Label "Installed sidecar"
Confirm-Handshake -Rendezvous $rendezvous
$initialWorker = Get-RemoteWorker -Rendezvous $rendezvous -ExpectedNodeId $WorkerNodeId
if ($initialWorker.connectionState -ne "online") {
    throw "The exact remote worker must be online before the disconnect observation."
}
$initialAudit = Read-WorkingSetAudit -Rendezvous $rendezvous `
    -EncodedProjectId $encodedProjectId -EncodedTaskId $encodedTaskId `
    -ExpectedTaskId $TaskId
$initialCheckpoint = Get-InitialCheckpoint -Audit $initialAudit `
    -ExpectedManifest $expectedCheckpointManifest `
    -ExpectedAgentId $RemoteLogicalAgentId -ExpectedAttemptId $RemoteAttemptId `
    -ExpectedRuntimeProfileId $RemoteRuntimeProfileId `
    -ExpectedModelProfileId $RemoteModelProfileId

[Console]::Error.WriteLine('{"stage":"waitingForRemoteWorkerDisconnect"}')
$deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
do {
    $worker = Get-RemoteWorker -Rendezvous $rendezvous -ExpectedNodeId $WorkerNodeId
    if ($worker.connectionState -eq "offline") {
        break
    }
    Start-Sleep -Milliseconds $PollMilliseconds
} while ([DateTime]::UtcNow -lt $deadline)
if ($worker.connectionState -ne "offline") {
    throw "The exact remote worker did not become offline before the deadline."
}

[Console]::Error.WriteLine('{"stage":"waitingForProjectLeadHandoverAndSuccessorSubmission"}')
$proof = $null
$finalAudit = $null
do {
    $finalAudit = Read-WorkingSetAudit -Rendezvous $rendezvous `
        -EncodedProjectId $encodedProjectId -EncodedTaskId $encodedTaskId `
        -ExpectedTaskId $TaskId
    $proof = Find-SuccessorProof -Audit $finalAudit -InitialCheckpoint $initialCheckpoint `
        -ExpectedAgentId $SuccessorLogicalAgentId `
        -ExpectedAttemptId $SuccessorAttemptId `
        -ExpectedRuntimeProfileId $SuccessorRuntimeProfileId `
        -ExpectedModelProfileId $SuccessorModelProfileId `
        -ExpectedDestination $SuccessorDestination
    if ($null -ne $proof) {
        break
    }
    Start-Sleep -Milliseconds $PollMilliseconds
} while ([DateTime]::UtcNow -lt $deadline)
if ($null -eq $proof) {
    throw "The exact successor handover, rehydration, checkpoint, and submission were not observed before the deadline."
}
$finalWorker = Get-RemoteWorker -Rendezvous $rendezvous -ExpectedNodeId $WorkerNodeId
if ($finalWorker.connectionState -ne "offline") {
    throw "The original remote worker reconnected before successor proof completed."
}
Assert-FileSha256 -Path $candidateManifest -Expected $expectedCandidateManifestSha `
    -Label "Frozen candidate release manifest at completion"
Assert-FileSha256 -Path $application -Expected $candidate.applicationSha256 `
    -Label "Installed application at completion"
Get-ExactProcess -ExecutablePath $application -ExecutableName "orchestra-app.exe" | Out-Null
Assert-FileSha256 -Path $sidecarPath -Expected $candidate.sidecarSha256 `
    -Label "Installed sidecar at completion"
Confirm-Handshake -Rendezvous $rendezvous

[ordered]@{
    schemaVersion = "orchestra.p10-working-set-installed-remote-handover.v1"
    result = "passed"
    candidateManifestSha256 = $expectedCandidateManifestSha
    releaseVersion = $candidate.releaseVersion
    releaseChannel = $candidate.channel
    releaseOrdinal = $candidate.releaseOrdinal
    applicationSha256 = $candidate.applicationSha256
    sidecarSha256 = $candidate.sidecarSha256
    workerNodeId = $WorkerNodeId
    initialCheckpointId = $initialCheckpoint.checkpointId
    initialCheckpointSequence = $initialCheckpoint.sequence
    initialCheckpointManifestSha256 = $expectedCheckpointManifest
    initialAssignmentGeneration = $initialCheckpoint.assignmentGeneration
    initialLeaseGeneration = $initialCheckpoint.leaseGeneration
    initialFence = $initialCheckpoint.fence
    remoteAttemptId = $RemoteAttemptId
    successorAttemptId = $SuccessorAttemptId
    handoverAssignmentGeneration = $proof.handoverAssignmentGeneration
    rehydrationReceiptId = $proof.rehydrationReceiptId
    rehydrationReceiptHash = $proof.rehydrationReceiptHash
    successorCheckpointId = $proof.successorCheckpointId
    successorCheckpointSequence = $proof.successorCheckpointSequence
    successorCheckpointManifestSha256 = $proof.successorCheckpointManifestSha256
    terminalSubmissionId = $proof.terminalSubmissionId
    initialAuditResponseSha256 = $initialAudit.responseSha256
    finalAuditResponseSha256 = $finalAudit.responseSha256
    remoteWorkerDisconnectsObserved = 1
    projectLeadHandoversObserved = 1
    successorRehydrationsObserved = 1
    successorCheckpointsObserved = 1
    terminalSubmissionsObserved = 1
    originalWorkerOfflineAtCompletion = $true
    projectStateMutationsByHarness = 0
} | ConvertTo-Json -Compress
