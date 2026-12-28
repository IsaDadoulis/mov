# Merges a Firefox ESR security release into Mov, safely and repeatably.
#
#   powershell -ExecutionPolicy Bypass -File .\mov-tools\update-esr.ps1 -Version 153.9.0
#
# What it does:
#   1. Refuses to start with uncommitted work, or while a merge is open.
#   2. Fetches ONE Mozilla release tag (no "git pull", no "Sync fork").
#   3. Merges inside git's database and puts the result on a new branch,
#      esr-<version>. Your files, your branch and your build folder are NOT
#      touched, so quick builds keep working. The new branch is built on GitHub
#      (.github/workflows/mov-build.yml).
#   4. Conflicts: takes Mozilla's file only when Mov never edited it. If Mov did
#      edit it, the script stops and lists it for a person to look at.
#   5. Proves the result before saving it: it must be Mozilla's release plus
#      exactly the files Mov had already changed. Otherwise nothing is saved.
#
# Undo: git branch -D esr-<version>

param(
  [Parameter(Mandatory = $true)][string]$Version,
  [string]$Remote = "origin"
)

# Not "Stop": Windows PowerShell 5 treats git's progress lines as errors then.
# Every git call below checks its exit code instead.
$ErrorActionPreference = "Continue"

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
$gitVersion = [regex]::Match("$(& git --version)", '\d+\.\d+').Value
if ([version]$gitVersion -lt [version]"2.40") { Fail "This needs git 2.40 or newer (you have $gitVersion)." }
$gitDir = & git rev-parse --absolute-git-dir
if (Test-Path (Join-Path $gitDir "MERGE_HEAD")) { Fail "A merge is already open. Finish it, or run: git merge --abort" }
$dirty = GitLines status --porcelain --untracked-files=no
if ($LASTEXITCODE -ne 0) { Fail "git status failed." }
if ($dirty.Count -gt 0) {
  $dirty | Select-Object -First 15 | ForEach-Object { Write-Host "    $_" }
  Fail "Uncommitted work ($($dirty.Count) files). Commit it first."
}
$start = & git rev-parse --abbrev-ref HEAD
if ($start -eq "HEAD") { Fail "You are not on a branch. Run: git switch dev" }
if ($start -like "esr-*") { Fail "You are on $start. Run: git switch dev" }
& git show-ref --verify --quiet "refs/heads/$Branch"
if ($LASTEXITCODE -eq 0) { Fail "Branch $Branch already exists. To start over: git branch -D $Branch" }
Ok "Clean, on branch $start"

Step "Fetching $Tag from Mozilla"
& git fetch --no-tags $Remote "refs/tags/${Tag}:refs/tags/${Tag}"
if ($LASTEXITCODE -ne 0) { Fail "Couldn't fetch $Tag. Check the version and your connection." }
$ours = & git rev-parse HEAD
$theirs = & git rev-list -n 1 $Tag
if ($LASTEXITCODE -ne 0 -or -not $theirs) { Fail "Couldn't read $Tag." }
& git merge-base --is-ancestor $theirs $ours
if ($LASTEXITCODE -eq 0) { Ok "$start already contains $Version. Nothing to do."; exit 0 }
$Prev = & git describe --tags --abbrev=0 --match "FIREFOX_*esr_RELEASE" HEAD
if ($LASTEXITCODE -ne 0 -or -not $Prev) { Fail "Couldn't tell which Firefox release Mov is on." }
Ok "Mov is on $Prev"

# What Mov changed, before the merge
$movFiles = GitLines diff --name-only --no-renames $Prev $ours
if ($LASTEXITCODE -ne 0 -or $movFiles.Count -eq 0) { Fail "Couldn't list Mov's own changes." }
Ok "Mov's own changes: $($movFiles.Count) files"

Step "Merging (your files stay as they are)"
$out = GitLines merge-tree --write-tree --name-only --no-messages $ours $theirs
$code = $LASTEXITCODE
if ($code -gt 1 -or $out.Count -eq 0 -or $out[0] -notmatch '^[0-9a-f]{40,64}$') { Fail "git couldn't merge (exit code $code)." }
$tree = $out[0]
$conflicts = @($out | Select-Object -Skip 1 | Where-Object { $_ } | Select-Object -Unique)

