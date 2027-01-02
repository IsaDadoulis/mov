# Puts the Kirmizi Browser demo together: the build from GitHub + Pouli's
# engine + the Turkish AI model -> a folder that runs, and a desktop shortcut.
#
#   powershell -ExecutionPolicy Bypass -File .\mov-tools\kirmizi\make-demo.ps1 -From C:\path\kirmizi-base.zip
#
# Nothing is installed and Mov isn't touched: Kirmizi has its own profile.

param(
  [Parameter(Mandatory = $true)][string]$From,
  [string]$Model = "D:\Mavi\Dem-Bilge-9B-Instruct-TR-Q4_K_M.gguf",
  [string]$Out = "D:\KirmiziDemo",
  # The folder with llama-server.exe. Mov's own engine by default.
  [string]$Engine = "E:\src\mov\browser\components\pouli\bin",
  # TUBITAK's Bilge-embedding-1B finds the right pages of a PDF. It needs
  # llama.cpp b13852 or newer, so it has its own engine folder.
  [string]$Finder = "D:\Mavi\Kagan-Bilge-embedding-1B-Q8_0.gguf",
  [string]$FinderEngine = "D:\Mavi\llama",
  [string]$Desktop = [Environment]::GetFolderPath("Desktop")
)

$ErrorActionPreference = "Stop"
$ModelName = "Dem-Bilge-9B-Instruct-TR-Q4_K_M.gguf"
$ModelPage = "https://huggingface.co/0smanturgut/Dem-Bilge-9B-Instruct-TR-GGUF"

function Step([string]$text) { Write-Host ""; Write-Host "==> $text" -ForegroundColor Red }
function Fail([string]$text) { Write-Host ""; Write-Host "FAILED: $text" -ForegroundColor Yellow; exit 1 }
function Ok([string]$text) { Write-Host "    OK  $text" -ForegroundColor Green }

Step "Checking what's needed"
if (-not (Test-Path -LiteralPath $From -PathType Leaf)) { Fail "File not found: $From" }
if (-not (Test-Path -LiteralPath $Model -PathType Leaf)) { Fail "The AI model isn't at $Model. Download $ModelName from $ModelPage (Files)." }
$size = (Get-Item -LiteralPath $Model).Length
if ($size -lt 5000000000) { Fail "The AI model looks incomplete: $([math]::Round($size / 1GB, 2)) GB. Download it again." }
if (-not (Test-Path -LiteralPath (Join-Path $Engine "llama-server.exe"))) { Fail "llama-server.exe isn't in $Engine" }
if (-not (Test-Path -LiteralPath $Finder -PathType Leaf)) { Fail "Bilge-embedding isn't at $Finder. Give its place with -Finder." }
if ((Get-Item -LiteralPath $Finder).Length -lt 1000000000) { Fail "Bilge-embedding looks incomplete. Download it again." }
if (-not (Test-Path -LiteralPath (Join-Path $FinderEngine "llama-server.exe"))) { Fail "llama-server.exe isn't in $FinderEngine. Give its place with -FinderEngine." }
if (Get-Process mov -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "$Out\*" }) { Fail "Kirmizi is open. Close it first." }
Ok "Build, model ($([math]::Round($size / 1GB, 2)) GB) and engine found"

Step "Unpacking the build"
$app = Join-Path $Out "Kirmizi"
$download = Join-Path $Out "download"
foreach ($old in $app, $download) { if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Recurse -Force } }
New-Item -ItemType Directory -Force -Path $download | Out-Null
Expand-Archive -LiteralPath $From -DestinationPath $download
$zip = Get-ChildItem -LiteralPath $download -Filter "mov-*.win64.zip" | Select-Object -First 1
$hash = Join-Path $download "kirmizi.sha256"
if (-not $zip -or -not (Test-Path -LiteralPath $hash)) { Fail "This isn't kirmizi-base.zip from GitHub." }
if ((Get-FileHash -LiteralPath $zip.FullName -Algorithm SHA256).Hash -ne ([IO.File]::ReadAllText($hash)).Trim()) { Fail "The download is damaged. Download it again." }
$stage = Join-Path $download "app"
Expand-Archive -LiteralPath $zip.FullName -DestinationPath $stage
$exe = Get-ChildItem -LiteralPath $stage -Recurse -Filter mov.exe | Select-Object -First 1
if (-not $exe) { Fail "mov.exe isn't in the build." }
Move-Item -LiteralPath $exe.DirectoryName -Destination $app
$ini = [IO.File]::ReadAllText((Join-Path $app "application.ini"))
if ($ini -notmatch "(?m)^Name=Kirmizi\s*$") { Fail "This build is not Kirmizi (see application.ini)." }
Ok "Kirmizi $([regex]::Match($ini, '(?m)^Version=([0-9.]+)').Groups[1].Value), commit $(([IO.File]::ReadAllText((Join-Path $download 'kirmizi.commit'))).Trim())"

