<#
.SYNOPSIS
  GMS print helper: prints TA sheets on the weigh-in desk PC as soon as they are ready,
  with no print dialog and no browser left open.

.DESCRIPTION
  It logs in to the site as an official account with the weigh-in permission (a station
  account such as "Weigh-in station"), and every few seconds opens the Weigh-in page of
  each competition that account works. When sheets are waiting it asks the site for them
  (the same "Print all not printed yet" the page has, so each sheet prints once, even with
  a browser printing at another desk) and sends the PDF straight to the printer with
  SumatraPDF, a free PDF reader that prints silently.

  Every sheet is also kept in the helper's folder (sheets\), so one lost to a paper jam can
  be printed again from there, or from the Weigh-in page's Reprint.

  First time:   powershell -ExecutionPolicy Bypass -File gms-print-helper.ps1 -Setup
  It then starts by itself each time this Windows user logs in.
  Stop it:      powershell -ExecutionPolicy Bypass -File gms-print-helper.ps1 -Remove

.PARAMETER Setup   Asks for the site, account, password and printer, saves them for this
                   Windows user (the password encrypted so only this user can read it),
                   and starts the helper at every login.
.PARAMETER Remove  Stops the helper and deletes its settings and saved sheets.
.PARAMETER Once    Checks once and stops (for testing).
.PARAMETER SaveOnly  Saves the sheets without printing them (for testing).
#>
param(
  [switch]$Setup,
  [switch]$Remove,
  [switch]$Once,
  [switch]$SaveOnly
)

$ErrorActionPreference = 'Stop'
# Windows PowerShell 5.1 may not offer TLS 1.2 by itself; the site needs it.
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$Dir = if ($env:GMS_PRINT_HELPER_DIR) { $env:GMS_PRINT_HELPER_DIR } else { Join-Path $env:APPDATA 'GMS-print-helper' }
$ConfigFile = Join-Path $Dir 'config.json'
$CredentialFile = Join-Path $Dir 'credential.xml'
$LogFile = Join-Path $Dir 'print-helper.log'
$SheetsDir = Join-Path $Dir 'sheets'
$TaskName = 'GMS print helper'

function Write-Log([string]$Message) {
  $line = '{0}  {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
  Write-Host $line
  if (Test-Path $Dir) { Add-Content -Path $LogFile -Value $line }
}

function Find-Sumatra {
  $places = @(
    (Join-Path $env:LOCALAPPDATA 'SumatraPDF\SumatraPDF.exe'),
    (Join-Path $env:ProgramFiles 'SumatraPDF\SumatraPDF.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'SumatraPDF\SumatraPDF.exe')
  )
  foreach ($place in $places) { if ($place -and (Test-Path $place)) { return $place } }
  return $null
}

if ($Remove) {
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  }
  if (Test-Path $Dir) { Remove-Item -Recurse -Force $Dir }
  Write-Host 'The GMS print helper is stopped and its settings and saved sheets are deleted.'
  return
}

if ($Setup) {
  New-Item -ItemType Directory -Force -Path $Dir | Out-Null
  $site = Read-Host 'Site address [https://gms-demo-961e.up.railway.app]'
  if (-not $site) { $site = 'https://gms-demo-961e.up.railway.app' }
  $account = Read-Host 'Station account name (an official account with the weigh-in permission)'
  $password = Read-Host 'Its password' -AsSecureString
  $printers = @(Get-Printer -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Name)
  if ($printers.Count -gt 0) {
    Write-Host 'Printers on this PC:'
    for ($i = 0; $i -lt $printers.Count; $i++) { Write-Host ('  {0}. {1}' -f ($i + 1), $printers[$i]) }
  }
  $pick = Read-Host 'Number of the printer for TA sheets (Enter for the Windows default printer)'
  $printer = ''
  if ($pick -match '^\d+$' -and [int]$pick -ge 1 -and [int]$pick -le $printers.Count) { $printer = $printers[[int]$pick - 1] }
  $sumatra = Find-Sumatra
  if (-not $sumatra) {
    Write-Host ''
    Write-Host 'SumatraPDF is needed to print without a dialog. Install it from https://www.sumatrapdfreader.org'
    Write-Host '(the normal installer is fine), then run this setup again.'
    return
  }
  @{ site = $site.TrimEnd('/'); printer = $printer; sumatra = $sumatra; intervalSeconds = 10 } | ConvertTo-Json | Set-Content -Path $ConfigFile -Encoding UTF8
  # Encrypted with Windows (DPAPI): only this Windows user, on this PC, can read it back.
  New-Object System.Management.Automation.PSCredential($account, $password) | Export-Clixml -Path $CredentialFile

  # Run from the helper's own folder, so the downloaded copy can be deleted.
  $installed = Join-Path $Dir 'gms-print-helper.ps1'
  if ($PSCommandPath -ne $installed) { Copy-Item -Path $PSCommandPath -Destination $installed -Force }
  Write-Host 'Checking the login...'
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installed -Once -SaveOnly
  if ($LASTEXITCODE -ne 0) { Write-Host 'The check failed: see the message above, then run the setup again.'; return }

  $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}"' -f $installed)
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
  Start-ScheduledTask -TaskName $TaskName
  Write-Host ''
  Write-Host ('Done. TA sheets now print by themselves to {0}.' -f $(if ($printer) { $printer } else { 'the default printer' }))
  Write-Host ('It starts at every login. Its log and a copy of every sheet are in {0}' -f $Dir)
  return
}

