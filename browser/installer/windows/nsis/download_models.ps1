# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

# Mov installer helper: downloads the Pouli Mou AI models.
#
# Called by installer.nsi. Every file is downloaded from a link pinned to a
# fixed Hugging Face commit, resumed if interrupted, and verified against its
# SHA-256 before it is put in place, so a broken download is never installed.
#
# Exit codes (read by the installer):
#   0 = all requested models installed
#   1 = network / download error
#   2 = checksum mismatch (download corrupted twice)
#   3 = cancelled by the user
#   4 = not enough disk space

param(
  # Which model packs: "4b", "9b" or "4b,9b"
  [string]$Models = "4b",
  # Where Pouli looks for models (per Windows user)
  [string]$Dest = (Join-Path $env:LOCALAPPDATA "Mov\pouli\models"),
  # No window (silent installs)
  [switch]$Silent,
  # Testing only: JSON file that replaces the built-in catalog
  [string]$CatalogFile = ""
)

$ErrorActionPreference = "Stop"
$EXIT_OK = 0; $EXIT_NETWORK = 1; $EXIT_CHECKSUM = 2; $EXIT_CANCELLED = 3; $EXIT_DISK = 4

# -- What to download ------------------------------------------------
# Pouli Mou v1 = Qwen 3.5 (Apache 2.0), hosted at huggingface.co/MovPouli.
# Links are pinned to a commit so later uploads can't change what this
# installer downloads. SizeMB is approximate (for the disk-space check).
$Catalog = @{
  "4b" = @{
    Title = "Pouli Mou 4B (Fast and Deep modes)"
    Files = @(
      @{ Name = "pouli-mou-4b-v1-q4_k_m.gguf"
         Url = "https://huggingface.co/MovPouli/pouli-mou-4b/resolve/a561e2bb738466d57d16a41e38e05a5d80718c7c/pouli-mou-4b-v1-q4_k_m.gguf"
         Sha256 = "00FE7986FF5F6B463E62455821146049DB6F9313603938A70800D1FB69EF11A4"
         SizeMB = 2615 },
      @{ Name = "pouli-mou-4b-v1-mmproj-f16.gguf"
         Url = "https://huggingface.co/MovPouli/pouli-mou-4b/resolve/a561e2bb738466d57d16a41e38e05a5d80718c7c/pouli-mou-4b-v1-mmproj-f16.gguf"
         Sha256 = "CD88EDCF8D031894960BB0C9C5B9B7E1FEA6EBEE02B9F7CE925A00D12891F864"
         SizeMB = 642 }
    )
  }
  "9b" = @{
    Title = "Pouli Mou 9B (Extended mode)"
    Files = @(
      @{ Name = "pouli-mou-9b-v1-q4_k_m.gguf"
         Url = "https://huggingface.co/MovPouli/pouli-mou-9b/resolve/0863598da41fec54e9627e01cd9733b3e8939ba0/pouli-mou-9b-v1-q4_k_m.gguf"
         Sha256 = "03B74727A860A56338E042C4420BB3F04B2FEC5734175F4CB9FA853DAF52B7E8"
         SizeMB = 5418 },
      @{ Name = "pouli-mou-9b-v1-mmproj-f16.gguf"
         Url = "https://huggingface.co/MovPouli/pouli-mou-9b/resolve/0863598da41fec54e9627e01cd9733b3e8939ba0/pouli-mou-9b-v1-mmproj-f16.gguf"
         Sha256 = "F70DC3509053962B0D0D3EE8A7EACEBF5D60AA560CAD78254AE8698516AE029F"
         SizeMB = 876 }
    )
  }
}

if ($CatalogFile) {
  $Catalog = @{}
  $json = Get-Content -Raw -Path $CatalogFile | ConvertFrom-Json
  foreach ($prop in $json.PSObject.Properties) {
    $files = @()
    foreach ($f in $prop.Value.Files) {
      $files += @{ Name = $f.Name; Url = $f.Url; Sha256 = $f.Sha256; SizeMB = $f.SizeMB }
    }
    $Catalog[$prop.Name] = @{ Title = $prop.Value.Title; Files = $files }
  }
}

# Old Mov model files that the new version no longer uses.
$ObsoletePatterns = @("qwen2.5-*.gguf")

