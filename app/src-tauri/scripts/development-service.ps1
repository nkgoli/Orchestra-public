<# Verified, bounded lifecycle for the explicit Development refresh. Never reset application data. #>

# ADR-329: observe the native resolver's target or its deferred legacy location.
# The desktop owns migration; discovery never creates or moves a data directory.
function Get-DevelopmentDataRoot {
    [CmdletBinding()]
    param(
        [string] $TargetRoot = (Join-Path ([Environment]::GetFolderPath('UserProfile')) '.orchestra'),
        [string] $LegacyRoot = (Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Orchestra')
    )
    if (Test-Path -LiteralPath $TargetRoot) { return $TargetRoot }
    $legacy = Get-Item -LiteralPath $LegacyRoot -Force -ErrorAction SilentlyContinue
    if ($null -ne $legacy -and $legacy.PSIsContainer -and
        -not ($legacy.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $LegacyRoot }
    return $TargetRoot
}

# Read only the native install/rendezvous records; hold the exact process handle
# and authenticate its loopback listener before granting it stop authority.
function Get-DevelopmentService {
    [CmdletBinding()]
    param([string] $DataRoot,
        [ValidateRange(0, 60)][int] $MissingListenerWaitSeconds = 5)
    if ([string]::IsNullOrEmpty($DataRoot)) { $DataRoot = Get-DevelopmentDataRoot }
    $rendezvousPath = Join-Path $DataRoot 'rendezvous.json'
    if (-not (Test-Path -LiteralPath $rendezvousPath)) { return $null }
    $rendezvous = Get-Content -Raw -LiteralPath $rendezvousPath | ConvertFrom-Json
    if ($rendezvous.pid -le 0 -or $rendezvous.port -lt 1 -or $rendezvous.port -gt 65535 -or $rendezvous.sessionToken.Length -lt 32) { throw 'Invalid service rendezvous.' }
    $process = Get-Process -Id $rendezvous.pid -ErrorAction SilentlyContinue
    if ($null -eq $process) { return $null }
    try {
        $null = $process.Handle # Pin process identity before any later wait or legacy termination.
        $installRoot = [IO.Path]::GetFullPath((Join-Path $DataRoot 'install'))
        $descriptor = Get-Content -Raw -LiteralPath (Join-Path $installRoot 'current.json') | ConvertFrom-Json
        if ($descriptor.trustMode -ne 'development') { throw 'Development refresh cannot stop a release service.' }
        $helper = [IO.Path]::GetFullPath((Join-Path $installRoot $descriptor.helperRelativePath))
        if (-not $helper.StartsWith($installRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase) -or
            -not [string]::Equals($process.Path, $helper, [StringComparison]::OrdinalIgnoreCase)) { throw 'Service process does not match its installed executable.' }
        $digest = (Get-FileHash -LiteralPath $helper -Algorithm SHA256).Hash.ToLowerInvariant()
        if (('sha256:' + $digest) -ne $descriptor.helperSha256) { throw 'Installed service digest does not match.' }
        $listeners = @()
        try {
            $listeners = @(Get-NetTCPConnection -LocalPort $rendezvous.port -State Listen -ErrorAction Stop)
        } catch {
            # Windows PowerShell reports an empty CIM result as an error. Keep
            # permission/CIM failures distinct from a listener that has closed.
            if ($_.FullyQualifiedErrorId -notlike 'CmdletizationQuery_NotFound*') { throw }
        }
        if ($listeners.Count -eq 0) {
            if ($process.WaitForExit($MissingListenerWaitSeconds * 1000)) {
                $process.Dispose()
                return $null
            }
            throw 'The verified Orchestra service is still running without a listener. Shutdown may be stuck; inspect Orchestra diagnostics. The process was not force-stopped.'
        }
        if (-not ($listeners | Where-Object { $_.OwningProcess -eq $process.Id -and $_.LocalAddress -eq '127.0.0.1' })) { throw 'Service listener does not match the process.' }
        $uri = 'http://127.0.0.1:' + $rendezvous.port
        $headers = @{ 'X-Orchestra-Session' = $rendezvous.sessionToken }
        $identity = Invoke-RestMethod -Uri ($uri + '/handshake') -Headers $headers -TimeoutSec 5 -MaximumRedirection 0
        if ($identity.instanceId -ne $rendezvous.instanceId) { throw 'Service instance changed.' }
        $gracefulStop = ($identity.capabilities.PSObject.Properties.Name -contains 'gracefulServiceStop' -and $identity.capabilities.gracefulServiceStop -eq $true)
        $busy = $false
        if ($gracefulStop) {
            $status = Invoke-RestMethod -Uri ($uri + '/local/service/status') -Headers $headers -TimeoutSec 5 -MaximumRedirection 0
            if ($status.instanceId -ne $identity.instanceId) { throw 'Service instance changed.' }
            $busy = $status.busy -or $status.stopping
        }
        return [pscustomobject]@{ Busy = $busy; Process = $process; InstanceId = $identity.instanceId; Uri = $uri; Headers = $headers; Digest = $digest; GracefulStop = $gracefulStop }
    } catch {
        $process.Dispose()
        throw
    }
}

# Legacy termination is an explicit migration option, never a timeout fallback.
function Stop-DevelopmentService {
    [CmdletBinding()]
    param($Service, [switch] $StopLegacyService, [ValidateRange(1, 120)][int] $TimeoutSeconds = 60)
    if ($null -eq $Service) { return }
    if ($Service.Process.HasExited) { return }
    if (-not $Service.GracefulStop) {
        if (-not $StopLegacyService) { throw 'This older service cannot stop gracefully. Let its Tasks finish, then rerun with -StopLegacyService once to upgrade it.' }
        Write-Warning 'Stopping the verified legacy service process for this one-time upgrade. Unfinished work will require recovery.'
        $Service.Process.Kill()
    } else {
        $headers = $Service.Headers.Clone()
        $headers['Idempotency-Key'] = [guid]::NewGuid().ToString()
        $body = @{ instanceId = $Service.InstanceId } | ConvertTo-Json -Compress
        try {
            $receipt = Invoke-RestMethod -Method Post -Uri ($Service.Uri + '/local/service/stop') -Headers $headers -Body $body -ContentType 'application/json' -TimeoutSec 10 -MaximumRedirection 0
        } catch {
            throw 'Service stop was refused or could not be confirmed. Let active Tasks finish and retry. The service was not force-stopped.'
        }
        if ($receipt.instanceId -ne $Service.InstanceId -or $receipt.status -ne 'stopping') { throw 'Service stop receipt did not match.' }
    }
    if (-not $Service.Process.WaitForExit($TimeoutSeconds * 1000)) { throw 'Service shutdown timed out. The existing process was not force-stopped; inspect its diagnostics before retrying.' }
    if ($Service.GracefulStop -and $Service.Process.ExitCode -ne 0) { throw 'Service shutdown failed; inspect its diagnostics before retrying.' }
    Write-Host 'Orchestra service stopped.'
}

# Success means the authenticated running image equals this build, not just a
# window opening or a rendezvous left behind by a previous instance.
function Wait-DevelopmentService {
    [CmdletBinding()]
    param([Parameter(Mandatory = $true)][string] $ExpectedBinary, [string] $PreviousInstanceId,
        [string] $DataRoot,
        [ValidateRange(1, 180)][int] $TimeoutSeconds = 120)
    $expectedDigest = (Get-FileHash -LiteralPath $ExpectedBinary -Algorithm SHA256).Hash.ToLowerInvariant()
    $deadline = [Diagnostics.Stopwatch]::StartNew()
    do {
        $service = $null
        # An automatic root is resolved on every poll: startup may rename the
        # legacy folder after this wait begins. An explicit root stays exact.
        try { $service = Get-DevelopmentService -DataRoot $DataRoot -MissingListenerWaitSeconds 0 } catch { }
        if ($null -ne $service) {
            try {
                if ($service.InstanceId -eq $PreviousInstanceId -or $service.Digest -ne $expectedDigest -or -not $service.GracefulStop) { throw 'The launched desktop connected to an old or different service build.' }
                Write-Host ('Verified rebuilt Orchestra service (PID ' + $service.Process.Id + ').')
                return
            } finally { $service.Process.Dispose() }
        }
        Start-Sleep -Milliseconds 500
    } while ($deadline.Elapsed.TotalSeconds -lt $TimeoutSeconds)
    throw 'The rebuilt service did not become ready. Inspect Orchestra diagnostics; launch has not been verified.'
}
