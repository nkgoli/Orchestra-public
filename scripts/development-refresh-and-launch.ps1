<# Stop the Development desktop and service, refresh changed inputs, rebuild and verify both. PrepareOnly leaves them running. #>

[CmdletBinding()]
param(
    [string] $CacheRoot = (Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'OrchestraDevelopmentCache\v1'),
    [switch] $PrepareOnly,
    [switch] $ForceRefresh,
    [switch] $StopLegacyService
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$repositoryRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$appBinary = Join-Path $repositoryRoot 'target\debug\orchestra-app.exe'
if (-not $PrepareOnly) {
    # A managed turn depends on the shell's native brokers. Run a host rebuild
    # externally; preparation alone remains safe from a Task's environment.
    if ($env:ORCHESTRA_AGENT_BRIDGE_URL -or $env:ORCHESTRA_AGENT_BRIDGE_TOKEN) {
        throw 'Run the Development rebuild from an external PowerShell window, after the Orchestra Task has reported its result. Use -PrepareOnly for in-Task preparation.'
    }
    . (Join-Path $repositoryRoot 'app\src-tauri\scripts\stop-development-app.ps1')
    . (Join-Path $repositoryRoot 'app\src-tauri\scripts\development-service.ps1')
    . (Join-Path $repositoryRoot 'app\src-tauri\scripts\development-application.ps1')
    $previousService = Get-DevelopmentService
    try {
        # Refuse an unsupported legacy stop before closing the desktop.
        if ($null -ne $previousService -and -not $previousService.GracefulStop -and -not $StopLegacyService) {
            throw 'This older service cannot stop gracefully. Let its Tasks finish, then rerun with -StopLegacyService once to upgrade it.'
        }
        if ($null -ne $previousService -and $previousService.Busy) { throw 'Orchestra has active work. Let its Tasks finish before rebuilding.' }
        Stop-DevelopmentAppForBuild -AppBinary $appBinary -IncludeOtherCheckouts
        Stop-DevelopmentService -Service $previousService -StopLegacyService:$StopLegacyService
        $previousInstanceId = if ($null -ne $previousService) { $previousService.InstanceId } else { '' }
    } finally {
        if ($null -ne $previousService) { $previousService.Process.Dispose() }
    }
}
$resolvedCacheRoot = [IO.Path]::GetFullPath($CacheRoot)
$cachePathRoot = [IO.Path]::GetPathRoot($resolvedCacheRoot)
if ($resolvedCacheRoot -eq $cachePathRoot) {
    throw 'The Development dependency cache must not be a filesystem root.'
}

# Resolve the active toolchain once so refresh helpers use the same npm installation.
$node = Get-Command 'node.exe' -ErrorAction Stop
$npm = Get-Command 'npm.cmd' -ErrorAction Stop
$npmCliCandidates = @(
    (Join-Path (Split-Path -Parent $npm.Source) 'node_modules\npm\bin\npm-cli.js'),
    [Environment]::GetEnvironmentVariable('npm_execpath', 'Process')
)
$npmCli = $npmCliCandidates |
    Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) -and ([IO.Path]::GetFileName($_) -ieq 'npm-cli.js') } |
    Select-Object -First 1
if (-not $npmCli) {
    throw 'The npm JavaScript CLI could not be resolved from the active npm command.'
}
$packageLock = Join-Path $repositoryRoot 'package-lock.json'
$workspaceModules = Join-Path $repositoryRoot 'node_modules'
$workspaceStamp = Join-Path $workspaceModules '.orchestra-workspace-lock'
$npmCache = Join-Path $resolvedCacheRoot 'npm'
$requiredWorkspaceFiles = @(
    (Join-Path $workspaceModules '.bin\tauri.cmd'),
    (Join-Path $workspaceModules '.bin\vite.cmd'),
    (Join-Path $workspaceModules 'typescript\package.json')
)

# A lock digest plus essential tool files permits reuse; force refresh bypasses this shortcut.
New-Item -ItemType Directory -Force -Path $npmCache | Out-Null
$lockDigest = (Get-FileHash -LiteralPath $packageLock -Algorithm SHA256).Hash.ToLowerInvariant()
$installedDigest = if (Test-Path -LiteralPath $workspaceStamp) {
    (Get-Content -Raw -LiteralPath $workspaceStamp).Trim()
} else {
    ''
}
$workspaceReady = $installedDigest -eq $lockDigest
foreach ($requiredFile in $requiredWorkspaceFiles) {
    if (-not (Test-Path -LiteralPath $requiredFile -PathType Leaf)) {
        $workspaceReady = $false
    }
}
if ($ForceRefresh) {
    $workspaceReady = $false
}

