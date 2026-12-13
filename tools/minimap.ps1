param(
  [Parameter(Position = 0)]
  [ValidateSet('start', 'stop', 'status', 'backup', 'restore-drill', 'install-autostart', 'uninstall-autostart', 'install-backup', 'uninstall-backup')]
  [string]$Command = 'status'
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$Node = (Get-Command node -ErrorAction Stop).Source
$Port = if ($env:PORT) { [int]$env:PORT } else { 8765 }
$BaseUrl = "http://127.0.0.1:$Port"
$ServerTaskName = 'Minimap-Server'
$BackupTaskName = 'Minimap-Backup'

function Get-Listener {
  Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
}

function Invoke-Health {
  try {
    Invoke-RestMethod -Uri "$BaseUrl/healthz" -TimeoutSec 3
  } catch {
    $null
  }
}

function Start-Minimap {
  $listener = Get-Listener
  if ($listener) {
    Write-Output "Minimap already running (PID $($listener.OwningProcess))"
    return
  }
  New-Item -ItemType Directory -Force -Path (Join-Path $Root 'var') | Out-Null
  $process = Start-Process -FilePath $Node `
    -ArgumentList @('server/index.js') `
    -WorkingDirectory $Root `
    -WindowStyle Hidden `
    -PassThru `
    -RedirectStandardOutput (Join-Path $Root 'var/server.stdout.log') `
    -RedirectStandardError (Join-Path $Root 'var/server.stderr.log')
  for ($attempt = 0; $attempt -lt 30; $attempt += 1) {
    Start-Sleep -Milliseconds 200
    if (Invoke-Health) {
      Write-Output "Minimap started (PID $($process.Id)) at $BaseUrl"
      return
    }
    if ($process.HasExited) { throw "Minimap exited during startup. Check var/server.stderr.log." }
  }
  throw "Minimap did not become healthy at $BaseUrl"
}

function Stop-Minimap {
  $listener = Get-Listener
  if (-not $listener) {
    Write-Output 'Minimap is not running'
    return
  }
  $process = Get-CimInstance Win32_Process -Filter "ProcessId = $($listener.OwningProcess)" -ErrorAction SilentlyContinue
  if (-not $process -or $process.Name -ne 'node.exe' -or $process.CommandLine -notmatch 'server[/\\]index\.js') {
    throw "Port $Port is occupied by an unexpected process (PID $($listener.OwningProcess)); refusing to stop it."
  }
  Stop-Process -Id $listener.OwningProcess -Force
  Write-Output "Minimap stopped (PID $($listener.OwningProcess))"
}

function Show-Status {
  $listener = Get-Listener
  $health = Invoke-Health
  [pscustomobject]@{
    Running = [bool]$listener
    ProcessId = if ($listener) { $listener.OwningProcess } else { $null }
    Url = $BaseUrl
    Health = if ($health) { $health.status } else { 'unreachable' }
  } | Format-List
}

function Backup-Minimap {
  $directory = Join-Path $Root 'backups/scheduled'
  New-Item -ItemType Directory -Force -Path $directory | Out-Null
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $destination = Join-Path $directory "minimap-$stamp.sqlite"
  & $Node (Join-Path $Root 'tools/backup.mjs') $destination
  if ($LASTEXITCODE -ne 0) { throw 'Backup verification failed' }
  $cutoff = (Get-Date).AddDays(-30)
  Get-ChildItem -LiteralPath $directory -Filter 'minimap-*.sqlite' -File |
    Where-Object { $_.LastWriteTime -lt $cutoff } |
    Remove-Item -Force
  Write-Output "Backup verified: $destination (retaining 30 days)"
}

function Register-MinimapTask {
  param([string]$Name, [string]$TaskCommand, [object]$Trigger, [string]$Description)
  $arguments = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$PSCommandPath`" $TaskCommand"
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arguments -WorkingDirectory $Root
  $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 30)
  $principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
  Register-ScheduledTask -TaskName $Name -Action $action -Trigger $Trigger -Settings $settings -Principal $principal -Description $Description -Force | Out-Null
}

switch ($Command) {
  'start' { Start-Minimap }
  'stop' { Stop-Minimap }
  'status' { Show-Status }
  'backup' { Backup-Minimap }
  'restore-drill' { & $Node (Join-Path $Root 'tools/restore-drill.mjs') }
  'install-autostart' {
    Register-MinimapTask -Name $ServerTaskName -TaskCommand 'start' -Trigger (New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME) -Description 'Start Minimap at user logon'
    Write-Output "Installed scheduled task: $ServerTaskName"
  }
  'uninstall-autostart' {
    Unregister-ScheduledTask -TaskName $ServerTaskName -Confirm:$false -ErrorAction SilentlyContinue
    Write-Output "Removed scheduled task: $ServerTaskName"
  }
  'install-backup' {
    Register-MinimapTask -Name $BackupTaskName -TaskCommand 'backup' -Trigger (New-ScheduledTaskTrigger -Daily -At '03:00') -Description 'Create and verify a daily Minimap SQLite backup'
    Write-Output "Installed scheduled task: $BackupTaskName"
  }
  'uninstall-backup' {
    Unregister-ScheduledTask -TaskName $BackupTaskName -Confirm:$false -ErrorAction SilentlyContinue
    Write-Output "Removed scheduled task: $BackupTaskName"
  }
}
