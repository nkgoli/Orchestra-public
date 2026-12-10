<# Release one checkout's Development executable through native Quit, preserving the independent sidecar. #>

# Window close hides Orchestra to its tray, so CloseMainWindow cannot release the binary.
# Keep Windows process handling here, underneath the native-shell boundary.
function Stop-DevelopmentAppForBuild {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)]
        [string] $AppBinary,
        [ValidateRange(1, 60)]
        [int] $TimeoutSeconds = 15,
        [switch] $IncludeOtherCheckouts
    )

    $resolvedBinary = [IO.Path]::GetFullPath($AppBinary)
    $processName = [IO.Path]::GetFileNameWithoutExtension($resolvedBinary)
    $targets = @(Get-Process -Name $processName -ErrorAction SilentlyContinue | Where-Object {
        $_.Path -and ($IncludeOtherCheckouts -or [string]::Equals($_.Path, $resolvedBinary, [StringComparison]::OrdinalIgnoreCase))
    })
    foreach ($target in $targets) {
        if ($target.HasExited) { continue }
        Write-Host "Requesting Quit Orchestra for Development app PID $($target.Id)..."
        $deadline = [Diagnostics.Stopwatch]::StartNew()
        $request = Start-Process -FilePath $target.Path -ArgumentList @(
            '--quit-for-rebuild', [string]$target.Id
        ) -WindowStyle Hidden -PassThru
        try {
            if (-not $request.WaitForExit($TimeoutSeconds * 1000)) {
                # This is only our disposable quit-request helper, never the app or its children.
                $request.Kill()
                $null = $request.WaitForExit(1000)
                throw 'The Development quit request timed out. Choose Quit Orchestra from the system tray, then run the rebuild again.'
            }
            if ($request.ExitCode -ne 0) {
                throw "The Development quit request failed (exit $($request.ExitCode)). Choose Quit Orchestra from the system tray, then run the rebuild again."
            }
            $remainingMs = [Math]::Max(0, $TimeoutSeconds * 1000 - [int]$deadline.ElapsedMilliseconds)
            if (-not $target.WaitForExit($remainingMs)) {
                throw 'Orchestra is still running. This older or unresponsive build must be exited using system tray > Quit Orchestra before rebuilding. Closing its window only hides it.'
            }
        } finally {
            $request.Dispose()
            $target.Dispose()
        }
    }
    if (Test-Path -LiteralPath $resolvedBinary -PathType Leaf) {
        # Prove replacement is possible before paying for a build. Also catches a
        # competing relaunch or another program still holding the executable open.
        try {
            $file = [IO.File]::Open($resolvedBinary, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
            $file.Dispose()
        } catch {
            throw 'The Development executable is still locked or not writable. Quit Orchestra from the system tray and retry after the file is released.'
        }
    }
}
