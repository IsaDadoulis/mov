# Builds the complete Mov Browser MSIX for the Microsoft Store:
# package -> MSIX -> unpack -> fix manifest -> add AI models -> pack.
#
# Usage (from E:\src\mov):
#   powershell -ExecutionPolicy Bypass -File .\build-msix.ps1
#   powershell -ExecutionPolicy Bypass -File .\build-msix.ps1 -Version 153.0.1.0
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
  [switch]$SkipPackage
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

function Step([string]$text) { Write-Host ""; Write-Host "==> $text" -ForegroundColor Magenta }
function Fail([string]$text) { Write-Host ""; Write-Host "FAILED: $text" -ForegroundColor Red; exit 1 }
function Ok([string]$text) { Write-Host "    OK  $text" -ForegroundColor Green }

if ($Version -notmatch '^\d+\.\d+\.\d+\.0$') {
  Fail "Version must look like 153.0.0.0 (four numbers, the last one 0)."
}
if (-not (Test-Path $MakeAppx)) { Fail "makeappx.exe not found at $MakeAppx" }

# 0. Pre-flight: models present and enough disk space
Step "Checking models and disk space"
foreach ($m in $ModelFiles) {
  $p = Join-Path $Models $m
  if (-not (Test-Path $p)) { Fail "Model missing: $p" }
  if ((Get-Item $p).Length -lt 100MB) { Fail "Model looks incomplete (too small): $p" }
}
Ok "All four model files found in $Models"
New-Item -ItemType Directory -Force -Path $Work | Out-Null
$drive = (Get-Item $Work).PSDrive
$freeGB = [math]::Round($drive.Free / 1GB, 1)
if ($freeGB -lt 25) { Fail "Only $freeGB GB free on $($drive.Name):. About 25 GB is needed." }
Ok "$freeGB GB free on $($drive.Name):"

Set-Location $Src

# 0b. Make sure Pouli's engine is in the build output. A clobber can leave it
#     out, and mach package then fails with "Missing file(s): .../pouli/bin/*".
Step "Checking Pouli's engine in the build output"
$engineSrc = Join-Path $Src "browser\components\pouli\bin"
$engineDst = Join-Path $Src "$ObjDir\dist\bin\browser\components\pouli\bin"
if (-not (Test-Path (Join-Path $engineSrc "llama-server.exe"))) { Fail "llama-server.exe not found in $engineSrc" }
$srcCount = (Get-ChildItem $engineSrc -File).Count
$dstCount = if (Test-Path $engineDst) { (Get-ChildItem $engineDst -File).Count } else { 0 }
if ($dstCount -lt $srcCount) {
  New-Item -ItemType Directory -Force -Path $engineDst | Out-Null
  Copy-Item (Join-Path $engineSrc "*") $engineDst -Force
  Ok "Copied $srcCount engine files into the build output"
} else {
  Ok "Engine present ($dstCount files)"
}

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
$unpacked = Join-Path $Work "unpacked"
if (Test-Path $base) { Remove-Item $base -Force }
if (Test-Path $unpacked) { Remove-Item $unpacked -Recurse -Force }
& .\mach repackage msix --input $zip.FullName --arch x86_64 --channel unofficial `
  --identity-name $IdentityName --publisher $Publisher `
  --publisher-display-name $PublisherDisplayName --makeappx $MakeAppx --unsigned --output $base
if ($LASTEXITCODE -ne 0 -or -not (Test-Path $base)) { Fail "mach repackage msix failed." }
Ok "Base MSIX created"

# 3. Unpack
Step "Unpacking"
& $MakeAppx unpack /p $base /d $unpacked /o | Out-Null
if ($LASTEXITCODE -ne 0) { Fail "makeappx unpack failed." }
Ok "Unpacked to $unpacked"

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
Step "Adding the AI models (about 9 GB, this takes a few minutes)"
$root = Get-ChildItem $unpacked -Recurse -Filter mov.exe | Select-Object -First 1
if (-not $root) { Fail "mov.exe not found inside the package." }
$pouli = Join-Path $root.DirectoryName "browser\components\pouli"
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

# 6. Final package
Step "Packing the final MSIX (10-20 minutes)"
$final = Join-Path $Work "MovBrowser-$Version.msix"
& $MakeAppx pack /d $unpacked /p $final /o | Out-Null
if ($LASTEXITCODE -ne 0 -or -not (Test-Path $final)) { Fail "makeappx pack failed." }
$gb = [math]::Round((Get-Item $final).Length / 1GB, 2)

Write-Host ""
Write-Host "Done: $final ($gb GB)" -ForegroundColor Green
Write-Host "Upload it in Partner Center > Mov Browser > submission > Packages."
Write-Host "Optional cleanup afterwards: Remove-Item '$unpacked' -Recurse -Force; Remove-Item '$base'"