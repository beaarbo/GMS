# Updates the self-hosted GMS site to the newest version on GitHub, in one go.
#
# Run in PowerShell as administrator (or over SSH as an administrator):
#   powershell -ExecutionPolicy Bypass -File C:\gms\tools\update-site.ps1
#
# It stops the site (the task and any node still running server.js, which would
# otherwise lock better_sqlite3.node so npm fails with EPERM), pulls, installs,
# starts the task again and waits for /healthz to answer ok. If the pull or the
# install fails, the site is started again on the version it had.
#
# Options: -Dir (default C:\gms), -Task (default "GMS site"), -Port (default 3000),
# -Force (reinstall and restart even when already up to date).
# ASCII only: Windows PowerShell 5.1 reads scripts without a BOM as ANSI.

param(
  [string]$Dir = 'C:\gms',
  [string]$Task = 'GMS site',
  [int]$Port = 3000,
  [switch]$Force
)

$ErrorActionPreference = 'Continue'

function Say($text, $color = 'Gray') { Write-Host $text -ForegroundColor $color }

function Stop-Site {
  Say "Stopping the site..."
  schtasks /end /tn "$Task" | Out-Null
  $running = Get-CimInstance Win32_Process -Filter "name='node.exe'" | Where-Object { $_.CommandLine -match 'server\.js' }
  foreach ($process in $running) {
    Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue
  }
  # Give Windows a moment to release the files.
  Start-Sleep -Seconds 2
}

function Start-Site {
  Say "Starting the site..."
  schtasks /run /tn "$Task" | Out-Null
}

function Wait-Healthy {
  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Seconds 2
    try {
      $answer = Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 "http://localhost:$Port/healthz"
      if ($answer.Content.Trim() -eq 'ok') { return $true }
    } catch { }
  }
  return $false
}

function Install-Packages {
  for ($attempt = 1; $attempt -le 2; $attempt++) {
    & npm ci --omit=dev --no-audit --no-fund
    if ($LASTEXITCODE -eq 0) { return $true }
    if ($attempt -eq 1) {
      Say "The install failed; trying once more in 5 seconds..." Yellow
      Stop-Site
      Start-Sleep -Seconds 5
    }
  }
  return $false
}

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) {
  Say "Run this in PowerShell opened as administrator (right-click, Run as administrator)." Red
  exit 1
}
if (-not (Test-Path (Join-Path $Dir 'server.js'))) {
  Say "There is no GMS site in $Dir. Pass -Dir with the folder it is in." Red
  exit 1
}

Set-Location $Dir
$before = (& git rev-parse --short HEAD).Trim()
Say "Checking GitHub for a new version..."
& git fetch --quiet origin
if ($LASTEXITCODE -ne 0) {
  Say "Could not reach GitHub. Check the internet connection; nothing was changed." Red
  exit 1
}
$behind = [int]((& git rev-list --count HEAD..'@{u}').Trim())
if ($behind -eq 0 -and -not $Force) {
  Say "Already up to date ($before). Nothing to do." Green
  exit 0
}
if ($behind -gt 0) { Say "$behind new change(s) to install." }

Stop-Site

& git pull --ff-only --quiet
if ($LASTEXITCODE -ne 0) {
  Say "git pull failed (see above). The site is started again on the version it had ($before)." Red
  Say "If it says local changes would be overwritten, run: git -C $Dir status" Yellow
  Start-Site
  exit 1
}
$after = (& git rev-parse --short HEAD).Trim()

Say "Installing packages..."
if (-not (Install-Packages)) {
  Say "npm ci failed twice. Going back to $before so the site can start..." Red
  & git reset --hard --quiet $before
  Install-Packages | Out-Null
  Start-Site
  if (Wait-Healthy) { Say "The site is running the old version ($before). Paste the npm error above to get help." Yellow }
  else { Say "The site did not come back. Read C:\gms-data\server.log." Red }
  exit 1
}

Start-Site
Say "Waiting for the site to answer..."
if (Wait-Healthy) {
  Say "Updated $before -> $after. The site is up: http://localhost:$Port/healthz says ok." Green
  exit 0
}
Say "Updated to $after, but the site did not answer within a minute. Read the end of the log:" Red
Say "  Get-Content C:\gms-data\server.log -Tail 30" Red
exit 1
