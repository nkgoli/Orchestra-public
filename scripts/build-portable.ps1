<# Build and package the unsigned Development desktop and its verified runtime packs for x64 Windows. #>
[CmdletBinding()]
param([Parameter(Mandatory = $true)][ValidatePattern('^portable-v\d+\.\d+\.\d+\.\d+$')][string] $Tag)
$ErrorActionPreference = 'Stop'
$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$output = Join-Path $repo "dist\portable\$Tag"
if (Test-Path -LiteralPath $output) { throw "Release output already exists: $output" }
Push-Location $repo
try {
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\development-refresh-and-launch.ps1 -PrepareOnly
    if ($LASTEXITCODE -ne 0) { throw 'Portable dependency preparation failed.' }
    & npm.cmd run tauri --workspace '@orchestra/app' -- build --no-bundle --features development-bundle --config src-tauri/tauri.development.conf.json
    if ($LASTEXITCODE -ne 0) { throw 'Portable desktop build failed.' }
    & node scripts\windows-msix.mjs --development
    if ($LASTEXITCODE -ne 0) { throw 'Could not stage the verified Development runtime.' }

    $layout = Join-Path $repo 'target\release\msix\development'
    $setup = [IO.Directory]::CreateDirectory((Join-Path $layout 'setup')).FullName
    Copy-Item -LiteralPath 'scripts\install-portable.ps1' -Destination (Join-Path $setup 'Install-Orchestra.ps1')
    Copy-Item -LiteralPath 'scripts\uninstall-portable.ps1' -Destination (Join-Path $setup 'Uninstall-Orchestra.ps1')
    Copy-Item -LiteralPath 'app\src-tauri\scripts\development-service.ps1' -Destination (Join-Path $setup 'development-service.ps1')
    Copy-Item -LiteralPath 'LICENSE' -Destination (Join-Path $layout 'LICENSE')
    $nodeVersion = (& node --version).Trim()
    if ($nodeVersion -notmatch '^v\d+\.\d+\.\d+$') { throw 'Cannot identify the bundled Node.js version.' }
    Invoke-WebRequest -UseBasicParsing -Uri "https://raw.githubusercontent.com/nodejs/node/$nodeVersion/LICENSE" -OutFile (Join-Path $layout 'Node-LICENSE.txt')

    $stage = [IO.Directory]::CreateDirectory((Join-Path $repo ('dist\portable\stage-' + [guid]::NewGuid().ToString('N')))).FullName
    $zip = Join-Path $stage 'Orchestra-windows-x64.zip'
    # Enumerate deliverables explicitly. Only these resources of the generated MSIX layout also belong in a portable build.
    $entries = 'orchestra-app.exe','orchestra-sidecar.exe','orchestra-preview-node.exe','orchestra-runner.exe','orchestra-agent-node.exe','agent-runtime-manifest.json','runtime-packs','setup','LICENSE','Node-LICENSE.txt'
    & tar.exe -a -cf $zip -C $layout @entries
    if ($LASTEXITCODE -ne 0) { throw 'Portable archive creation failed.' }
    Copy-Item -LiteralPath (Join-Path $setup 'Install-Orchestra.ps1') -Destination $stage
    [IO.Directory]::Move($stage, $output)
    Write-Host "Portable release files: $output"
    Get-FileHash -LiteralPath (Join-Path $output 'Orchestra-windows-x64.zip') -Algorithm SHA256
} finally { Pop-Location }
