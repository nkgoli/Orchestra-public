<#
.SYNOPSIS
Installs Orchestra from source on a Windows computer, then opens it.

.DESCRIPTION
One command takes a computer without developer tools to a running Orchestra:

1. find the build tools Orchestra needs, and install only the missing ones with WinGet;
2. download the source, or update an earlier download;
3. hand over to scripts\development-refresh-and-launch.ps1, which builds the app, prepares the
   agent tools, starts the local service and opens the app; and
4. add Orchestra to the Start menu.

Run it again to update, or to continue after a failure: finished steps are detected and skipped.
It never installs or signs in to a coding agent, and never changes project data. An unsuitable
Node.js is left alone; the build uses a private copy instead.

Everything runs inside functions, so piping this file to Invoke-Expression leaves the caller's
preferences unchanged and an error never closes their window. Dot-sourcing only defines the
functions, which is how the tests load it. Keep this file ASCII and compatible with Windows
PowerShell 5.1.

.PARAMETER SourceDirectory
Where the source lives. Defaults to the checkout that contains this script, or to
Orchestra-public in the user's profile when the script is run from the web.

.PARAMETER PlanOnly
Print what would happen as JSON and change nothing.

.EXAMPLE
irm https://raw.githubusercontent.com/nkgoli/Orchestra-public/main/install.ps1 | iex

.EXAMPLE
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -PlanOnly
#>

[CmdletBinding()]
param(
    [string] $SourceDirectory,
    [switch] $PlanOnly
)

# The pinned build Node. The version must match .nvmrc; the digest is from nodejs.org's SHASUMS256.txt.
function Get-OrchestraNodeRelease {
    return [pscustomobject]@{
        Version = '22.19.0'
        Name    = 'node-v22.19.0-win-x64'
        Url     = 'https://nodejs.org/dist/v22.19.0/node-v22.19.0-win-x64.zip'
        Sha256  = 'ea3fad0e67a991d8477d8c01344b56e69c676ccb733f065b22436994b1253f86'
    }
}

# Refuse computers the build cannot support before anything is installed on them.
function Assert-OrchestraPlatform {
    $architecture = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
    if ($env:OS -ne 'Windows_NT' -or $architecture -ne 'AMD64' -or [Environment]::OSVersion.Version.Build -lt 19041) {
        throw 'Orchestra needs x64 Windows 11, or x64 Windows 10 version 2004 or later.'
    }
}

# WinGet updates the saved PATH, not this window's. Append saved entries so the caller's own order wins.
function Update-OrchestraPath {
    $entries = @($env:Path -split ';')
    foreach ($scope in 'Machine', 'User') {
        $entries += @([Environment]::GetEnvironmentVariable('Path', $scope) -split ';')
    }
    $env:Path = @($entries | Where-Object { $_ } | Select-Object -Unique) -join ';'
}

function Test-OrchestraCommand {
    param([Parameter(Mandatory = $true)][string] $Name)
    return $null -ne (Get-Command $Name -CommandType Application -ErrorAction SilentlyContinue)
}

# Return Visual Studio installation paths that match the given vswhere filter.
function Find-OrchestraVisualStudio {
    param([Parameter(Mandatory = $true)][string[]] $Filter)
    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
    if (-not (Test-Path -LiteralPath $vswhere -PathType Leaf)) { return @() }
    return @(& $vswhere @Filter -property installationPath | Where-Object { $_ })
}

# The build links with MSVC and unsigns a Node copy with the SDK's SignTool, so both must be present.
function Test-OrchestraCppTools {
    $compilers = @(Find-OrchestraVisualStudio -Filter '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64')
    if ($compilers.Count -eq 0) { return $false }
    if ($env:ORCHESTRA_SIGNTOOL_PATH) { return $true }
    $kits = Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows Kits\Installed Roots' -ErrorAction SilentlyContinue
    if ($null -eq $kits -or $null -eq $kits.PSObject.Properties['KitsRoot10']) { return $false }
    return @(Get-Item -Path (Join-Path $kits.KitsRoot10 'bin\10.*\x64\signtool.exe') -ErrorAction SilentlyContinue).Count -gt 0
}

