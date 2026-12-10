#Requires -RunAsAdministrator

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$accountName = 'OrchestraP550Test'
$firewallName = 'Orchestra-P550-Test-Offline'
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
        -Description 'Orchestra P5-50 preview test' | Out-Null
    $createdUser = $true
    Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $accountName
    $accountSid = (Get-LocalUser -Name $accountName).SID.Value
    New-NetFirewallRule `
        -Name $firewallName `
        -DisplayName $firewallName `
        -Direction Outbound `
        -Action Block `
        -Profile Any `
        -Protocol Any `
        -LocalUser "D:(A;;CC;;;$accountSid)" | Out-Null
    $createdRule = $true

    $repositoryRoot = Split-Path $PSScriptRoot -Parent
    Set-Location $repositoryRoot
    & npm.cmd run build -w service
    if ($LASTEXITCODE -ne 0) { throw "service build failed with exit $LASTEXITCODE" }
    & npm.cmd run build:sidecar -w service
    if ($LASTEXITCODE -ne 0) { throw "packaged runtime build failed with exit $LASTEXITCODE" }

    $runnerBinary = Join-Path $repositoryRoot 'app\src-tauri\binaries\orchestra-runner-x86_64-pc-windows-msvc.exe'
    $privateNode = Join-Path $repositoryRoot 'app\src-tauri\binaries\orchestra-preview-node-x86_64-pc-windows-msvc.exe'
    $env:ORCHESTRA_RUNNER_BINARY = $runnerBinary
    $env:ORCHESTRA_PRIVATE_NODE_BINARY = $privateNode
    $env:ORCHESTRA_PRIVATE_NODE_SHA256 = (Get-FileHash -LiteralPath $privateNode -Algorithm SHA256).Hash.ToLowerInvariant()
    $env:ORCHESTRA_RUNNER_SANDBOX_ACCOUNT = $accountName
    $env:ORCHESTRA_RUNNER_SANDBOX_DOMAIN = '.'
    $env:ORCHESTRA_RUNNER_SANDBOX_PASSWORD = $plainPassword
    $env:ORCHESTRA_RUNNER_SANDBOX_FIREWALL_RULE = $firewallName
    & node.exe --no-warnings (Join-Path $repositoryRoot 'service\scripts\test-live-private-node-preview.mjs')
    if ($LASTEXITCODE -ne 0) { throw "P5-50 live preview failed with exit $LASTEXITCODE" }
}
finally {
    foreach ($name in @(
        'ORCHESTRA_RUNNER_BINARY',
        'ORCHESTRA_PRIVATE_NODE_BINARY',
        'ORCHESTRA_PRIVATE_NODE_SHA256',
        'ORCHESTRA_RUNNER_SANDBOX_ACCOUNT',
        'ORCHESTRA_RUNNER_SANDBOX_DOMAIN',
        'ORCHESTRA_RUNNER_SANDBOX_PASSWORD',
        'ORCHESTRA_RUNNER_SANDBOX_FIREWALL_RULE'
    )) {
        Remove-Item "Env:$name" -ErrorAction SilentlyContinue
    }
    $plainPassword = $null
    if ($null -ne $randomBytes) { [Array]::Clear($randomBytes, 0, $randomBytes.Length) }
    if ($null -ne $securePassword) { $securePassword.Dispose() }
    if ($createdRule) { Remove-NetFirewallRule -Name $firewallName -ErrorAction SilentlyContinue }
    if ($createdUser) { Remove-LocalUser -Name $accountName -ErrorAction SilentlyContinue }
}