$LogFile = Join-Path ([System.IO.Path]::GetTempPath()) "mov-model-download.log"
function Write-Log([string]$message) {
  $line = "{0:yyyy-MM-dd HH:mm:ss}  {1}" -f (Get-Date), $message
  try { Add-Content -Path $LogFile -Value $line -Encoding UTF8 } catch {}
  if ($Silent) { Write-Output $line }
}

# -- Progress window (Windows only, skipped in silent mode) ----------
$script:Cancelled = $false
$script:Form = $null
# Windows Forms types are only touched through this variable, after they're
# loaded, so silent installs never need (or compile against) Windows Forms.
$script:WinFormsApp = $null
$script:LastUiUpdate = [DateTime]::MinValue

function Show-ProgressWindow {
  if ($Silent) { return }
  try {
    Add-Type -AssemblyName System.Windows.Forms, System.Drawing
    $script:WinFormsApp = "System.Windows.Forms.Application, System.Windows.Forms" -as [type]
    if (-not $script:WinFormsApp) {
      $script:WinFormsApp = [AppDomain]::CurrentDomain.GetAssemblies() |
        ForEach-Object { $_.GetType("System.Windows.Forms.Application", $false) } |
        Where-Object { $_ } | Select-Object -First 1
    }
  } catch {
    $script:WinFormsApp = $null
  }
  if (-not $script:WinFormsApp) { return } # no UI available; downloads still work
  $script:WinFormsApp::EnableVisualStyles()
  $form = New-Object System.Windows.Forms.Form
  $form.Text = "Mov - Downloading Pouli Mou AI"
  $form.Size = New-Object System.Drawing.Size(500, 210)
  $form.FormBorderStyle = "FixedDialog"
  $form.MaximizeBox = $false
  $form.MinimizeBox = $false
  $form.StartPosition = "CenterScreen"
  $form.TopMost = $true

  $title = New-Object System.Windows.Forms.Label
  $title.Location = New-Object System.Drawing.Point(16, 14)
  $title.Size = New-Object System.Drawing.Size(460, 22)
  $boldStyle = ("System.Drawing.FontStyle" -as [type])::Bold
  $title.Font = New-Object System.Drawing.Font -ArgumentList "Segoe UI", ([single]10), $boldStyle
  $title.Text = "Preparing download..."
  $form.Controls.Add($title)

  $detail = New-Object System.Windows.Forms.Label
  $detail.Location = New-Object System.Drawing.Point(16, 40)
  $detail.Size = New-Object System.Drawing.Size(460, 20)
  $detail.Font = New-Object System.Drawing.Font -ArgumentList "Segoe UI", ([single]9)
  $form.Controls.Add($detail)

  $bar = New-Object System.Windows.Forms.ProgressBar
  $bar.Location = New-Object System.Drawing.Point(16, 68)
  $bar.Size = New-Object System.Drawing.Size(452, 22)
  $bar.Minimum = 0
  $bar.Maximum = 1000
  $form.Controls.Add($bar)

  $note = New-Object System.Windows.Forms.Label
  $note.Location = New-Object System.Drawing.Point(16, 98)
  $note.Size = New-Object System.Drawing.Size(460, 34)
  $note.Font = New-Object System.Drawing.Font -ArgumentList "Segoe UI", ([single]8)
  $note.Text = "The AI runs entirely on this computer. Models are downloaded once from huggingface.co/MovPouli and checked for integrity."
  $form.Controls.Add($note)

  $cancel = New-Object System.Windows.Forms.Button
  $cancel.Text = "Cancel"
  $cancel.Location = New-Object System.Drawing.Point(393, 136)
  $cancel.Size = New-Object System.Drawing.Size(75, 26)
  $cancel.Add_Click({ $script:Cancelled = $true })
  $form.Controls.Add($cancel)
  $form.Add_FormClosing({ $script:Cancelled = $true })

  $script:Form = @{ Form = $form; Title = $title; Detail = $detail; Bar = $bar }
  $form.Show()
  $script:WinFormsApp::DoEvents()
}

