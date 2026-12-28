# Builds the complete Mov Browser MSIX for the Microsoft Store:
# package -> MSIX -> unpack -> fix manifest -> add AI models -> pack.
#
# Usage (from E:\src\mov):
#   powershell -ExecutionPolicy Bypass -File .\build-msix.ps1
#   powershell -ExecutionPolicy Bypass -File .\build-msix.ps1 -Version 153.0.1.0
#
# With a build made on GitHub (.github/workflows/mov-build.yml) instead of the
# one on this computer:
#   powershell -ExecutionPolicy Bypass -File .\build-msix.ps1 -Version 153.9.0.0 -From C:\path\mov-base-msix.zip
#
# Every Store update needs a HIGHER version than the last one submitted,
# and the last number must stay 0 (e.g. 153.0.1.0, 153.0.2.0, 154.0.0.0).

param(
  [string]$Version = "153.0.0.0",
  [string]$Src = "E:\src\mov",
  [string]$ObjDir = "obj-x86_64-pc-windows-msvc",
  [string]$Work = "D:\MovMSIX",
  [string]$Models = (Join-Path $env:LOCALAPPDATA "Mov\pouli\models"),
  [string]$MakeAppx = "C:\Users\isada\.mozbuild\vs\Windows Kits\10\bin\10.0.26100.0\x64\makeappx.exe",
  [switch]$SkipPackage,
  [string]$From = ""
)

$ErrorActionPreference = "Stop"

# Store identity (Partner Center > Mov Browser > Product identity)
$IdentityName = "MovPouli.MovBrowser"
$Publisher = "CN=04243D4C-9809-4A33-8B38-92524C44999A"
$PublisherDisplayName = "Mov Pouli"
$DisplayName = "Mov Browser"

$ModelFiles = @(
  "pouli-mou-4b-v1-q4_k_m.gguf",
  "pouli-mou-4b-v1-mmproj-f16.gguf",
  "pouli-mou-9b-v1-q4_k_m.gguf",
  "pouli-mou-9b-v1-mmproj-f16.gguf"
)
# Dictation (Whisper): the first of these found in $Models is packaged.
$VoiceModelNames = @("pouli-voice-v1-q5_0.bin", "ggml-large-v3-turbo-q5_0.bin")
# Pouli Talk (Supertonic 3): a folder, with its licences, from the source tree.
$TalkModelDir = Join-Path $Src "browser\components\pouli\models\supertonic-3-int8"
$TalkModelFiles = @(
  "duration_predictor.int8.onnx", "text_encoder.int8.onnx", "vector_estimator.int8.onnx", "vocoder.int8.onnx",
  "tts.json", "unicode_indexer.bin", "voice.bin", "LICENSE"
)

function Step([string]$text) { Write-Host ""; Write-Host "==> $text" -ForegroundColor Magenta }
function Fail([string]$text) { Write-Host ""; Write-Host "FAILED: $text" -ForegroundColor Red; exit 1 }
function Ok([string]$text) { Write-Host "    OK  $text" -ForegroundColor Green }

if ($Version -notmatch '^\d+\.\d+\.\d+\.0$') {
  Fail "Version must look like 153.0.0.0 (four numbers, the last one 0)."
}
if (-not (Test-Path $MakeAppx)) { Fail "makeappx.exe not found at $MakeAppx" }
if ($From) {
  if (-not (Test-Path $From -PathType Leaf)) { Fail "File not found: $From" }
  $From = (Resolve-Path $From).ProviderPath
}

# Pouli's engine, dictation and voice helpers -> $pouliDir. Always a fresh copy:
# comparing file counts would ship an old helper after an update.
function Copy-Helpers([string]$pouliDir) {
  foreach ($part in @(
      @{ Dir = "bin"; Exe = "llama-server.exe" },
      @{ Dir = "whisper"; Exe = "whisper-server.exe" },
      @{ Dir = "talk"; Exe = "pouli-talk.exe" })) {
    $partSrc = Join-Path $Src "browser\components\pouli\$($part.Dir)"
    $partDst = Join-Path $pouliDir $part.Dir
    if (-not (Test-Path (Join-Path $partSrc $part.Exe))) { Fail "$($part.Exe) not found in $partSrc" }
    if (Test-Path $partDst) { Remove-Item $partDst -Recurse -Force }
    New-Item -ItemType Directory -Force -Path $partDst | Out-Null
    $files = Get-ChildItem $partSrc -File
    foreach ($f in $files) {
      Copy-Item $f.FullName $partDst -Force
      if ((Get-FileHash $f.FullName).Hash -ne (Get-FileHash (Join-Path $partDst $f.Name)).Hash) {
        Fail "Copy of $($part.Dir)\$($f.Name) is incomplete."
      }
    }
    Ok "$($part.Dir): $($files.Count) files"
  }
}

