<# Install or update the unsigned Windows portable preview from GitHub Releases. -Uninstall works offline. #>
[CmdletBinding()]
param([string] $ArchivePath, [switch] $NoLaunch, [switch] $Uninstall)

# Only the fixed public repository selects downloadable bytes. Both tag and asset digest are bound to one response.
function Get-OrchestraPortableRelease {
    $repository = 'nkgoli/Orchestra-public'
    $release = Invoke-RestMethod -Uri "https://api.github.com/repos/$repository/releases/latest" -Headers @{ 'User-Agent' = 'Orchestra-Portable-Setup' }
    $tag = $release.tag_name
    if ($tag -notmatch '^portable-v\d+\.\d+\.\d+\.\d+$') { throw 'The latest release is not a Windows portable build. See the releases page.' }
    $name = 'Orchestra-windows-x64.zip'
    $assets = @($release.assets | Where-Object { $_.name -ceq $name })
    $url = "https://github.com/$repository/releases/download/$tag/$name"
    if ($assets.Count -ne 1 -or $assets[0].browser_download_url -cne $url -or $assets[0].digest -cnotmatch '^sha256:([a-f0-9]{64})$') {
        throw 'GitHub did not return a complete Windows ZIP and SHA-256 digest for this release.'
    }
    return [pscustomobject]@{ Tag = $tag; Name = $name; Url = $url; Digest = $Matches[1] }
}

# Delete only an owned child of the expected install root. Windows PowerShell 5.1 must never recurse through a junction.
function Remove-OrchestraPortableDirectory {
    param([string] $Root, [string] $Path)
    $child = Get-Item -Force -LiteralPath $Path
    if ($child.Parent.FullName -ne $Root -or ($child.Name -notmatch '^(?:portable-v\d+\.\d+\.\d+\.\d+-[a-f0-9]{12}|stage-[a-f0-9]{32})$')) {
        throw 'Unexpected portable setup directory.'
    }
    $pending = New-Object 'System.Collections.Generic.Stack[System.IO.DirectoryInfo]'
    $pending.Push($child)
    while ($pending.Count) {
        $directory = $pending.Pop()
        if ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Linked directory in portable installation: $directory" }
        foreach ($entry in $directory.EnumerateFileSystemInfos()) {
            if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Linked file in portable installation: $entry" }
            if ($entry -is [IO.DirectoryInfo]) { $pending.Push($entry) }
        }
    }
    Remove-Item -LiteralPath $child.FullName -Recurse -Force
}

# The Start menu points at a complete version. A source build has its own shortcut.
function Set-OrchestraPortableShortcuts {
    param([string] $Destination, [string] $Programs, [switch] $Remove)
    $shell = New-Object -ComObject WScript.Shell
    foreach ($name in 'Orchestra Portable','Update Orchestra Portable','Uninstall Orchestra Portable') {
        $path = Join-Path $Programs "$name.lnk"
        if ($Remove) {
            if (Test-Path -LiteralPath $path -PathType Leaf) { Remove-Item -LiteralPath $path }
            continue
        }
        $shortcut = $shell.CreateShortcut($path)
        if ($name -eq 'Orchestra Portable') {
            $shortcut.TargetPath = Join-Path $Destination 'orchestra-app.exe'
            # Descendants can outlive the desktop. Keep their working directory outside every removable version.
            $shortcut.WorkingDirectory = [Environment]::GetFolderPath('LocalApplicationData')
        } else {
            $script = if ($name -like 'Update*') { 'Install-Orchestra.ps1' } else { 'Uninstall-Orchestra.ps1' }
            $shortcut.TargetPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
            $shortcut.Arguments = '-NoProfile -ExecutionPolicy RemoteSigned -File "' + (Join-Path $Destination "setup\$script") + '"'
            $shortcut.WorkingDirectory = $Programs
        }
        $shortcut.Save()
    }
}