function Update-Progress([string]$title, [string]$detail, [double]$fraction, [switch]$Force) {
  $now = Get-Date
  if (-not $Force -and ($now - $script:LastUiUpdate).TotalMilliseconds -lt 200) { return }
  $script:LastUiUpdate = $now
  if ($script:Form) {
    try {
      $script:Form.Title.Text = $title
      $script:Form.Detail.Text = $detail
      $script:Form.Bar.Value = [Math]::Max(0, [Math]::Min(1000, [int]($fraction * 1000)))
      $script:WinFormsApp::DoEvents()
    } catch {
      $script:Form = $null # window gone or broken; keep downloading without it
    }
  }
}

function Close-ProgressWindow {
  if ($script:Form) {
    try { $script:Form.Form.Close() } catch {}
    $script:Form = $null
  }
}

function Assert-NotCancelled {
  if ($script:Form) { $script:WinFormsApp::DoEvents() }
  if ($script:Cancelled) { throw [System.OperationCanceledException]::new("Cancelled by user") }
}

function Format-MB([double]$bytes) { "{0:N0} MB" -f ($bytes / 1MB) }

# -- Downloading -----------------------------------------------------
function Get-Sha256([string]$path) {
  (Get-FileHash -Algorithm SHA256 -Path $path).Hash.ToUpperInvariant()
}

function Invoke-Download($client, $file, [string]$target, [string]$title) {
  $part = "$target.part"
  $existing = 0L
  if (Test-Path -LiteralPath $part) { $existing = (Get-Item -LiteralPath $part).Length }

  $request = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Get, $file.Url)
  if ($existing -gt 0) {
    $request.Headers.Range = New-Object System.Net.Http.Headers.RangeHeaderValue($existing, $null)
    Write-Log "Resuming $($file.Name) from $(Format-MB $existing)"
  }
  $response = $client.SendAsync($request, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
  try {
    $status = [int]$response.StatusCode
    if ($status -eq 416 -and $existing -gt 0) {
      # Range not satisfiable: the partial file is already complete.
      Move-Item -LiteralPath $part -Destination $target -Force
      return
    }
    if (-not $response.IsSuccessStatusCode) {
      throw "HTTP $status for $($file.Name)"
    }
    $resuming = ($existing -gt 0 -and $status -eq 206)
    if (-not $resuming) { $existing = 0L } # server ignored the range: start over

    $length = $response.Content.Headers.ContentLength
    $total = if ($length) { $existing + [long]$length } else { [long]$file.SizeMB * 1MB }

    $in = $response.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
    if ($in.CanTimeout) { $in.ReadTimeout = 60000 }
    $mode = if ($resuming) { [System.IO.FileMode]::Append } else { [System.IO.FileMode]::Create }
    $out = New-Object System.IO.FileStream($part, $mode, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None, 1MB)
    try {
      $buffer = New-Object byte[] (1MB)
      $done = $existing
      $started = Get-Date
      $startBytes = $existing
      while (($read = $in.Read($buffer, 0, $buffer.Length)) -gt 0) {
        $out.Write($buffer, 0, $read)
        $done += $read
        Assert-NotCancelled
        $elapsed = ((Get-Date) - $started).TotalSeconds
        $speed = if ($elapsed -gt 1) { ($done - $startBytes) / $elapsed } else { 0 }
        $speedText = if ($speed -gt 0) { " - {0:N1} MB/s" -f ($speed / 1MB) } else { "" }
        Update-Progress $title ("{0}: {1} of {2}{3}" -f $file.Name, (Format-MB $done), (Format-MB $total), $speedText) ([double]$done / [Math]::Max([double]1, [double]$total))
      }
    } finally {
      $out.Dispose()
      $in.Dispose()
    }
  } finally {
    $response.Dispose()
  }
  Move-Item -LiteralPath $part -Destination $target -Force
}

