#Requires -Version 5.1

# Shared read-only candidate verification for Phase 10 installed acceptance observers.
$script:P10CanonicalSha256 = '^(?:sha256:)?[a-fA-F0-9]{64}$'
$script:P10MaximumCandidateManifestBytes = 1024 * 1024
$script:P10MaximumRendezvousBytes = 8 * 1024


function Resolve-P10AbsolutePath {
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


function Normalize-P10Sha256 {
    param(
        [Parameter(Mandatory = $true)][string] $Value,
        [Parameter(Mandatory = $true)][string] $Label
    )
    if ($Value -notmatch $script:P10CanonicalSha256) {
        throw "$Label must be one exact SHA-256 digest."
    }
    return ($Value -replace '^sha256:', '').ToLowerInvariant()
}


function Assert-P10FileSha256 {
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


function Read-P10CandidateManifest {
    param(
        [Parameter(Mandatory = $true)][string] $Path,
        [Parameter(Mandatory = $true)][string] $ExpectedSha256
    )
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw "The frozen candidate release manifest is unavailable."
    }
    $length = (Get-Item -LiteralPath $Path).Length
    if ($length -lt 1 -or $length -gt $script:P10MaximumCandidateManifestBytes) {
        throw "The frozen candidate release manifest is invalid."
    }
    Assert-P10FileSha256 -Path $Path -Expected $ExpectedSha256 `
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
        applicationSha256 = Normalize-P10Sha256 -Value ([string]$app[0].digest) `
            -Label "Release manifest app digest"
        sidecarSha256 = Normalize-P10Sha256 -Value ([string]$sidecar[0].digest) `
            -Label "Release manifest sidecar digest"
    }
}


function Get-P10ExactProcess {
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


function Get-P10ProcessImagePath {
    param([Parameter(Mandatory = $true)][int] $ProcessId)
    $process = Get-CimInstance Win32_Process -Filter "ProcessId = $ProcessId"
    if ($null -eq $process -or [string]::IsNullOrWhiteSpace([string]$process.ExecutablePath)) {
        throw "The rendezvous process image is unavailable."
    }
    return [IO.Path]::GetFullPath([string]$process.ExecutablePath)
}


function Read-P10Rendezvous {
    param([Parameter(Mandatory = $true)][string] $Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw "The installed sidecar rendezvous is unavailable."
    }
    $length = (Get-Item -LiteralPath $Path).Length
    if ($length -lt 1 -or $length -gt $script:P10MaximumRendezvousBytes) {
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


function Invoke-P10AuthenticatedGet {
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


function Confirm-P10Handshake {
    param([Parameter(Mandatory = $true)][object] $Rendezvous)
    $response = Invoke-P10AuthenticatedGet -Rendezvous $Rendezvous `
        -Path "/handshake" -TimeoutSec 5
    $body = $response.Content | ConvertFrom-Json
    if ([string]$body.instanceId -ne $Rendezvous.instanceId) {
        throw "The installed sidecar handshake did not bind the rendezvous instance."
    }
}


function Get-P10TextSha256 {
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