# --- The helper itself ---
if (-not (Test-Path $ConfigFile) -or -not (Test-Path $CredentialFile)) {
  Write-Host 'Not set up yet. Run: powershell -ExecutionPolicy Bypass -File gms-print-helper.ps1 -Setup'
  exit 1
}
$config = Get-Content -Raw -Path $ConfigFile | ConvertFrom-Json
$credential = Import-Clixml -Path $CredentialFile
$site = $config.site
New-Item -ItemType Directory -Force -Path $SheetsDir | Out-Null
$script:session = $null

function Get-Token([string]$Html) {
  if ($Html -match 'name="_csrf" value="([^"]+)"') { return $Matches[1] }
  return $null
}
function Test-LoginPage([string]$Html) { return $Html -match 'action="/login"' -and $Html -match 'name="password"' }

function Connect-Site {
  $script:session = New-Object Microsoft.PowerShell.Commands.WebRequestSession
  $page = Invoke-WebRequest -Uri "$site/login" -WebSession $script:session -UseBasicParsing
  $body = @{ _csrf = (Get-Token $page.Content); email = $credential.UserName; password = $credential.GetNetworkCredential().Password }
  try {
    $result = Invoke-WebRequest -Uri "$site/login" -Method Post -Body $body -WebSession $script:session -UseBasicParsing
  } catch {
    throw ('The site refused the login for "{0}": check the account name and password, and that the account has not expired.' -f $credential.UserName)
  }
  if (Test-LoginPage $result.Content) { throw ('The site refused the login for "{0}".' -f $credential.UserName) }
  Write-Log ('Logged in as {0}.' -f $credential.UserName)
}

# A page, logging in again when the session has ended.
function Get-SitePage([string]$Path) {
  if (-not $script:session) { Connect-Site }
  $page = Invoke-WebRequest -Uri "$site$Path" -WebSession $script:session -UseBasicParsing
  if (Test-LoginPage $page.Content) {
    Connect-Site
    $page = Invoke-WebRequest -Uri "$site$Path" -WebSession $script:session -UseBasicParsing
  }
  return $page
}

function Send-ToPrinter([string]$File) {
  $arguments = if ($config.printer) { @('-print-to', ('"{0}"' -f $config.printer), '-silent', ('"{0}"' -f $File)) } else { @('-print-to-default', '-silent', ('"{0}"' -f $File)) }
  $process = Start-Process -FilePath $config.sumatra -ArgumentList $arguments -Wait -PassThru -WindowStyle Hidden
  if ($process.ExitCode -ne 0) { throw ('SumatraPDF could not print {0} (exit code {1}). The sheet is kept there to print by hand.' -f $File, $process.ExitCode) }
}

# One check: every competition this account works, its waiting sheets printed as one PDF.
function Invoke-Check {
  $official = Get-SitePage '/official'
  $ids = [regex]::Matches($official.Content, '/admin/competitions/(\d+)/weigh-in') | ForEach-Object { $_.Groups[1].Value } | Sort-Object -Unique
  foreach ($id in $ids) {
    $weighIn = Get-SitePage "/admin/competitions/$id/weigh-in"
    if ($weighIn.Content -notmatch 'name="pending" value="1"') { continue }
    $token = Get-Token $weighIn.Content
    $answer = Invoke-WebRequest -Uri "$site/admin/competitions/$id/ta-sheets" -Method Post -Body @{ _csrf = $token; pending = '1' } -WebSession $script:session -UseBasicParsing
    if ([string]$answer.Headers['Content-Type'] -notlike 'application/pdf*') { continue }
    $file = Join-Path $SheetsDir ('competition-{0}-{1}.pdf' -f $id, (Get-Date -Format 'yyyyMMdd-HHmmss'))
    [IO.File]::WriteAllBytes($file, $answer.RawContentStream.ToArray())
    if ($SaveOnly) { Write-Log "Saved new TA sheets for competition $id to $file" }
    else {
      Send-ToPrinter $file
      Write-Log "Printed new TA sheets for competition $id ($file)"
    }
  }
  # Keep two weeks of sheets.
  Get-ChildItem -Path $SheetsDir -Filter *.pdf | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-14) } | Remove-Item -Force
}

if ($Once) {
  try { Invoke-Check; Write-Log 'Checked once.'; exit 0 } catch { Write-Log ('Error: {0}' -f $_.Exception.Message); exit 1 }
}

Write-Log ('Started. Checking {0} every {1} seconds.' -f $site, $config.intervalSeconds)
while ($true) {
  try { Invoke-Check }
  catch {
    Write-Log ('Error: {0}' -f $_.Exception.Message)
    # A fresh login next time, in case the session or the account changed.
    $script:session = $null
    Start-Sleep -Seconds 30
  }
  Start-Sleep -Seconds ([int]$config.intervalSeconds)
}
