# Merges a Firefox ESR security release into Mov, safely and repeatably.
#
#   powershell -ExecutionPolicy Bypass -File .\mov-tools\update-esr.ps1 -Version 153.9.0
#
# What it does:
#   1. Refuses to start with uncommitted work, or while a merge is open.
#   2. Fetches ONE Mozilla release tag (no "git pull", no "Sync fork").
#   3. Works on a new branch, esr-<version>. Your current branch isn't touched.
#   4. Conflicts: takes Mozilla's file only when Mov never edited it. If Mov did
#      edit it, the script stops and lists it for a person to look at.
#   5. Proves the result before committing: it must be Mozilla's release plus
#      exactly the files Mov had already changed. Otherwise nothing is committed.
#
# Undo, any time before you merge the branch:
#   git merge --abort            (if the script stopped half way)
#   git switch dev               (your branch is as it was)

param(
  [Parameter(Mandatory = $true)][string]$Version,
  [string]$Remote = "origin"
)

$ErrorActionPreference = "Stop"

function Step([string]$text) { Write-Host ""; Write-Host "==> $text" -ForegroundColor Magenta }
function Ok([string]$text) { Write-Host "    OK  $text" -ForegroundColor Green }
function Fail([string]$text) { Write-Host ""; Write-Host "STOPPED: $text" -ForegroundColor Red; exit 1 }
# git's output as a list of lines (never $null)
function GitLines { $r = @(& git -c core.quotepath=off @args); return ,$r }

if ($Version -notmatch '^\d+\.\d+\.\d+$') { Fail "Version must look like 153.9.0" }
$parts = $Version.Split(".")
# Mozilla's names: 153.9.0 -> FIREFOX_153_9_0esr_RELEASE
$Tag = "FIREFOX_$($parts[0])_$($parts[1])_$($parts[2])esr_RELEASE"
$Branch = "esr-$Version"

Step "Checking the repository"
$top = & git rev-parse --show-toplevel
if ($LASTEXITCODE -ne 0) { Fail "Run this from E:\src\mov." }
Set-Location $top
$gitDir = & git rev-parse --absolute-git-dir
if (Test-Path (Join-Path $gitDir "MERGE_HEAD")) { Fail "A merge is already open. Finish it, or run: git merge --abort" }
$dirty = GitLines status --porcelain
if ($LASTEXITCODE -ne 0) { Fail "git status failed." }
if ($dirty.Count -gt 0) {
  $dirty | Select-Object -First 15 | ForEach-Object { Write-Host "    $_" }
  Fail "Uncommitted work ($($dirty.Count) files). Commit it first."
}
$start = & git rev-parse --abbrev-ref HEAD
if ($start -eq "HEAD") { Fail "You are not on a branch. Run: git switch dev" }
& git show-ref --verify --quiet "refs/heads/$Branch"
if ($LASTEXITCODE -eq 0) { Fail "Branch $Branch already exists." }
Ok "Clean, on branch $start"

Step "Fetching $Tag from Mozilla"
& git fetch --no-tags $Remote "refs/tags/${Tag}:refs/tags/${Tag}"
if ($LASTEXITCODE -ne 0) { Fail "Couldn't fetch $Tag. Check the version and your connection." }
& git merge-base --is-ancestor $Tag HEAD
if ($LASTEXITCODE -eq 0) { Ok "$start already contains $Version. Nothing to do."; exit 0 }
$Prev = & git describe --tags --abbrev=0 --match "FIREFOX_*esr_RELEASE" HEAD
if ($LASTEXITCODE -ne 0 -or -not $Prev) { Fail "Couldn't tell which Firefox release Mov is on." }
Ok "Mov is on $Prev"

# What Mov changed, before the merge
$movFiles = GitLines diff --name-only --no-renames $Prev HEAD
if ($LASTEXITCODE -ne 0 -or $movFiles.Count -eq 0) { Fail "Couldn't list Mov's own changes." }
Ok "Mov's own changes: $($movFiles.Count) files"

Step "Merging on branch $Branch"
& git switch -c $Branch
if ($LASTEXITCODE -ne 0) { Fail "Couldn't create the branch." }
& git merge --no-ff --no-commit $Tag | Out-Null
if (-not (Test-Path (Join-Path $gitDir "MERGE_HEAD"))) {
  & git switch $start
  & git branch -D $Branch
  Fail "git couldn't start the merge (its message is above). Nothing was changed."
}

$conflicts = GitLines diff --name-only --diff-filter=U
$needsYou = @()
foreach ($f in $conflicts) {
  $ours = & git rev-parse --verify --quiet "HEAD:$f"
  $base = & git rev-parse --verify --quiet "${Prev}:$f"
  if ("$ours" -ne "$base") { $needsYou += $f; continue }
  & git rev-parse --verify --quiet "${Tag}:$f" | Out-Null
  if ($LASTEXITCODE -eq 0) { & git checkout --quiet $Tag -- $f } else { & git rm --quiet --force -- $f }
  if ($LASTEXITCODE -ne 0) { Fail "Couldn't take Mozilla's version of $f. Run: git merge --abort" }
}
Ok "$($conflicts.Count - $needsYou.Count) conflicts in files Mov never edited: took Mozilla's version"
if ($needsYou.Count -gt 0) {
  Write-Host ""
  $needsYou | ForEach-Object { Write-Host "    needs you: $_" -ForegroundColor Yellow }
  Fail "Mov and Mozilla changed the same lines in $($needsYou.Count) file(s). Nothing was committed. Undo with: git merge --abort"
}

Step "Checking the result"
$after = GitLines diff --cached --name-only --no-renames $Tag
$delta = @(Compare-Object -ReferenceObject $movFiles -DifferenceObject $after)
if ($delta.Count -gt 0) {
  $delta | Select-Object -First 20 | ForEach-Object {
    $what = if ($_.SideIndicator -eq "=>") { "differs from Mozilla, but Mov never changed it" } else { "Mov's change is gone" }
    Write-Host "    $($_.InputObject): $what" -ForegroundColor Yellow
  }
  Fail "The result isn't Mozilla $Version + Mov's $($movFiles.Count) files. Nothing was committed. Undo with: git merge --abort"
}
Ok "Exactly Mozilla $Version + Mov's $($movFiles.Count) files"
$theirs = GitLines diff --name-only --no-renames $Prev $Tag
$both = @($theirs | Where-Object { $movFiles -contains $_ })
Write-Host "    Changed by both (git combined them; look these over):"
$both | ForEach-Object { Write-Host "      $_" }

& git commit --quiet -m "Merge Firefox ESR $Version (security update)"
if ($LASTEXITCODE -ne 0) { Fail "The commit failed." }
Ok "Committed on $Branch"

Write-Host ""
Write-Host "Done. $start is unchanged; the update is on $Branch." -ForegroundColor Green
if ((& git rev-parse "${Prev}:CLOBBER") -ne (& git rev-parse "${Tag}:CLOBBER")) { Write-Host "Mozilla asks for a clean build this time: ./mach clobber, then build." }
