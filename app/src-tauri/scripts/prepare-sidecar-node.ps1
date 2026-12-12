# Stage a fresh Node copy for SEA injection. Only this disposable copy loses its
# original signature. Release signing happens after the service has been embedded.
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string] $NodeExecutable,
    [Parameter(Mandatory = $true)][string] $BuildDirectory
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
# npm can pass a PowerShell 7 module path into Windows PowerShell.
$env:PSModulePath = Join-Path $PSHOME 'Modules'

$staged = Join-Path $BuildDirectory 'orchestra-sidecar.exe'
[IO.File]::Copy($NodeExecutable, $staged, $false)
$status = (Get-AuthenticodeSignature -LiteralPath $staged).Status
if ($status -eq 'NotSigned') { return }
if ($status -ne 'Valid') { throw "Node signature check failed before packaging ($status)." }

$tool = $env:ORCHESTRA_SIGNTOOL_PATH
if (-not $tool) {
    $kits = Get-ItemPropertyValue -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows Kits\Installed Roots' -Name KitsRoot10
    $tool = Get-ChildItem -LiteralPath (Join-Path $kits 'bin') -Directory |
        Where-Object { $_.Name -match '^\d+\.\d+\.\d+\.\d+$' } |
        Sort-Object { [version]$_.Name } -Descending |
        ForEach-Object { Join-Path $_.FullName 'x64\signtool.exe' } |
        Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } |
        Select-Object -First 1
}
if (-not $tool -or $tool -notmatch '^[A-Za-z]:[\\/]' -or [IO.Path]::GetFileName($tool) -ne 'signtool.exe' -or
    -not (Test-Path -LiteralPath $tool -PathType Leaf)) {
    throw 'Install the Windows SDK signing tools or set ORCHESTRA_SIGNTOOL_PATH to the full path to signtool.exe.'
}

& $tool remove /s $staged
if ($LASTEXITCODE -ne 0 -or (Get-AuthenticodeSignature -LiteralPath $staged).Status -ne 'NotSigned') {
    throw 'Could not remove the original Node signature from the temporary service copy.'
}
