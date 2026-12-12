# One local Windows dialog per fal request. Only this short-lived process ever sees the key.
# Never accept a key or approval flag through stdin, command arguments, files or the environment.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Net.Http
[System.Windows.Forms.Application]::EnableVisualStyles()
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$packet = [Console]::ReadLine() | ConvertFrom-Json
if ($packet.prompt -isnot [string] -or [string]::IsNullOrWhiteSpace($packet.prompt) -or
    $packet.prompt.Length -gt 800 -or $packet.prompt -match '[\p{Cc}\p{Cf}\u2028\u2029]' -or
    $packet.requestId -notmatch '^[a-f0-9-]{36}$') { exit 1 }

# Dialog defaults to Cancel. Closing the window, inactivity and an empty key all refuse payment.
function New-AssetPrompt {
    param([string] $Description, [string] $RequestId)
    $form = [Windows.Forms.Form]::new()
    $form.Text = 'Orchestra | Review paid 3D generation'
    $form.StartPosition = 'CenterScreen'
    $form.FormBorderStyle = 'FixedDialog'
    $form.ClientSize = [Drawing.Size]::new(590, 506)
    $form.MaximizeBox = $false
    $form.MinimizeBox = $false
    $form.Font = [Drawing.Font]::new('Segoe UI', 10)
    $form.AutoScaleMode = 'Dpi'
    $form.AutoScaleDimensions = [Drawing.SizeF]::new(96, 96)
    function Add-Field {
        param([Windows.Forms.Control] $Control, [int] $Top, [int] $Height, [string] $Label)
        $Control.SetBounds(24, $Top, 542, $Height)
        $Control.Text = $Label
        $form.Controls.Add($Control)
    }
    $title = [Windows.Forms.Label]::new()
    $title.Font = [Drawing.Font]::new('Segoe UI Semibold', 14)
    Add-Field $title 18 34 'Generate one 3D asset with fal?'
    Add-Field ([Windows.Forms.Label]::new()) 58 53 'Tripo H3.5, standard geometry and textures. Estimated $0.40 USD. fal sets the final price. This sends only the description below to fal.'
    $preview = [Windows.Forms.TextBox]::new()
    $preview.Multiline = $true
    $preview.ReadOnly = $true
    $preview.ScrollBars = 'Vertical'
    $preview.AccessibleName = 'Description sent to fal'
    Add-Field $preview 115 136 $Description
    Add-Field ([Windows.Forms.Label]::new()) 257 24 ("Request " + $RequestId)
    Add-Field ([Windows.Forms.Label]::new()) 292 26 'fal API key for this request only'
    $key = [Windows.Forms.TextBox]::new()
    $key.Name = 'Key'
    $key.AccessibleName = 'fal API key for this request only'
    $key.UseSystemPasswordChar = $true
    $key.MaxLength = 512
    Add-Field $key 320 32 ''
    $consent = [Windows.Forms.CheckBox]::new()
    $consent.Name = 'Consent'
    Add-Field $consent 363 43 'I approve one charge to my fal account for this description.'
    $cancel = [Windows.Forms.Button]::new()
    $cancel.Text = 'Cancel'
    $cancel.DialogResult = 'Cancel'
    $cancel.SetBounds(257, 435, 105, 42)
    $form.CancelButton = $cancel
    $pay = [Windows.Forms.Button]::new()
    $pay.Name = 'Pay'
    $pay.Text = 'Approve once and pay'
    $pay.SetBounds(372, 435, 194, 42)
    $pay.DialogResult = 'OK'
    $pay.Enabled = $false
    $change = { $pay.Enabled = $consent.Checked -and $key.Text -match '^[!-~]+$' }.GetNewClosure()
    $consent.add_CheckedChanged($change)
    $key.add_TextChanged($change)
    $form.Controls.AddRange(@($cancel, $pay))
    $form.ActiveControl = $cancel
    return $form
}

$form = New-AssetPrompt $packet.prompt $packet.requestId
$timer = [Windows.Forms.Timer]::new()
$timer.Interval = 300000
$timer.add_Tick({ $form.Close() })
try {
    $timer.Start()
    if ($form.ShowDialog() -ne [Windows.Forms.DialogResult]::OK -or
        !$form.Controls['Consent'].Checked -or !$form.Controls['Pay'].Enabled) {
        [Console]::WriteLine('declined')
        exit 0
    }
    $secret = $form.Controls['Key'].Text
} finally {
    $timer.Dispose()
    $form.Controls['Key'].Clear()
    $form.Dispose()
}

# One fixed endpoint. Never follow a redirect with a credential or retry an uncertain charge.
$handler = [Net.Http.HttpClientHandler]::new()
$handler.AllowAutoRedirect = $false
$client = [Net.Http.HttpClient]::new($handler)
try {
    $client.Timeout = [TimeSpan]::FromMinutes(6)
    $client.MaxResponseContentBufferSize = 1048576
    $client.DefaultRequestHeaders.Authorization = [Net.Http.Headers.AuthenticationHeaderValue]::new('Key', $secret)
    $body = @{prompt=$packet.prompt; texture=$true; pbr=$true; texture_quality='standard'; geometry_quality='standard'} | ConvertTo-Json -Compress
    $content = [Net.Http.StringContent]::new($body, [Text.Encoding]::UTF8, 'application/json')
    [Console]::WriteLine('approved')
    [Console]::Out.Flush()
    # A closed pipe or interrupted launcher is never permission to charge.
    if ([Console]::ReadLine() -cne ('submit ' + $packet.requestId)) { exit 2 }
    $response = $client.PostAsync('https://fal.run/tripo3d/h3.5/text-to-3d', $content).GetAwaiter().GetResult()
    if (!$response.IsSuccessStatusCode) { exit 2 }
    $result = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult() | ConvertFrom-Json
    $address = $result.model_mesh.url
    if ($address -isnot [string] -or $address.Length -gt 4096 -or $address -match '\p{Cc}') { exit 2 }
    [Console]::WriteLine($address)
} catch { exit 2 }
finally {
    $client.Dispose()
    $secret = $null
}