# Keep cache routing local to this invocation and restore the caller’s environment in finally.
$priorDependencyCache = [Environment]::GetEnvironmentVariable('ORCHESTRA_DEVELOPMENT_DEPENDENCY_CACHE', 'Process')
$priorNpmCache = [Environment]::GetEnvironmentVariable('npm_config_cache', 'Process')
$priorDevelopmentNpmCli = [Environment]::GetEnvironmentVariable('ORCHESTRA_DEVELOPMENT_NPM_CLI', 'Process')
try {
    $env:ORCHESTRA_DEVELOPMENT_DEPENDENCY_CACHE = $resolvedCacheRoot
    $env:ORCHESTRA_DEVELOPMENT_NPM_CLI = [IO.Path]::GetFullPath($npmCli)
    $env:npm_config_cache = $npmCache

    if (-not $workspaceReady) {
        Write-Host 'Refreshing lockfile-owned workspace packages from the persistent Development cache...'
        & $npm.Source ci --ignore-scripts --prefer-offline --cache $npmCache --prefix $repositoryRoot
        if ($LASTEXITCODE -ne 0) {
            throw "Workspace dependency refresh failed with exit code $LASTEXITCODE."
        }
        Set-Content -LiteralPath $workspaceStamp -Value $lockDigest -NoNewline
    } else {
        Write-Host 'Workspace packages unchanged.'
    }

    $refreshArguments = @((Join-Path $repositoryRoot 'scripts\development-refresh.mjs'))
    if ($ForceRefresh) {
        $refreshArguments += '--force'
    }
    & $node.Source @refreshArguments
    if ($LASTEXITCODE -ne 0) {
        throw "Development artifact refresh failed with exit code $LASTEXITCODE."
    }

    if ($PrepareOnly) {
        Write-Host 'Development inputs are ready; launch was skipped.'
        exit 0
    }

    Write-Host 'Building the unpackaged Orchestra Development app from refreshed inputs...'
    Push-Location $repositoryRoot
    try {
        & $npm.Source run tauri --workspace '@orchestra/app' -- build --debug --no-bundle --features development-bundle --config src-tauri/tauri.development.conf.json
        if ($LASTEXITCODE -ne 0) {
            throw "Orchestra Development build exited with code $LASTEXITCODE."
        }
        if (-not (Test-Path -LiteralPath $appBinary -PathType Leaf)) {
            throw 'The unpackaged Orchestra Development executable is missing.'
        }
        # Installation is an explicit preparation step, never work hidden behind the
        # app's opening screen. An unchanged activation receipt skips the full audit.
        $runtimePackRoot = Join-Path $repositoryRoot 'app\src-tauri\resources\agent-runtime-packs'
        $runtimePreparation = Start-Process -FilePath $appBinary -ArgumentList @(
            '--prepare-development-agent-dependencies-from',
            ('"{0}"' -f $runtimePackRoot)
        ) -Wait -PassThru -WindowStyle Hidden
        if ($runtimePreparation.ExitCode -ne 0) {
            throw "Development runtime preparation exited with code $($runtimePreparation.ExitCode)."
        }
        Write-Host 'Launching Orchestra Development without packaging or reinstalling...'
        # Return the external terminal to its prompt after opening the GUI.
        $launchedApp = Start-DevelopmentApplication -AppBinary $appBinary -WorkingDirectory $repositoryRoot
        Write-Host "Orchestra Development opened (PID $($launchedApp.Id)); verifying service..."
        try {
            Wait-DevelopmentService -ExpectedBinary (Join-Path $repositoryRoot 'app\src-tauri\binaries\orchestra-sidecar-x86_64-pc-windows-msvc.exe') -PreviousInstanceId $previousInstanceId
            if ($launchedApp.HasExited) { throw 'The rebuilt desktop exited before launch verification completed.' }
        } finally { $launchedApp.Dispose() }
    } finally {
        Pop-Location
    }
} finally {
    if ($null -eq $priorDependencyCache) {
        Remove-Item Env:ORCHESTRA_DEVELOPMENT_DEPENDENCY_CACHE -ErrorAction SilentlyContinue
    } else {
        $env:ORCHESTRA_DEVELOPMENT_DEPENDENCY_CACHE = $priorDependencyCache
    }
    if ($null -eq $priorNpmCache) {
        Remove-Item Env:npm_config_cache -ErrorAction SilentlyContinue
    } else {
        $env:npm_config_cache = $priorNpmCache
    }
    if ($null -eq $priorDevelopmentNpmCli) {
        Remove-Item Env:ORCHESTRA_DEVELOPMENT_NPM_CLI -ErrorAction SilentlyContinue
    } else {
        $env:ORCHESTRA_DEVELOPMENT_NPM_CLI = $priorDevelopmentNpmCli
    }
}