# 0. Pre-flight: models present and enough disk space
Step "Checking models and disk space"
foreach ($m in $ModelFiles) {
  $p = Join-Path $Models $m
  if (-not (Test-Path $p)) { Fail "Model missing: $p" }
  if ((Get-Item $p).Length -lt 100MB) { Fail "Model looks incomplete (too small): $p" }
}
Ok "All four model files found in $Models"
$VoiceModel = $VoiceModelNames | Where-Object { Test-Path (Join-Path $Models $_) } | Select-Object -First 1
if (-not $VoiceModel) { Fail "Dictation model missing: none of $($VoiceModelNames -join ', ') in $Models" }
Ok "Dictation model: $VoiceModel"
foreach ($m in $TalkModelFiles) {
  if (-not (Test-Path (Join-Path $TalkModelDir $m))) {
    Fail "Pouli Talk file missing: $(Join-Path $TalkModelDir $m)"
  }
}
# The voice model's licence has to ship with it, use restrictions included.
$talkLicence = [IO.File]::ReadAllText((Join-Path $TalkModelDir "LICENSE"))
if ($talkLicence -notmatch "Open RAIL-M" -or $talkLicence -notmatch "(?i)attachment a") {
  Fail "supertonic-3-int8\LICENSE is not the full OpenRAIL-M licence text."
}
Ok "Pouli Talk model and licences found"
New-Item -ItemType Directory -Force -Path $Work | Out-Null
$drive = (Get-Item $Work).PSDrive
$freeGB = [math]::Round($drive.Free / 1GB, 1)
if ($freeGB -lt 25) { Fail "Only $freeGB GB free on $($drive.Name):. About 25 GB is needed." }
Ok "$freeGB GB free on $($drive.Name):"

Set-Location $Src

$unpacked = Join-Path $Work "unpacked"
if (Test-Path $unpacked) { Remove-Item $unpacked -Recurse -Force }

if ($From) {
# 1-2. The base MSIX comes from GitHub: check that it arrived whole.
Step "Using the build from GitHub"
$base = $From
if ($From -match '\.zip$') {
  $download = Join-Path $Work "github"
  if (Test-Path $download) { Remove-Item $download -Recurse -Force }
  Expand-Archive -LiteralPath $From -DestinationPath $download
  $base = Join-Path $download "mov-base.msix"
  if (-not (Test-Path $base)) { Fail "mov-base.msix isn't in $From" }
}
$hashFile = Join-Path (Split-Path $base) "mov-base.sha256"
if (-not (Test-Path $hashFile)) { Fail "mov-base.sha256 is missing next to mov-base.msix. Use the zip as GitHub gave it." }
if ((Get-FileHash $base -Algorithm SHA256).Hash -ne ([IO.File]::ReadAllText($hashFile)).Trim()) {
  Fail "mov-base.msix is damaged (its SHA-256 doesn't match). Download it again."
}
$commitFile = Join-Path (Split-Path $base) "mov-base.commit"
if (Test-Path $commitFile) { Ok "Built from commit $(([IO.File]::ReadAllText($commitFile)).Trim())" }
Ok "Complete, SHA-256 matches"
} else {
# 0b. Put Pouli's helpers where mach package looks for them (the build doesn't).
Step "Copying Pouli's engine, dictation and voice helpers into the build output"
Copy-Helpers (Join-Path $Src "$ObjDir\dist\bin\browser\components\pouli")

# 1. Fresh package from the current build
if (-not $SkipPackage) {
  Step "Packaging the current build (mach package)"
  & .\mach package
  if ($LASTEXITCODE -ne 0) { Fail "mach package failed (exit code $LASTEXITCODE)." }
}
$zip = Get-ChildItem (Join-Path $Src "$ObjDir\dist\mov-*.en-US.win64.zip") |
  Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $zip) { Fail "No mov-*.en-US.win64.zip found in $ObjDir\dist" }
Ok "Using $($zip.Name) (built $($zip.LastWriteTime))"

# 2. MSIX from the package
Step "Creating the base MSIX"
$base = Join-Path $Work "mov-base.msix"
if (Test-Path $base) { Remove-Item $base -Force }
& .\mach repackage msix --input $zip.FullName --arch x86_64 --channel unofficial `
  --identity-name $IdentityName --publisher $Publisher `
  --publisher-display-name $PublisherDisplayName --makeappx $MakeAppx --unsigned --output $base
if ($LASTEXITCODE -ne 0 -or -not (Test-Path $base)) { Fail "mach repackage msix failed." }
Ok "Base MSIX created"
}

# 3. Unpack
Step "Unpacking"
& $MakeAppx unpack /p $base /d $unpacked /o | Out-Null
if ($LASTEXITCODE -ne 0) { Fail "makeappx unpack failed." }
Ok "Unpacked to $unpacked"
$root = Get-ChildItem $unpacked -Recurse -Filter mov.exe | Select-Object -First 1
if (-not $root) { Fail "mov.exe not found inside the package." }
$pouli = Join-Path $root.DirectoryName "browser\components\pouli"
$ini = Join-Path $root.DirectoryName "application.ini"
$engine = [regex]::Match([IO.File]::ReadAllText($ini), '(?m)^Version=([0-9.]+)').Groups[1].Value
if (-not $engine) { Fail "Couldn't read the engine version from application.ini." }
Ok "Firefox engine $engine"
if ($From) {
  Step "Putting Pouli's real helpers into the GitHub build"
  Copy-Helpers $pouli
}
# GitHub builds carry stand-ins for the helpers: none may be left.
$standIns = @(Get-ChildItem $pouli -Recurse -Include *.exe, *.dll | Where-Object { $_.Length -lt 1KB })
if ($standIns.Count -gt 0) { Fail "Not a real program: $($standIns[0].FullName)" }