# Evergreen WebView2 records its version per machine or per user; 0.0.0.0 means it was removed.
function Test-OrchestraWebView {
    $client = 'Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
    foreach ($root in 'HKLM:\SOFTWARE\WOW6432Node', 'HKLM:\SOFTWARE', 'HKCU:\Software') {
        $entry = Get-ItemProperty -LiteralPath (Join-Path $root $client) -ErrorAction SilentlyContinue
        if ($null -ne $entry -and $null -ne $entry.PSObject.Properties['pv'] -and $entry.pv -and $entry.pv -ne '0.0.0.0') { return $true }
    }
    return $false
}

# Accept an installed Node only from the pinned major line, because the build embeds it in the service.
function Test-OrchestraNode {
    if (-not (Test-OrchestraCommand 'node.exe') -or -not (Test-OrchestraCommand 'npm.cmd')) { return $false }
    $installed = "$(& node.exe --version)".Trim()
    if ($installed -notmatch '^v(\d+\.\d+\.\d+)$') { return $false }
    $found = [version] $Matches[1]
    $pinned = [version] (Get-OrchestraNodeRelease).Version
    return $found.Major -eq $pinned.Major -and $found -ge $pinned
}

# Each prerequisite: a label for the person, its WinGet package, and whether it is ready now.
function Get-OrchestraPrerequisite {
    return @(
        [pscustomobject]@{ Id = 'git'; Label = 'Git'; Package = 'Git.Git'; Ready = (Test-OrchestraCommand 'git.exe') }
        [pscustomobject]@{ Id = 'rust'; Label = 'Rust'; Package = 'Rustlang.Rustup'; Ready = (Test-OrchestraCommand 'rustup.exe') }
        [pscustomobject]@{ Id = 'cpp'; Label = 'Visual Studio C++ build tools (a large download)'; Package = 'Microsoft.VisualStudio.2022.BuildTools'; Ready = (Test-OrchestraCppTools) }
        [pscustomobject]@{ Id = 'webview'; Label = 'Microsoft Edge WebView2'; Package = 'Microsoft.EdgeWebView2Runtime'; Ready = (Test-OrchestraWebView) }
        [pscustomobject]@{ Id = 'node'; Label = "Node.js $((Get-OrchestraNodeRelease).Version) (a private copy for Orchestra)"; Package = $null; Ready = (Test-OrchestraNode) }
    )
}

# Install one package. The caller checks the result by detection, because WinGet also returns
# nonzero when a package is already present or only a restart is pending.
function Invoke-OrchestraWinget {
    param([Parameter(Mandatory = $true)][string] $Package, [string] $Override)
    if (-not (Test-OrchestraCommand 'winget.exe')) {
        throw 'WinGet is missing. Install "App Installer" from the Microsoft Store, then run this command again.'
    }
    $arguments = @('install', '--id', $Package, '--exact', '--source', 'winget', '--accept-package-agreements', '--accept-source-agreements')
    if ($Override) { $arguments += @('--override', $Override) } else { $arguments += '--silent' }
    & winget.exe @arguments | Out-Host
    return $LASTEXITCODE
}

