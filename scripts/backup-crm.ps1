# MIX markt CRM: плановый бэкап локальной установки (Windows/офис).
# Делает custom-дамп БД (pg_dump -Fc) и архив загрузок накладных (tar.gz),
# складывает их в -BackupDir, удаляет свои же файлы старше -RetentionDays.
#
# Запуск:    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\backup-crm.ps1
# Проверка:  ... scripts\backup-crm.ps1 -DryRun   (ничего не пишет, только печатает план)
# Параметры: -BackupDir (по умолчанию %LOCALAPPDATA%\mixmarkt-crm\backups),
#            -RetentionDays (по умолчанию 14), -DryRun.
# Пароль БД берётся из server\.env и никогда не печатается в консоль/лог.
[CmdletBinding()]
param(
  [string]$BackupDir = (Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'mixmarkt-crm\backups'),
  [ValidateRange(1, 3650)]
  [int]$RetentionDays = 14,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

$repoRoot   = Split-Path -Parent $PSScriptRoot
$envFile    = Join-Path $repoRoot 'server\.env'
$uploadsDir = Join-Path $repoRoot 'server\uploads\waybills'
$logPath    = Join-Path $BackupDir 'backup.log'
$stamp      = Get-Date -Format 'yyyyMMdd-HHmmss'

function Write-LogLine {
  param(
    [Parameter(Mandatory = $true, Position = 0)][string]$Message,
    [Parameter(Position = 1)][ValidateSet('INFO', 'WARN', 'ERROR')][string]$Level = 'INFO'
  )
  $line = '{0} [{1}] {2}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Level, $Message
  if (-not $DryRun) {
    Add-Content -LiteralPath $logPath -Value $line -Encoding UTF8
  }
  Write-Host $line
}

function Format-Mb {
  param([long]$Bytes)
  '{0:N1} MB' -f ($Bytes / 1MB)
}

# Разбор KEY=VALUE из .env (как dotenv: кавычки снимаются, комментарии пропускаются).
function Read-DotEnv {
  param([Parameter(Mandatory = $true)][string]$Path)
  $map = @{}
  foreach ($raw in Get-Content -LiteralPath $Path -Encoding UTF8) {
    $line = $raw.Trim()
    if ($line.Length -eq 0 -or $line.StartsWith('#')) { continue }
    if ($line -notmatch '^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$') { continue }
    $key   = $Matches[1]
    $value = $Matches[2].Trim()
    if ($value.Length -ge 2) {
      $quote = $value.Substring(0, 1)
      if (($quote -eq '"' -or $quote -eq "'") -and $value.EndsWith($quote)) {
        $value = $value.Substring(1, $value.Length - 2)
      }
    }
    $map[$key] = $value
  }
  return $map
}

# .env важнее, переменные процесса — запасной вариант.
function Get-Setting {
  param([hashtable]$Map, [string]$Key)
  if ($Map.ContainsKey($Key) -and -not [string]::IsNullOrWhiteSpace($Map[$Key])) {
    return [string]$Map[$Key]
  }
  $fromEnv = [Environment]::GetEnvironmentVariable($Key)
  if (-not [string]::IsNullOrWhiteSpace($fromEnv)) { return $fromEnv }
  return ''
}

# Сначала portable PostgreSQL из репозитория, затем PATH.
function Resolve-PgExe {
  param([Parameter(Mandatory = $true)][string]$FileName)
  $local = Join-Path $repoRoot ('.devtools\pg18\pgsql\bin\' + $FileName)
  if (Test-Path -LiteralPath $local) { return $local }
  $cmd = Get-Command $FileName -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return $null
}

function Invoke-Native {
  param(
    [Parameter(Mandatory = $true)][string]$FilePath,
    [Parameter(Mandatory = $true)][string[]]$Arguments
  )
  $saved = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $lines = New-Object System.Collections.Generic.List[string]
  try {
    & $FilePath @Arguments 2>&1 | ForEach-Object { $lines.Add((($_ | Out-String).TrimEnd())) }
  } finally {
    $code = $LASTEXITCODE
    $ErrorActionPreference = $saved
  }
  [pscustomobject]@{
    ExitCode = $code
    Output   = (($lines -join [Environment]::NewLine).Trim())
  }
}

function Format-Args {
  param([string[]]$Items)
  ($Items | ForEach-Object { if ($_ -match '\s') { '"' + $_ + '"' } else { $_ } }) -join ' '
}

# Только свои файлы: <db>-ГГГГММДД-ЧЧммсс.dump и uploads-ГГГГММДД-ЧЧммсс.tar.gz.
function Get-OldBackupFiles {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)][string]$DbName,
    [Parameter(Mandatory = $true)][int]$Days
  )
  $result = New-Object System.Collections.Generic.List[object]
  if (-not (Test-Path -LiteralPath $Path)) { return $result.ToArray() }
  $patternDump = '^{0}-\d{{8}}-\d{{6}}\.dump$' -f [regex]::Escape($DbName)
  $patternTar  = '^uploads-\d{8}-\d{6}\.tar\.gz$'
  $cutoff = (Get-Date).AddDays(-$Days)
  foreach ($item in @(Get-ChildItem -LiteralPath $Path -File -ErrorAction SilentlyContinue)) {
    if ($item.Name -notmatch $patternDump -and $item.Name -notmatch $patternTar) { continue }
    if ($item.LastWriteTime -ge $cutoff) { continue }
    $result.Add($item)
  }
  return $result.ToArray()
}