function Install-File($client, $file, [string]$title) {
  $target = Join-Path $Dest $file.Name
  $expected = $file.Sha256.ToUpperInvariant()

  if (Test-Path -LiteralPath $target) {
    Update-Progress $title "Checking existing $($file.Name)..." 1 -Force
    if ((Get-Sha256 $target) -eq $expected) {
      Write-Log "Already installed: $($file.Name)"
      return
    }
    Write-Log "Existing $($file.Name) is different; downloading again"
    Remove-Item -LiteralPath $target -Force
  }

  for ($attempt = 1; $attempt -le 2; $attempt++) {
    Invoke-Download $client $file $target $title
    Update-Progress $title "Verifying $($file.Name)..." 1 -Force
    $actual = Get-Sha256 $target
    if ($actual -eq $expected) {
      Write-Log "Installed and verified: $($file.Name)"
      return
    }
    Write-Log "Checksum mismatch for $($file.Name) (attempt $attempt): got $actual"
    Remove-Item -LiteralPath $target -Force
  }
  throw [System.IO.InvalidDataException]::new("Checksum mismatch for $($file.Name)")
}

# -- Main ------------------------------------------------------------
$exitCode = $EXIT_OK
try {
  $packs = @($Models.Split(",") | ForEach-Object { $_.Trim().ToLowerInvariant() } | Where-Object { $_ })
  foreach ($p in $packs) {
    if (-not $Catalog.ContainsKey($p)) { throw "Unknown model pack '$p'" }
  }
  Write-Log "Mov model download started: packs=$($packs -join ',') dest=$Dest"
  New-Item -ItemType Directory -Force -Path $Dest | Out-Null

  # Disk space: everything not already present, plus a 300 MB margin.
  $neededMB = 300
  foreach ($p in $packs) {
    foreach ($f in $Catalog[$p].Files) {
      if (-not (Test-Path -LiteralPath (Join-Path $Dest $f.Name))) { $neededMB += $f.SizeMB }
    }
  }
  $drive = [System.IO.Path]::GetPathRoot((Resolve-Path -LiteralPath $Dest).Path)
  $freeMB = [Math]::Floor((New-Object System.IO.DriveInfo($drive)).AvailableFreeSpace / 1MB)
  if ($freeMB -lt $neededMB) {
    Write-Log "Not enough disk space on ${drive}: need $neededMB MB, have $freeMB MB"
    exit $EXIT_DISK
  }

  # TLS 1.2+ for Windows PowerShell 5.1
  try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  } catch {}
  Add-Type -AssemblyName System.Net.Http
  $handler = New-Object System.Net.Http.HttpClientHandler
  $handler.AllowAutoRedirect = $true
  $client = New-Object System.Net.Http.HttpClient($handler)
  $client.Timeout = [TimeSpan]::FromMinutes(5) # time to first response; reads have their own timeout
  $client.DefaultRequestHeaders.UserAgent.ParseAdd("Mov-Installer/1.0")

  if (-not $Silent) {
    try {
      Show-ProgressWindow
    } catch {
      Write-Log "Progress window unavailable, continuing without it: $($_.Exception.Message)"
      Close-ProgressWindow
    }
  }
  foreach ($p in $packs) {
    $pack = $Catalog[$p]
    foreach ($f in $pack.Files) {
      Assert-NotCancelled
      Install-File $client $f ("Downloading " + $pack.Title)
    }
  }

  # Free the space used by models older Mov versions installed.
  foreach ($pattern in $ObsoletePatterns) {
    Get-ChildItem -Path $Dest -Filter $pattern -ErrorAction SilentlyContinue | ForEach-Object {
      Write-Log "Removing old model: $($_.Name)"
      Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue
    }
  }
  Update-Progress "Done" "Pouli Mou AI is ready." 1 -Force
  Write-Log "Mov model download finished"
} catch [System.OperationCanceledException] {
  # HTTP timeouts are also OperationCanceledException: only a real Cancel
  # click counts as cancelled; anything else is a network problem.
  if ($script:Cancelled) {
    Write-Log "Cancelled by user (partial downloads kept so they can resume)"
    $exitCode = $EXIT_CANCELLED
  } else {
    Write-Log "ERROR: download timed out: $($_.Exception.Message)"
    $exitCode = $EXIT_NETWORK
  }
} catch [System.IO.InvalidDataException] {
  Write-Log "ERROR: $($_.Exception.Message)"
  $exitCode = $EXIT_CHECKSUM
} catch {
  Write-Log "ERROR: $($_.Exception.Message)"
  Write-Log "  at: $($_.InvocationInfo.PositionMessage -replace '\s+', ' ')"
  $exitCode = $EXIT_NETWORK
} finally {
  Close-ProgressWindow
}
exit $exitCode