function Expand-OrchestraPortable {
    param($Release, [string] $Root, [string] $Destination, [string] $ArchivePath, [string] $ScriptDirectory)
    $stage = Join-Path $Root ('stage-' + [guid]::NewGuid().ToString('N'))
    $unpacked = Join-Path $stage 'unpacked'
    [IO.Directory]::CreateDirectory($stage) | Out-Null
    try {
        if (-not $ArchivePath) {
            foreach ($directory in @($ScriptDirectory, (Get-Location).Path)) {
                if ($directory -and (Test-Path -LiteralPath (Join-Path $directory $Release.Name) -PathType Leaf)) {
                    $candidate = Join-Path $directory $Release.Name
                    if ((Get-FileHash -LiteralPath $candidate).Hash -eq $Release.Digest) { $ArchivePath = $candidate; break }
                }
            }
        }
        if (-not $ArchivePath) {
            $ArchivePath = Join-Path $stage $Release.Name
            Write-Host "Downloading $($Release.Tag)..."
            & curl.exe --fail --location --retry 2 --output $ArchivePath $Release.Url
            if ($LASTEXITCODE -ne 0) { throw 'Download failed. Run setup again to retry.' }
        }
        $archive = (Resolve-Path -LiteralPath $ArchivePath).ProviderPath
        Write-Host 'Checking the ZIP against the SHA-256 published by GitHub...'
        if ((Get-FileHash -LiteralPath $archive).Hash -ne $Release.Digest) { throw 'The ZIP does not match the latest portable release.' }
        Write-Host 'Extracting Orchestra and its agent tools...'
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        [IO.Compression.ZipFile]::ExtractToDirectory($archive, $unpacked)
        foreach ($file in 'orchestra-app.exe','orchestra-sidecar.exe','orchestra-preview-node.exe','orchestra-runner.exe','orchestra-agent-node.exe','agent-runtime-manifest.json','runtime-packs\agent-core.pack.gz','runtime-packs\managed-mcp.pack.gz','setup\Install-Orchestra.ps1','setup\Uninstall-Orchestra.ps1','setup\development-service.ps1') {
            if (-not (Test-Path -LiteralPath (Join-Path $unpacked $file) -PathType Leaf)) { throw "Incomplete ZIP: $file" }
        }
        # Only an entirely extracted release can become a shortcut target.
        [IO.Directory]::Move($unpacked, $Destination)
    } finally {
        if (Test-Path -LiteralPath $stage) { Remove-OrchestraPortableDirectory $Root $stage }
    }
}

function Initialize-OrchestraPortableRuntime {
    # Keep the bootstrap self-contained so it can also run directly in a user's PowerShell session.
    $runtime = Join-Path ([Environment]::SystemDirectory) 'vcruntime140.dll'
    $webViewKey = 'Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
    $checks = [ordered]@{
        'Git.Git' = { Get-Command git.exe -CommandType Application -ErrorAction SilentlyContinue }
        'Microsoft.EdgeWebView2Runtime' = {
            foreach ($hive in 'HKLM:\SOFTWARE\WOW6432Node','HKLM:\SOFTWARE','HKCU:\Software') {
                $version = Get-ItemPropertyValue -LiteralPath (Join-Path $hive $webViewKey) -Name pv -ErrorAction SilentlyContinue
                if ($version -and $version -ne '0.0.0.0') { return $true }
            }
        }
        'Microsoft.VCRedist.2015+.x64' = { Test-Path -LiteralPath $runtime -PathType Leaf }
    }
    foreach ($id in $checks.Keys) {
        $ready = $checks[$id]
        if (& $ready) { continue }
        if (-not (Get-Command winget.exe -CommandType Application -ErrorAction SilentlyContinue)) {
            throw "Install $id and run setup again, or install App Installer for WinGet."
        }
        Write-Host "Installing $id..."
        & winget.exe install --id $id --exact --source winget --silent --accept-package-agreements --accept-source-agreements
        $code = $LASTEXITCODE
        if ($id -eq 'Git.Git') {
            $parts = @($env:Path -split ';') + @([Environment]::GetEnvironmentVariable('Path','Machine') -split ';') + @([Environment]::GetEnvironmentVariable('Path','User') -split ';')
            $env:Path = ($parts | Where-Object { $_ } | Select-Object -Unique) -join ';'
        }
        if (-not (& $ready)) { throw "$id is still missing (exit $code). Restart if requested, then rerun setup." }
    }
}

# A portable desktop can quit while its sidecar still holds the version directory open.
# Match the native launch receipt to an installed portable payload before using the existing authenticated stop operation.
function Stop-OrchestraPortableService {
    param([string] $Root, [string] $DataRoot = (Join-Path $env:USERPROFILE '.orchestra'))
    $rendezvous = Join-Path $DataRoot 'rendezvous.json'
    $receiptPath = Join-Path $DataRoot 'install\development-launch.json'
    if (-not (Test-Path -LiteralPath $rendezvous) -or -not (Test-Path -LiteralPath $receiptPath)) { return }
    $receipt = Get-Content -Raw -LiteralPath $receiptPath | ConvertFrom-Json
    $versions = @(Get-ChildItem -LiteralPath $Root -Directory | Where-Object { $_.Name -match '^portable-v\d+\.\d+\.\d+\.\d+-[a-f0-9]{12}$' -and -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) })
    $recorded = @($receipt.files | ForEach-Object { $_.path -replace '^\\\\\?\\','' })
    $source = $versions | ForEach-Object { Join-Path $_.FullName 'orchestra-sidecar.exe' } | Where-Object { $_ -in $recorded } | Select-Object -First 1
    if (-not $source) { return }
    $module = $versions | ForEach-Object { Join-Path $_.FullName 'setup\development-service.ps1' } | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
    if (-not $module) { throw 'Restart Windows before removing this older portable build.' }
    . $module
    $service = Get-DevelopmentService -DataRoot $DataRoot
    if ($null -eq $service) { return }
    try {
        if ($receipt.descriptor.helperSha256 -ne ('sha256:' + $service.Digest)) { throw 'The running service changed. Finish active work and restart Windows before uninstalling.' }
        if ($service.Busy -or -not $service.GracefulStop) { throw 'Finish active Orchestra work before uninstalling the portable app.' }
        Stop-DevelopmentService -Service $service
    } finally { $service.Process.Dispose() }
}

