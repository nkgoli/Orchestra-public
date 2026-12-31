<# Remove the current user's portable installs and Start menu entries using the installed setup script. #>
[CmdletBinding()]
param()
& (Join-Path $PSScriptRoot 'Install-Orchestra.ps1') -Uninstall