try {
  if (-not (Test-Path -LiteralPath $envFile)) {
    throw "Не найден файл окружения: $envFile"
  }

  $settings = Read-DotEnv -Path $envFile
  $dbHost = Get-Setting $settings 'PGHOST'
  $dbPort = Get-Setting $settings 'PGPORT'
  $dbUser = Get-Setting $settings 'PGUSER'
  $dbPass = Get-Setting $settings 'PGPASSWORD'
  $dbName = Get-Setting $settings 'PGDATABASE'

  $missing = New-Object System.Collections.Generic.List[string]
  if (-not $dbHost) { $missing.Add('PGHOST') }
  if (-not $dbPort) { $missing.Add('PGPORT') }
  if (-not $dbUser) { $missing.Add('PGUSER') }
  if (-not $dbPass) { $missing.Add('PGPASSWORD') }
  if (-not $dbName) { $missing.Add('PGDATABASE') }
  if ($missing.Count -gt 0) {
    throw ('В {0} не заданы: {1}' -f $envFile, ($missing -join ', '))
  }

  $pgDump = Resolve-PgExe 'pg_dump.exe'
  if (-not $pgDump) {
    throw 'Не найден pg_dump.exe: нет .devtools\pg18\pgsql\bin\pg_dump.exe и нет в PATH'
  }
  $pgRestore = Resolve-PgExe 'pg_restore.exe'

  $tarExe = Join-Path $env:SystemRoot 'System32\tar.exe'
  if (-not (Test-Path -LiteralPath $tarExe)) {
    $tarCmd = Get-Command 'tar.exe' -ErrorAction SilentlyContinue
    if ($tarCmd) { $tarExe = $tarCmd.Source } else { $tarExe = $null }
  }

  $dbSafe   = ($dbName -replace '[^A-Za-z0-9_]', '_')
  $dumpName = '{0}-{1}.dump' -f $dbSafe, $stamp
  $dumpPath = Join-Path $BackupDir $dumpName
  $tarName  = 'uploads-{0}.tar.gz' -f $stamp
  $tarPath  = Join-Path $BackupDir $tarName

  $dumpArgs = @('--format=custom', '--no-password', '--file', $dumpPath,
                '--host', $dbHost, '--port', $dbPort,
                '--username', $dbUser, '--dbname', $dbName)
  $uploadsExists = Test-Path -LiteralPath $uploadsDir
  $tarArgs = @('-czf', $tarPath, '-C', (Split-Path -Parent $uploadsDir), (Split-Path -Leaf $uploadsDir))

  # --- -DryRun: только план, без записи --------------------------------
  if ($DryRun) {
    Write-Host ('DryRun: каталог бэкапов  {0}' -f $BackupDir)
    Write-Host ('DryRun: лог              {0}' -f $logPath)
    Write-Host ('DryRun: окружение        {0}' -f $envFile)
    Write-Host ('DryRun: БД               {0}@{1}:{2}/{3} (пароль из .env, скрыт)' -f $dbUser, $dbHost, $dbPort, $dbName)
    Write-Host ('DryRun: pg_dump          {0}' -f $pgDump)
    Write-Host ('DryRun: команда          {0} {1}' -f ('"' + $pgDump + '"'), (Format-Args $dumpArgs))
    Write-Host ('DryRun: файл дампа       {0}' -f $dumpPath)
    if ($uploadsExists) {
      if (-not $tarExe) { throw 'Не найден tar.exe: архив загрузок невозможен' }
      Write-Host ('DryRun: команда          {0} {1}' -f ('"' + $tarExe + '"'), (Format-Args $tarArgs))
      Write-Host ('DryRun: файл архива      {0}' -f $tarPath)
    } else {
      Write-Host ('DryRun: {0} отсутствует — архив загрузок был бы пропущен' -f $uploadsDir)
    }
    $planned = @(Get-OldBackupFiles -Path $BackupDir -DbName $dbSafe -Days $RetentionDays)
    if ($planned.Count -eq 0) {
      Write-Host ('DryRun: ротация           нечего удалять (старше {0} дн.)' -f $RetentionDays)
    } else {
      foreach ($f in $planned) {
        Write-Host ('DryRun: удалил бы         {0} (изменён {1:yyyy-MM-dd HH:mm})' -f $f.Name, $f.LastWriteTime)
      }
    }
    Write-Host 'DryRun: ничего не записано, код выхода 0'
    exit 0
  }

  # --- реальный запуск -------------------------------------------------
  New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null
  Write-LogLine ('Старт бэкапа: {0}@{1}:{2}/{3}, каталог {4}' -f $dbUser, $dbHost, $dbPort, $dbName, $BackupDir)

  # Пароль передаём только через окружение дочернего процесса.
  $prevPassword = [Environment]::GetEnvironmentVariable('PGPASSWORD', 'Process')
  $env:PGPASSWORD = $dbPass
  try {
    $dumpResult = Invoke-Native -FilePath $pgDump -Arguments $dumpArgs
  } finally {
    if ($null -eq $prevPassword) {
      Remove-Item -Path 'Env:PGPASSWORD' -ErrorAction SilentlyContinue
    } else {
      $env:PGPASSWORD = $prevPassword
    }
  }

  if ($dumpResult.ExitCode -ne 0) {
    Remove-Item -LiteralPath $dumpPath -Force -ErrorAction SilentlyContinue
    $detail = ''
    if ($dumpResult.Output) { $detail = ': ' + $dumpResult.Output }
    throw ('pg_dump завершился с кодом {0}{1}' -f $dumpResult.ExitCode, $detail)
  }
  if (-not (Test-Path -LiteralPath $dumpPath)) { throw "pg_dump не создал файл: $dumpName" }
  $dumpSize = (Get-Item -LiteralPath $dumpPath).Length
  if ($dumpSize -le 0) { throw "Файл дампа пуст: $dumpName" }

  if ($pgRestore) {
    $tocResult = Invoke-Native -FilePath $pgRestore -Arguments @('--list', $dumpPath)
    if ($tocResult.ExitCode -ne 0) {
      $tocDetail = ''
      if ($tocResult.Output) { $tocDetail = ': ' + $tocResult.Output }
      throw ('pg_restore --list не смог прочитать дамп{0}' -f $tocDetail)
    }
    $tocLines = @($tocResult.Output -split "`r?`n" | Where-Object { $_.Length -gt 0 -and -not $_.StartsWith(';') })
    Write-LogLine ('Дамп проверен: {0} ({1}), записей в оглавлении: {2}' -f $dumpName, (Format-Mb $dumpSize), $tocLines.Count)
  } else {
    Write-LogLine ('Дамп создан: {0} ({1}); pg_restore не найден — проверка оглавления пропущена' -f $dumpName, (Format-Mb $dumpSize)) 'WARN'
  }

  $tarInfo = 'архив загрузок пропущен'
  if (-not $uploadsExists) {
    Write-LogLine ('Каталог {0} отсутствует — архив загрузок пропущен' -f $uploadsDir) 'WARN'
  } else {
    if (-not $tarExe) { throw 'Не найден tar.exe (нужен для архива загрузок)' }
    $tarResult = Invoke-Native -FilePath $tarExe -Arguments $tarArgs
    if ($tarResult.ExitCode -ne 0) {
      Remove-Item -LiteralPath $tarPath -Force -ErrorAction SilentlyContinue
      $tarDetail = ''
      if ($tarResult.Output) { $tarDetail = ': ' + $tarResult.Output }
      throw ('tar завершился с кодом {0}{1}' -f $tarResult.ExitCode, $tarDetail)
    }
    if (-not (Test-Path -LiteralPath $tarPath)) { throw "tar не создал файл: $tarName" }
    $tarSize = (Get-Item -LiteralPath $tarPath).Length
    if ($tarSize -le 0) { throw "Архив загрузок пуст: $tarName" }
    $tarInfo = '{0} ({1})' -f $tarName, (Format-Mb $tarSize)
    Write-LogLine ('Архив загрузок создан: {0}' -f $tarInfo)
  }

  $deleted = 0
  foreach ($oldFile in @(Get-OldBackupFiles -Path $BackupDir -DbName $dbSafe -Days $RetentionDays)) {
    if ($oldFile.FullName -eq $dumpPath -or $oldFile.FullName -eq $tarPath) { continue }
    Remove-Item -LiteralPath $oldFile.FullName -Force
    $deleted++
    Write-LogLine ('Ротация: удалён {0} (изменён {1:yyyy-MM-dd HH:mm})' -f $oldFile.Name, $oldFile.LastWriteTime)
  }

  Write-LogLine ('Готово: {0} ({1}), {2}, удалено старых файлов: {3}' -f $dumpName, (Format-Mb $dumpSize), $tarInfo, $deleted)
  exit 0
} catch {
  $message = $_.Exception.Message
  $dirReady = $DryRun
  if (-not $dirReady) {
    try {
      New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null
      $dirReady = $true
    } catch {
      $dirReady = $false
    }
  }
  if ($dirReady) {
    try {
      Write-LogLine ('ОШИБКА: {0}' -f $message) 'ERROR'
    } catch {
      Write-Host ('{0} [ERROR] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $message)
    }
  } else {
    Write-Host ('{0} [ERROR] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $message)
  }
  exit 1
}
