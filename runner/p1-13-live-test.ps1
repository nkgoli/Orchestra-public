#Requires -RunAsAdministrator

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$accountName = 'OrchestraP113Test'
$firewallName = 'Orchestra-P113-Test-Offline'
$transcriptPath = Join-Path $PSScriptRoot 'p1-13-live.log'
Start-Transcript -Path $transcriptPath -Force | Out-Null
$createdUser = $false
$createdRule = $false
$plainPassword = $null
$securePassword = $null
$randomBytes = $null

try {
    if (Get-LocalUser -Name $accountName -ErrorAction SilentlyContinue) {
        throw "Refusing to reuse existing local account $accountName"
    }
    if (Get-NetFirewallRule -Name $firewallName -ErrorAction SilentlyContinue) {
        throw "Refusing to reuse existing firewall rule $firewallName"
    }

    $randomBytes = New-Object byte[] 48
    $generator = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    $generator.GetBytes($randomBytes)
    $generator.Dispose()
    $plainPassword = [Convert]::ToBase64String($randomBytes) + 'Aa1!'
    $securePassword = ConvertTo-SecureString $plainPassword -AsPlainText -Force

    New-LocalUser `
        -Name $accountName `
        -Password $securePassword `
        -AccountNeverExpires `
        -PasswordNeverExpires `
        -UserMayNotChangePassword `
        -Description 'Ephemeral Orchestra P1-13 security test identity' | Out-Null
    $createdUser = $true
    Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $accountName

    $accountSid = (Get-LocalUser -Name $accountName).SID.Value
    $localUserSddl = "D:(A;;CC;;;$accountSid)"
    New-NetFirewallRule `
        -Name $firewallName `
        -DisplayName $firewallName `
        -Direction Outbound `
        -Action Block `
        -Profile Any `
        -Protocol Any `
        -LocalUser $localUserSddl | Out-Null
    $createdRule = $true

    $env:ORCHESTRA_TEST_SANDBOX_ACCOUNT = $accountName
    $env:ORCHESTRA_TEST_SANDBOX_PASSWORD = $plainPassword
    $env:ORCHESTRA_TEST_SANDBOX_FIREWALL_RULE = $firewallName

    Set-Location (Split-Path $PSScriptRoot -Parent)
    $vsWhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
    $installation = & $vsWhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if (-not $installation) {
        throw 'MSVC Build Tools with the C++ workload are required'
    }
    $vsDevCmd = Join-Path $installation 'Common7\Tools\VsDevCmd.bat'
    $cargo = Join-Path $env:USERPROFILE '.cargo\bin\cargo.exe'
    $testCommand = "call `"$vsDevCmd`" -arch=x64 -host_arch=x64 && `"$cargo`" test -p orchestra-runner adr_018_native_windows_sandbox_executes_and_attests_strong_controls -- --nocapture"
    cmd.exe /d /c $testCommand
    if ($LASTEXITCODE -ne 0) {
        throw "Live restricted-user test failed with exit $LASTEXITCODE"
    }
}
finally {
    $env:ORCHESTRA_TEST_SANDBOX_PASSWORD = $null
    $plainPassword = $null
    if ($null -ne $randomBytes) {
        [Array]::Clear($randomBytes, 0, $randomBytes.Length)
    }
    if ($null -ne $securePassword) {
        $securePassword.Dispose()
    }
    if ($createdRule) {
        Remove-NetFirewallRule -Name $firewallName -ErrorAction SilentlyContinue
    }
    if ($createdUser) {
        Remove-LocalUser -Name $accountName -ErrorAction SilentlyContinue
    }
    Stop-Transcript | Out-Null
}
