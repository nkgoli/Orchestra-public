<# Exercise clean install and upgrade with the candidate ZIP before it is public. Run only on a fresh Windows test profile. #>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string] $Media,
    [Parameter(Mandatory)][ValidatePattern('^portable-v\d+\.\d+\.\d+\.\d+$')][string] $Tag,
    [Parameter(Mandatory)][ValidatePattern('^portable-v\d+\.\d+\.\d+\.\d+$')][string] $PreviousTag,
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string] $ZipSha,
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string] $SetupSha
)
$ErrorActionPreference = 'Stop'
$root = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'OrchestraPortable'
$programs = [Environment]::GetFolderPath('Programs')
$link = Join-Path $programs 'Orchestra Portable.lnk'
if ((Test-Path -LiteralPath $root) -or (Test-Path -LiteralPath $link)) { throw 'The portable smoke test needs a fresh profile.' }
$zipName = 'Orchestra-windows-x64.zip'
$archive = Join-Path $Media $zipName
$setup = Join-Path $Media 'Install-Orchestra.ps1'
$repository = 'https://github.com/nkgoli/Orchestra-public'
if ((Get-FileHash -LiteralPath $archive).Hash -ne $ZipSha -or (Get-FileHash -LiteralPath $setup).Hash -ne $SetupSha) {
    throw 'The downloaded candidate differs from the build outputs.'
}

# Only Latest is simulated while the candidate is private. Both installers run their own resolver, digest check,
# extraction, OS prerequisite checks and shortcut creation against the actual release bytes.
function Install-Candidate {
    param([string] $Bootstrap, [string] $LocalZip)
    $candidateMetadata = @{
        tag_name = $Tag
        assets = @(@{ name = $zipName; digest = "sha256:$ZipSha"; browser_download_url = "$repository/releases/download/$Tag/$zipName" })
    }
    . $Bootstrap
    function Invoke-RestMethod {
        param($Uri, $Headers)
        if ($Uri -ne 'https://api.github.com/repos/nkgoli/Orchestra-public/releases/latest') { throw "Unexpected request: $Uri" }
        return $candidateMetadata
    }
    Install-OrchestraPortable -ArchivePath $LocalZip -NoLaunch
}

function Get-ExpectedSetup {
    param([string] $ExpectedTag, [string] $Digest)
    $exe = (New-Object -ComObject WScript.Shell).CreateShortcut($link).TargetPath
    $expected = Join-Path $root ($ExpectedTag + '-' + $Digest.Substring(0,12))
    if ($exe -ne (Join-Path $expected 'orchestra-app.exe') -or -not (Test-Path -LiteralPath $exe -PathType Leaf)) {
        throw "Start menu did not activate $ExpectedTag."
    }
    return Join-Path $expected 'setup'
}

Write-Host "Testing a fresh install of $Tag..."
Install-Candidate $setup $archive
$management = Get-ExpectedSetup $Tag $ZipSha
& (Join-Path $management 'Uninstall-Orchestra.ps1')
if ((Test-Path -LiteralPath $root) -or (Test-Path -LiteralPath $link)) { throw 'Clean uninstall left the portable app installed.' }

Write-Host "Installing public $PreviousTag and exercising its installed updater..."
$previous = Invoke-RestMethod "https://api.github.com/repos/nkgoli/Orchestra-public/releases/tags/$PreviousTag"
$previousSetup = $previous.assets | Where-Object { $_.name -ceq 'Install-Orchestra.ps1' }
$previousZip = $previous.assets | Where-Object { $_.name -ceq $zipName }
$previousFile = Join-Path $env:RUNNER_TEMP 'previous-portable-setup.ps1'
Invoke-WebRequest -UseBasicParsing -Uri $previousSetup.browser_download_url -OutFile $previousFile
if ($previousSetup.digest -ne ('sha256:' + (Get-FileHash -LiteralPath $previousFile).Hash.ToLowerInvariant())) { throw 'Previous setup digest mismatch.' }
& ([scriptblock]::Create([IO.File]::ReadAllText($previousFile))) -NoLaunch
$previousManagement = Get-ExpectedSetup $PreviousTag ($previousZip.digest.Substring(7))
Install-Candidate (Join-Path $previousManagement 'Install-Orchestra.ps1') $archive
$management = Get-ExpectedSetup $Tag $ZipSha
$updatedSetup = Join-Path $management 'Install-Orchestra.ps1'
if ((Get-FileHash -LiteralPath $updatedSetup).Hash -ne $SetupSha) { throw 'Updated management script differs from the candidate.' }
# A current installation must succeed even with no usable archive.
Install-Candidate $updatedSetup (Join-Path $Media 'absent.zip')