# 4. Manifest: exact Store identity and display names
Step "Fixing the manifest"
$manifest = Join-Path $unpacked "AppxManifest.xml"
$xml = [IO.File]::ReadAllText($manifest)
$xml = [regex]::Replace($xml, 'Name="(?:[A-Za-z0-9]+\.)*MovPouli\.MovBrowser"', "Name=`"$IdentityName`"")
$xml = [regex]::Replace($xml, ',\s*OID\.[0-9.]+=1', '')
# Store version goes straight into the manifest (mach's --version expects a Firefox version)
$xml = [regex]::Replace($xml, '(<Identity\b[^>]*?\bVersion=")[0-9.]+(")', "`${1}$Version`${2}")
$xml = $xml.Replace('<DisplayName>Mov</DisplayName>', "<DisplayName>$DisplayName</DisplayName>")
$xml = $xml.Replace("DisplayName=`"$IdentityName`"", "DisplayName=`"$DisplayName`"")
$xml = $xml.Replace("Description=`"$IdentityName`"", "Description=`"$DisplayName`"")
[IO.File]::WriteAllText($manifest, $xml, (New-Object System.Text.UTF8Encoding $false))

$checks = @{
  "Identity name"          = "<Identity Name=`"$IdentityName`""
  "Publisher (no OID)"     = "Publisher=`"$Publisher`" "
  "Version"                = "Version=`"$Version`""
  "Display name"           = "<DisplayName>$DisplayName</DisplayName>"
  "Publisher display name" = "<PublisherDisplayName>$PublisherDisplayName</PublisherDisplayName>"
  "Start menu name"        = "DisplayName=`"$DisplayName`""
}
foreach ($k in $checks.Keys) {
  if (-not $xml.Contains($checks[$k])) { Fail "Manifest check failed: $k (expected: $($checks[$k]))" }
  Ok $k
}

# 5. Models into the package, next to the engine
Step "Adding the AI models (about 10 GB, this takes a few minutes)"
if (-not (Test-Path (Join-Path $pouli "bin\llama-server.exe"))) { Fail "llama-server.exe missing from the package." }
$dest = Join-Path $pouli "models"
New-Item -ItemType Directory -Force -Path $dest | Out-Null
foreach ($m in $ModelFiles) {
  Copy-Item (Join-Path $Models $m) $dest -Force
  $a = (Get-Item (Join-Path $Models $m)).Length
  $b = (Get-Item (Join-Path $dest $m)).Length
  if ($a -ne $b) { Fail "Copy of $m is incomplete." }
  Ok $m
}
Copy-Item (Join-Path $Models $VoiceModel) $dest -Force
if ((Get-Item (Join-Path $Models $VoiceModel)).Length -ne (Get-Item (Join-Path $dest $VoiceModel)).Length) {
  Fail "Copy of $VoiceModel is incomplete."
}
Ok $VoiceModel
$talkDest = Join-Path $dest "supertonic-3-int8"
New-Item -ItemType Directory -Force -Path $talkDest | Out-Null
foreach ($m in $TalkModelFiles) {
  Copy-Item (Join-Path $TalkModelDir $m) $talkDest -Force
  if ((Get-Item (Join-Path $TalkModelDir $m)).Length -ne (Get-Item (Join-Path $talkDest $m)).Length) {
    Fail "Copy of supertonic-3-int8\$m is incomplete."
  }
}
Ok "supertonic-3-int8 (Pouli Talk)"
foreach ($exe in @("whisper-server.exe", "pouli-talk.exe", "onnxruntime.dll", "sherpa-onnx-c-api.dll")) {
  if (-not (Get-ChildItem $unpacked -Recurse -Filter $exe | Select-Object -First 1)) { Fail "$exe missing from the package." }
}
Ok "Dictation and Pouli Talk helpers are in the package"

# 6. Final package
Step "Packing the final MSIX (10-20 minutes)"
$final = Join-Path $Work "MovBrowser-$Version.msix"
& $MakeAppx pack /d $unpacked /p $final /o | Out-Null
if ($LASTEXITCODE -ne 0 -or -not (Test-Path $final)) { Fail "makeappx pack failed." }
$gb = [math]::Round((Get-Item $final).Length / 1GB, 2)

Write-Host ""
Write-Host "Done: $final ($gb GB, Firefox engine $engine)" -ForegroundColor Green
Write-Host "Try it first, with a separate test profile:"
Write-Host "  & '$($root.FullName)' -no-remote -profile '$(Join-Path $Work "test-profile")'"
Write-Host "Upload it in Partner Center > Mov Browser > submission > Packages."
Write-Host "Optional cleanup afterwards: Remove-Item '$unpacked' -Recurse -Force; Remove-Item '$base'"