# Add the C++ workload. WinGet will not change Build Tools that are already installed, so use their own installer then.
function Install-OrchestraCppTools {
    $workload = '--add Microsoft.VisualStudio.Workload.VCTools --includeRecommended --passive --norestart'
    $existing = @(Find-OrchestraVisualStudio -Filter '-products', 'Microsoft.VisualStudio.Product.BuildTools', '-latest')
    if ($existing.Count -eq 0) {
        return Invoke-OrchestraWinget -Package 'Microsoft.VisualStudio.2022.BuildTools' -Override "--wait $workload"
    }
    $setup = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\setup.exe'
    $process = Start-Process -FilePath $setup -ArgumentList "modify --installPath `"$($existing[0])`" $workload" -Verb RunAs -Wait -PassThru
    return $process.ExitCode
}

# Put the pinned Node on this process's PATH only, downloading and verifying it once.
function Install-OrchestraNode {
    $release = Get-OrchestraNodeRelease
    $cache = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'OrchestraDevelopmentCache\v1\node'
    $destination = Join-Path $cache $release.Name
    if (-not (Test-Path -LiteralPath (Join-Path $destination 'node.exe') -PathType Leaf)) {
        $staging = Join-Path $cache ('.' + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Force -Path $staging | Out-Null
        try {
            $archive = Join-Path $staging 'node.zip'
            Invoke-WebRequest -Uri $release.Url -OutFile $archive -UseBasicParsing
            if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $release.Sha256) {
                throw 'The Node.js download did not match its published checksum. Run this command again.'
            }
            Expand-OrchestraArchive -Archive $archive -Destination $staging
            # A rename makes the copy appear complete or not at all.
            Move-Item -LiteralPath (Join-Path $staging $release.Name) -Destination $destination
        } finally {
            Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
    $env:Path = "$destination;$env:Path"
}

function Expand-OrchestraArchive {
    param([Parameter(Mandatory = $true)][string] $Archive, [Parameter(Mandatory = $true)][string] $Destination)
    & (Join-Path $env:SystemRoot 'System32\tar.exe') -xf $Archive -C $Destination
    if ($LASTEXITCODE -ne 0) { throw 'The Node.js download could not be unpacked. Run this command again.' }
}

# Install what is missing, then detect again so every reported success is a tool that was found.
function Install-OrchestraPrerequisite {
    param([Parameter(Mandatory = $true)] $Prerequisite)
    Write-Host "Installing $($Prerequisite.Label)..."
    if ($Prerequisite.Id -eq 'node') {
        Install-OrchestraNode
        $exitCode = 0
    } elseif ($Prerequisite.Id -eq 'cpp') {
        $exitCode = Install-OrchestraCppTools
    } else {
        $exitCode = Invoke-OrchestraWinget -Package $Prerequisite.Package
    }
    Update-OrchestraPath
    $current = Get-OrchestraPrerequisite | Where-Object { $_.Id -eq $Prerequisite.Id }
    if (-not $current.Ready) {
        throw "$($Prerequisite.Label) could not be installed (exit code $exitCode). Restart Windows if an installer asked for it, then run this command again."
    }
}

# Decide what to do with the source folder without changing it.
#   use:   the checkout this script was run from, built exactly as it is
#   clone: a new or empty folder
#   update: an earlier download
function Get-OrchestraSource {
    param([string] $Requested, [string] $ScriptDirectory)
    $marker = 'scripts\development-refresh-and-launch.ps1'
    if (-not $Requested -and $ScriptDirectory -and (Test-Path -LiteralPath (Join-Path $ScriptDirectory $marker) -PathType Leaf)) {
        return [pscustomobject]@{ Path = $ScriptDirectory; Action = 'use' }
    }
    $path = if ($Requested) {
        $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Requested)
    } else {
        Join-Path ([Environment]::GetFolderPath('UserProfile')) 'Orchestra-public'
    }
    if (-not (Test-Path -LiteralPath $path)) { return [pscustomobject]@{ Path = $path; Action = 'clone' } }
    if (Test-Path -LiteralPath (Join-Path $path $marker) -PathType Leaf) {
        $action = if (Test-Path -LiteralPath (Join-Path $path '.git')) { 'update' } else { 'use' }
        return [pscustomobject]@{ Path = $path; Action = $action }
    }
    if ((Test-Path -LiteralPath $path -PathType Container) -and @(Get-ChildItem -LiteralPath $path -Force).Count -eq 0) {
        return [pscustomobject]@{ Path = $path; Action = 'clone' }
    }
    throw "$path already exists and isn't an Orchestra checkout. Move it, or choose another folder with -SourceDirectory."
}

# Download or fast-forward the source. Local edits and other branches are built as they are, never overwritten.
function Update-OrchestraSource {
    param([Parameter(Mandatory = $true)] $Source)
    if ($Source.Action -eq 'clone') {
        Write-Host "Downloading Orchestra to $($Source.Path)..."
        & git.exe clone --config core.longpaths=true https://github.com/nkgoli/Orchestra-public.git $Source.Path | Out-Host
        if ($LASTEXITCODE -ne 0) { throw 'Orchestra could not be downloaded. Check your connection, then run this command again.' }
    } elseif ($Source.Action -eq 'update') {
        $branch = "$(& git.exe -C $Source.Path branch --show-current)".Trim()
        $changes = @(& git.exe -C $Source.Path status --porcelain --untracked-files=no)
        if ($LASTEXITCODE -ne 0) { throw "Git could not read $($Source.Path)." }
        if ($branch -ne 'main' -or $changes.Count -gt 0) {
            Write-Host "$($Source.Path) has local changes or another branch checked out, so it is built as it is."
            return
        }
        Write-Host "Updating $($Source.Path)..."
        & git.exe -C $Source.Path pull --ff-only origin main | Out-Host
        if ($LASTEXITCODE -ne 0) { throw "$($Source.Path) could not be updated. See Git's message above, then run this command again." }
    }
}

# Install the repository's pinned Rust for the MSVC linker, whatever this computer's default host is.
function Install-OrchestraRustToolchain {
    param([Parameter(Mandatory = $true)][string] $Path)
    $pinned = Get-Content -Raw -LiteralPath (Join-Path $Path 'rust-toolchain.toml')
    if ($pinned -notmatch '(?m)^\s*channel\s*=\s*"([^"]+)"') { throw 'rust-toolchain.toml does not name a Rust version.' }
    $toolchain = "$($Matches[1])-x86_64-pc-windows-msvc"
    & rustup.exe toolchain install $toolchain --profile minimal --component rustfmt --component clippy --no-self-update | Out-Host
    if ($LASTEXITCODE -ne 0) { throw 'Rust could not be prepared. Check your connection, then run this command again.' }
    return $toolchain
}

# Build, prepare the agent tools, start the service and open the app. A separate process keeps its exit out of this window.
function Invoke-OrchestraBuild {
    param([Parameter(Mandatory = $true)][string] $Path, [Parameter(Mandatory = $true)][string] $Toolchain)
    $previous = $env:RUSTUP_TOOLCHAIN
    try {
        $env:RUSTUP_TOOLCHAIN = $Toolchain
        $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
        & $powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Path 'scripts\development-refresh-and-launch.ps1') | Out-Host
        if ($LASTEXITCODE -ne 0) { throw 'Orchestra did not finish building. See the message above, then run this command again. Finished steps are skipped.' }
    } finally {
        $env:RUSTUP_TOOLCHAIN = $previous
    }
}

# A source build has no installer entry, so give the person a way to reopen it.
function New-OrchestraShortcut {
    param([Parameter(Mandatory = $true)][string] $Path)
    $shell = New-Object -ComObject WScript.Shell
    $shortcut = $shell.CreateShortcut((Join-Path ([Environment]::GetFolderPath('Programs')) 'Orchestra Development.lnk'))
    $shortcut.TargetPath = Join-Path $Path 'target\debug\orchestra-app.exe'
    $shortcut.WorkingDirectory = $Path
    $shortcut.Description = 'Orchestra, built from source'
    $shortcut.Save()
}

# Run the whole installation, or describe it with -PlanOnly.
function Install-Orchestra {
    param([string] $SourceDirectory, [string] $ScriptDirectory, [switch] $PlanOnly)
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'
    Set-StrictMode -Version Latest

    Assert-OrchestraPlatform
    # The refresh would refuse later; stop before installing anything from inside an agent's Task.
    if ($env:ORCHESTRA_AGENT_BRIDGE_URL -or $env:ORCHESTRA_AGENT_BRIDGE_TOKEN) {
        throw 'Run the installer from a PowerShell window outside Orchestra.'
    }
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $originalPath = $env:Path
    try {
        Update-OrchestraPath
        $source = Get-OrchestraSource -Requested $SourceDirectory -ScriptDirectory $ScriptDirectory
        $missing = @(Get-OrchestraPrerequisite | Where-Object { -not $_.Ready })
        if ($PlanOnly) {
            return [pscustomobject]@{
                sourceDirectory = $source.Path
                sourceAction    = $source.Action
                install         = @($missing | ForEach-Object { $_.Id })
            } | ConvertTo-Json
        }

        if ($missing.Count -gt 0) {
            Write-Host 'Orchestra needs these tools, and will install them now under their own licenses:'
            foreach ($item in $missing) { Write-Host "  - $($item.Label)" }
            Write-Host 'Windows may ask for permission.'
            foreach ($item in $missing) { Install-OrchestraPrerequisite -Prerequisite $item }
        }
        Update-OrchestraSource -Source $source
        $toolchain = Install-OrchestraRustToolchain -Path $source.Path
        Write-Host 'Building Orchestra and preparing its agent tools. The first time takes a while...'
        Invoke-OrchestraBuild -Path $source.Path -Toolchain $toolchain
        # Orchestra is already running, so a blocked Start menu must not report a failed installation.
        try {
            New-OrchestraShortcut -Path $source.Path
            Write-Host 'Orchestra is ready and open. Next time, open "Orchestra Development" from Start.'
        } catch {
            Write-Warning 'Orchestra is ready and open, but it could not be added to the Start menu.'
        }
        Write-Host 'To update Orchestra, run the install command again.'
    } finally {
        $env:Path = $originalPath
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    Install-Orchestra -SourceDirectory $SourceDirectory -ScriptDirectory $PSScriptRoot -PlanOnly:$PlanOnly
}