# Caller holds the per-user setup mutex. Keep shared project data and prerequisites throughout removal or update.
function Invoke-OrchestraPortableSetup {
    param([string] $Root, [string] $Programs, [string] $ArchivePath, [string] $ScriptDirectory, [switch] $NoLaunch, [switch] $Uninstall)
    $marker = Join-Path $Root '.orchestra-portable-v1'
    if (Test-Path -LiteralPath $Root) {
        $directory = Get-Item -LiteralPath $Root -Force
        if (-not $directory.PSIsContainer -or ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not (Test-Path -LiteralPath $marker -PathType Leaf)) {
            throw "This folder is not an Orchestra portable installation: $Root"
        }
    } elseif ($Uninstall) { Write-Host 'Orchestra Portable is already uninstalled.'; return }

    if ($Uninstall) {
        $open = Get-Process -Name orchestra-app -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($Root + '\', [StringComparison]::OrdinalIgnoreCase) }
        if ($open) { throw 'Choose Quit Orchestra from the tray, then run uninstall again.' }
        Stop-OrchestraPortableService -Root $Root
        foreach ($item in Get-ChildItem -LiteralPath $Root -Directory -Force) {
            if ($item.Name -match '^(?:portable-v\d+\.\d+\.\d+\.\d+-[a-f0-9]{12}|stage-[a-f0-9]{32})$') {
                Remove-OrchestraPortableDirectory $Root $item.FullName
            }
        }
        Set-OrchestraPortableShortcuts -Programs $Programs -Remove
        Remove-Item -LiteralPath $marker
        if (@(Get-ChildItem -LiteralPath $Root -Force).Count -eq 0) { [IO.Directory]::Delete($Root) }
        Write-Host 'Orchestra Portable was removed. Your projects, settings and shared agent tools are in your Orchestra data folder.'
        return
    }

    Write-Host 'Checking for the latest Windows portable release...'
    $release = Get-OrchestraPortableRelease
    if (-not (Test-Path -LiteralPath $Root)) {
        [IO.Directory]::CreateDirectory($Root) | Out-Null
        [IO.File]::WriteAllText($marker, 'Orchestra Portable')
    }
    $destination = Join-Path $Root ($release.Tag + '-' + $release.Digest.Substring(0,12))
    $exe = Join-Path $destination 'orchestra-app.exe'
    if (Test-Path -LiteralPath $exe -PathType Leaf) { Write-Host "$($release.Tag) is up to date." }
    else { Expand-OrchestraPortable $release $Root $destination $ArchivePath $ScriptDirectory }
    Initialize-OrchestraPortableRuntime
    Set-OrchestraPortableShortcuts $destination $Programs
    Write-Host "Ready. Open Orchestra Portable from Start ($($release.Tag))."
    if (-not $NoLaunch) {
        if (Get-Process -Name orchestra-app,orchestra-sidecar -ErrorAction SilentlyContinue) {
            Write-Host 'Orchestra is already running. To switch versions, finish active work and restart Windows before opening Orchestra Portable.'
        } else { Start-Process -FilePath $exe -WorkingDirectory ([Environment]::GetFolderPath('LocalApplicationData')) }
    }
}

function Install-OrchestraPortable {
    param([string] $ArchivePath, [string] $ScriptDirectory, [switch] $NoLaunch, [switch] $Uninstall)
    $ErrorActionPreference = 'Stop'
    if ($env:OS -ne 'Windows_NT' -or -not [Environment]::Is64BitProcess -or $env:PROCESSOR_ARCHITECTURE -ne 'AMD64' -or [Environment]::OSVersion.Version.Build -lt 19041) {
        throw 'Open 64-bit PowerShell on x64 Windows 10 version 2004 or later, or x64 Windows 11.'
    }
    $root = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'OrchestraPortable'
    $programs = [Environment]::GetFolderPath('Programs')
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $mutex = [Threading.Mutex]::new($false, "Local\OrchestraPortableSetup-$sid")
    try {
        try { $owned = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $owned = $true }
        if (-not $owned) { throw 'Another Orchestra setup is running. Let it finish and retry.' }
        try { Invoke-OrchestraPortableSetup -Root $root -Programs $programs @PSBoundParameters }
        finally { $mutex.ReleaseMutex() }
    } finally { $mutex.Dispose() }
}

if ($MyInvocation.InvocationName -ne '.') {
    Install-OrchestraPortable -ArchivePath $ArchivePath -ScriptDirectory $PSScriptRoot -NoLaunch:$NoLaunch -Uninstall:$Uninstall
}
