<#
.SYNOPSIS
  자동 배포: GitHub 의 main 에 새 커밋이 있으면 deploy-windows.ps1 을 실행한다.
  예약 작업 aiagent-autodeploy 가 몇 분마다 이 스크립트를 부른다(등록: register-autodeploy-windows.ps1).

  - 새 커밋이 없으면 아무것도 하지 않고 조용히 끝난다(로그도 남기지 않는다).
  - 배포가 실패한 커밋은 다시 시도하지 않는다. 같은 실패로 몇 분마다 서버를 내렸다 올리는 일을 막기 위해서다.
    고친 커밋을 main 에 올리면 다음 주기에 다시 배포한다.
    같은 커밋을 다시 시도하려면 서버에서 deploy-windows.ps1 -Force 를 직접 실행한다.
  - 실행 기록은 data\deploy.log, 최근 결과는 data\deploy-status.json (대시보드 왼쪽 아래 "버전" 줄에 표시).
  - 배포 자체는 deploy-windows.ps1 이 한다. 이 스크립트는 코드를 고치지 않는다.
#>
param(
    # data\deploy.log 에 남겨 둘 최대 줄 수
    [int]$LogKeepLines = 3000
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false; $OutputEncoding = [Console]::OutputEncoding } catch { }
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$dataDir = Join-Path $root 'data'
if (-not (Test-Path $dataDir)) { New-Item -ItemType Directory -Path $dataDir | Out-Null }
$logFile = Join-Path $dataDir 'deploy.log'
$statusFile = Join-Path $dataDir 'deploy-status.json'
$deployScript = Join-Path $PSScriptRoot 'deploy-windows.ps1'
$utf8 = New-Object System.Text.UTF8Encoding $false

function Write-Log([string[]]$lines) {
    $stamp = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
    $text = (@($lines) | ForEach-Object { "[$stamp] $_" }) -join "`r`n"
    [IO.File]::AppendAllText($logFile, $text + "`r`n", $utf8)
}
function Read-Status {
    try { if (Test-Path $statusFile) { return ([IO.File]::ReadAllText($statusFile, $utf8) | ConvertFrom-Json) } } catch { }
    return $null
}

# 앞선 실행이 아직 끝나지 않았으면 겹치지 않게 그냥 끝낸다
$mutex = New-Object System.Threading.Mutex($false, 'aiagent-autodeploy')
$got = $false
try { $got = $mutex.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $got = $true }
if (-not $got) { exit 0 }

try {
    $git = (Get-Command git -ErrorAction Stop).Source

    # Windows PowerShell 5.1 은 Stop 상태에서 네이티브 명령의 stderr 를 오류로 던지므로 잠깐 Continue 로 둔다
    $ErrorActionPreference = 'Continue'
    & $git fetch --quiet origin main 2>$null
    $fetchCode = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'
    if ($fetchCode -ne 0) {
        Write-Log "git fetch 실패 (종료 코드 $fetchCode). 다음 주기에 다시 시도합니다."
        exit 1
    }
    $remote = ((& $git rev-parse FETCH_HEAD) | Out-String).Trim()
    $head = ((& $git rev-parse HEAD) | Out-String).Trim()
    $status = Read-Status

    # 받을 커밋이 없다: 기록이 아직 없을 때만 한 번 실행해서 기록을 만든다
    if ($remote -eq $head -and $status) { exit 0 }
    # 이 커밋은 이미 배포에 실패했다: 새 커밋이 올라올 때까지 기다린다
    if ($status -and $status.state -eq 'failed' -and $status.commit -eq $remote) { exit 0 }

    if ($remote -eq $head) { Write-Log "배포 기록이 없어 한 번 실행해 기록을 만듭니다 (현재 $($head.Substring(0,7)))." }
    else { Write-Log "새 커밋 $($remote.Substring(0,7)) 발견 (현재 $($head.Substring(0,7))). 배포를 시작합니다." }
    $shell = (Get-Process -Id $PID).Path
    $prevPref = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $out = & $shell -NoProfile -ExecutionPolicy Bypass -File $deployScript 2>&1 | ForEach-Object { "$_" }
    $code = $LASTEXITCODE
    $ErrorActionPreference = $prevPref
    Write-Log (@($out) | ForEach-Object { "  $_" })

    if ($code -eq 0) {
        Write-Log "배포 성공 ($($remote.Substring(0,7)))."
    } else {
        Write-Log "배포 실패 (종료 코드 $code). 이 커밋($($remote.Substring(0,7)))은 다시 시도하지 않습니다. 고친 커밋을 main 에 올리거나 deploy-windows.ps1 -Force 를 직접 실행하세요."
        # pull 전에 실패하면 deploy-windows.ps1 은 옛 커밋으로 기록한다. 배포하려던 커밋으로 바로잡아 같은 실패를 되풀이하지 않게 한다.
        $s = Read-Status
        if (-not $s -or $s.state -ne 'failed' -or $s.commit -ne $remote) {
            $o = [ordered]@{ state = 'failed'; commit = $remote; at = (Get-Date).ToUniversalTime().ToString('o') }
            if ($s -and $s.state -eq 'failed' -and $s.step) { $o.step = $s.step } else { $o.step = '알 수 없음' }
            if ($s -and $s.state -eq 'failed' -and $s.message) { $o.message = $s.message } else { $o.message = "배포 스크립트가 종료 코드 $code 로 끝났습니다. data\deploy.log 를 확인하세요." }
            [IO.File]::WriteAllText($statusFile, ($o | ConvertTo-Json -Compress), $utf8)
        }
    }

    # 로그가 끝없이 커지지 않게 마지막 줄들만 남긴다
    try {
        $all = [IO.File]::ReadAllLines($logFile, $utf8)
        if ($all.Count -gt $LogKeepLines) { [IO.File]::WriteAllLines($logFile, $all[($all.Count - $LogKeepLines)..($all.Count - 1)], $utf8) }
    } catch { }
    exit $code
}
catch {
    try { Write-Log "자동 배포 스크립트 오류: $($_.Exception.Message)" } catch { }
    exit 1
}
finally {
    try { $mutex.ReleaseMutex() } catch { }
    $mutex.Dispose()
}
