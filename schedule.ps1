#Requires -Version 7
<#
.SYNOPSIS
  Register the scheduled `gh-docket sync`, run from an elevated PowerShell.

.DESCRIPTION
  Registers a task that runs `gh-docket sync` every few minutes as the given user, whether or not they are
  logged on (S4U: no password stored, no desktop, so no window ever opens). Registering S4U needs
  elevation; the task itself runs unelevated as that user. Task Scheduler sees the real exit code.
  Then it runs the task once and shows the result. Run it again to change anything; it replaces the task.

  Defaults come from install.local.json beside this script: bin (where the gh-docket entry points are),
  config (for the store's folder, where the pass log goes) and task (the task's path and name).

.EXAMPLE
  pwsh -NoProfile -File ./schedule.ps1
  pwsh -NoProfile -File ./schedule.ps1 -User MACHINE\you -Minutes 4
#>
param(
  [string]$User = "$env:USERDOMAIN\$env:USERNAME",
  [int]$Minutes = 4,
  [string]$Bin,
  [string]$Config,
  [string]$Task
)
$ErrorActionPreference = 'Stop'
function Exit-WithError([string]$Message) { [Console]::Error.WriteLine($Message); exit 1 }

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { Exit-WithError 'Run this from an elevated PowerShell: registering a task that runs while logged off needs it.' }

$localFile = Join-Path $PSScriptRoot 'install.local.json'
$local = if (Test-Path $localFile) { Get-Content $localFile -Raw | ConvertFrom-Json } else { [pscustomobject]@{} }
if (-not $Bin) { $Bin = $local.bin }
if (-not $Config) { $Config = $local.config }
if (-not $Task) { $Task = if ($local.task) { $local.task } else { '\gh-docket-sync' } }
if (-not $Bin -or -not $Config) { Exit-WithError 'Needs -Bin and -Config, or install.local.json' }

$shim = (Join-Path $Bin 'gh-docket.cmd') -replace '/', '\'
if (-not (Test-Path $shim)) { Exit-WithError "$shim is missing; run node install.mjs first" }
$store = (Get-Content $Config -Raw | ConvertFrom-Json).store
$logDir = (Split-Path -Parent $store) -replace '/', '\'
$usage = Join-Path $logDir 'usage.jsonl'
$taskPath = ($Task.Substring(0, $Task.LastIndexOf('\') + 1)), ($Task.Substring($Task.LastIndexOf('\') + 1))

# cmd runs the entry point so the pass's log lines land in a file; the pass report itself is in usage.jsonl.
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\cmd.exe" `
  -Argument "/d /c `"`"$shim`" sync >NUL 2>`"$(Join-Path $logDir 'last-sync.err')`"`"" -WorkingDirectory $logDir
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes $Minutes)
# Normal priority: at the default 7 (below normal), with Windows holding the background pass on its efficiency cores,
# a pass that takes 20 s took 61 s under full CPU load and stopped at its deadline.
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 3) `
  -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -Priority 5
$principal = New-ScheduledTaskPrincipal -UserId $User -LogonType S4U -RunLevel Limited

Register-ScheduledTask -TaskPath $taskPath[0] -TaskName $taskPath[1] -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force `
  -Description "gh-docket sync every $Minutes minutes, so reads stay fresh. Each pass is a line in $usage; its log is last-sync.err. Registered by $PSCommandPath." | Out-Null
Write-Output "Registered $Task as $User (S4U), every $Minutes minutes."

# One run now, to prove the task can reach the token, GitHub and the store as that user.
$before = if (Test-Path $usage) { (Get-Content $usage | Measure-Object -Line).Lines } else { 0 }
Start-ScheduledTask -TaskPath $taskPath[0] -TaskName $taskPath[1]
$deadline = (Get-Date).AddSeconds(150)
do { Start-Sleep -Seconds 3; $t = Get-ScheduledTask -TaskPath $taskPath[0] -TaskName $taskPath[1] } while ($t.State -eq 'Running' -and (Get-Date) -lt $deadline)
$info = Get-ScheduledTaskInfo -TaskPath $taskPath[0] -TaskName $taskPath[1]
Write-Output "First run: result $($info.LastTaskResult) (0 is a complete pass, 2 stopped early or stale, 1 error); next $($info.NextRunTime)"
if ((Test-Path $usage) -and (Get-Content $usage | Measure-Object -Line).Lines -gt $before) { Write-Output "Its usage line: $(Get-Content $usage -Tail 1)" }
else { Write-Output "No usage line was written; read $(Join-Path $logDir 'last-sync.err')" }