Step "Adding the AI engine and the model"
$pouli = Join-Path $app "browser\components\pouli"
# No dictation and no voice in this edition: the GitHub build only has stand-ins for them.
foreach ($part in "bin", "whisper", "talk") {
  $dir = Join-Path $pouli $part
  if (Test-Path -LiteralPath $dir) { Remove-Item -LiteralPath $dir -Recurse -Force }
}
$bin = Join-Path $pouli "bin"
New-Item -ItemType Directory -Force -Path $bin | Out-Null
Get-ChildItem -LiteralPath $Engine -File | Where-Object { $_.Name -eq "llama-server.exe" -or $_.Extension -eq ".dll" } |
  ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $bin }
Ok "Engine: $((Get-ChildItem -LiteralPath $bin -File).Count) files"
$models = Join-Path $pouli "models"
New-Item -ItemType Directory -Force -Path $models | Out-Null
$target = Join-Path $models $ModelName
function Add-Model([string]$source, [string]$destination) {
  if ((Split-Path -Qualifier $source) -eq (Split-Path -Qualifier $Out)) {
    # The same file under a second name: needs no extra space.
    New-Item -ItemType HardLink -Path $destination -Target $source | Out-Null
  } else {
    Copy-Item -LiteralPath $source -Destination $destination
  }
  if ((Get-Item -LiteralPath $destination).Length -ne (Get-Item -LiteralPath $source).Length) { Fail "The copy of $source is incomplete." }
  Ok (Split-Path -Leaf $destination)
}
Add-Model $Model $target

Step "Adding Bilge-embedding, which finds the right pages"
$finderBin = Join-Path $pouli "finder"
New-Item -ItemType Directory -Force -Path $finderBin | Out-Null
# The server's own files only, not the other tools of llama.cpp.
Get-ChildItem -LiteralPath $FinderEngine -File |
  Where-Object { $_.Name -eq "llama-server.exe" -or ($_.Extension -eq ".dll" -and ($_.Name -notlike "llama-*-impl.dll" -or $_.Name -eq "llama-server-impl.dll")) -or $_.Name -like "LICENSE*" } |
  ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $finderBin }
Ok "Engine: $((Get-ChildItem -LiteralPath $finderBin -File).Count) files"
Add-Model $Finder (Join-Path $models "Bilge-embedding-1B-Q8_0.gguf")

Step "Adding the model's licence files"
# The Bilge licence asks for them wherever the model is passed on.
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
foreach ($file in "LICENSE", "NOTICE", "TRADEMARK.md") {
  try {
    Invoke-WebRequest -UseBasicParsing -Uri "$ModelPage/resolve/main/$file" -OutFile (Join-Path $models $file)
    Ok $file
  } catch {
    Write-Host "    !!  $file couldn't be downloaded: $($_.Exception.Message)" -ForegroundColor Yellow
    Write-Host "        Fine for trying it yourself. Add it before you give the folder to anyone." -ForegroundColor Yellow
  }
}

Step "Finishing"
Remove-Item -LiteralPath $download -Recurse -Force
if ($Desktop) {
  $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $Desktop "Kirmizi Browser.lnk"))
  $shortcut.TargetPath = Join-Path $app "mov.exe"
  $shortcut.WorkingDirectory = $app
  $shortcut.Save()
  Ok "Shortcut on the desktop"
}
Write-Host ""
Write-Host "Done. Close Mov, then start 'Kirmizi Browser' from the desktop." -ForegroundColor Green
Write-Host "The first start of the AI can take a few minutes."