$needsYou = @()
foreach ($f in $conflicts) {
  $mine = & git rev-parse --verify --quiet "${ours}:$f"
  $base = & git rev-parse --verify --quiet "${Prev}:$f"
  if ("$mine" -ne "$base") { $needsYou += $f }
}
if ($needsYou.Count -gt 0) {
  Write-Host ""
  $needsYou | ForEach-Object { Write-Host "    needs you: $_" -ForegroundColor Yellow }
  Fail "Mov and Mozilla changed the same lines in $($needsYou.Count) file(s). Nothing was saved."
}
if ($conflicts.Count -gt 0) {
  # A separate index, so the real one (and your files) stay out of it.
  $oldIndex = $env:GIT_INDEX_FILE
  $env:GIT_INDEX_FILE = Join-Path $gitDir "mov-esr-index"
  try {
    & git read-tree $tree
    if ($LASTEXITCODE -ne 0) { Fail "Couldn't read the merged files." }
    foreach ($f in $conflicts) {
      $entry = GitLines ls-tree $theirs -- $f
      if ($entry.Count -eq 1 -and $entry[0] -match '^(\d+) blob ([0-9a-f]+)\t') {
        & git update-index --add --cacheinfo "$($Matches[1]),$($Matches[2]),$f"
      } else {
        & git update-index --force-remove -- $f
      }
      if ($LASTEXITCODE -ne 0) { Fail "Couldn't take Mozilla's version of $f. Nothing was saved." }
    }
    $tree = & git write-tree
    if ($LASTEXITCODE -ne 0) { Fail "Couldn't write the merged files. Nothing was saved." }
  } finally {
    Remove-Item $env:GIT_INDEX_FILE -Force -ErrorAction SilentlyContinue
    if ($oldIndex) { $env:GIT_INDEX_FILE = $oldIndex } else { Remove-Item Env:GIT_INDEX_FILE -ErrorAction SilentlyContinue }
  }
}
Ok "$($conflicts.Count) conflicts, all in files Mov never edited: took Mozilla's version"

Step "Checking the result"
$after = GitLines diff --name-only --no-renames $theirs $tree
$delta = @(Compare-Object -ReferenceObject $movFiles -DifferenceObject $after)
if ($delta.Count -gt 0) {
  $delta | Select-Object -First 20 | ForEach-Object {
    $what = if ($_.SideIndicator -eq "=>") { "differs from Mozilla, but Mov never changed it" } else { "Mov's change is gone" }
    Write-Host "    $($_.InputObject): $what" -ForegroundColor Yellow
  }
  Fail "The result isn't Mozilla $Version + Mov's $($movFiles.Count) files. Nothing was saved."
}
$mozChanged = GitLines diff --name-only --no-renames $Prev $theirs
$known = New-Object 'System.Collections.Generic.HashSet[string]' (,[string[]]$mozChanged)
$moved = GitLines diff --name-only --no-renames $ours $tree
$strange = @($moved | Where-Object { -not $known.Contains($_) })
if ($strange.Count -gt 0) {
  $strange | Select-Object -First 20 | ForEach-Object { Write-Host "    ${_}: changed, but not by Mozilla" -ForegroundColor Yellow }
  Fail "The merge changed $($strange.Count) file(s) that Mozilla didn't. Nothing was saved."
}
$engine = "$(& git show "${tree}:browser/config/version.txt")".Trim()
if ($engine -ne $Version) { Fail "The result says it is version '$engine', not $Version. Nothing was saved." }
Ok "Exactly Mozilla $Version + Mov's $($movFiles.Count) files"
Write-Host "    Changed by both (git combined them; look these over):"
$movFiles | Where-Object { $known.Contains($_) } | ForEach-Object { Write-Host "      $_" }

$commit = & git commit-tree $tree -p $ours -p $theirs -m "Merge Firefox ESR $Version (security update)"
if ($LASTEXITCODE -ne 0 -or -not $commit) { Fail "Couldn't save the merge." }
& git branch --no-track $Branch $commit
if ($LASTEXITCODE -ne 0) { Fail "Couldn't create the branch $Branch." }
Ok "Saved on branch $Branch"

Write-Host ""
Write-Host "Done. $start and your build folder are unchanged." -ForegroundColor Green
Write-Host "To build it on GitHub:  git push mov $Branch"
