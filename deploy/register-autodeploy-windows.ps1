<#
.SYNOPSIS
  자동 배포 예약 작업(aiagent-autodeploy)을 등록하거나 지운다. 서버 PC 에서 한 번만 실행하면 된다.
  등록하면 몇 분마다 autodeploy-windows.ps1 이 실행되어, main 에 새 커밋이 있을 때만 배포한다.

  서버 예약 작업(aiagent)과 같은 계정(Owner)으로 실행해야 한다. 관리자 권한은 필요 없다.
  로그온해 있을 때만 도는 방식이다(서버 예약 작업 aiagent 와 같은 제약).

.EXAMPLE
  등록:  powershell -NoProfile -ExecutionPolicy Bypass -File F:\aiagent\deploy\register-autodeploy-windows.ps1
  5분 대신 10분마다:  ... register-autodeploy-windows.ps1 -IntervalMinutes 10
  해제:  ... register-autodeploy-windows.ps1 -Remove
#>
param(
    [int]$IntervalMinutes = 5,
    [string]$TaskName = 'aiagent-autodeploy',
    [switch]$Remove
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false; $OutputEncoding = [Console]::OutputEncoding } catch { }

if ($Remove) {
    if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
        Write-Host "예약 작업 $TaskName 을 지웠습니다. 자동 배포가 꺼졌습니다." -ForegroundColor Green
    } else {
        Write-Host "예약 작업 $TaskName 이 없습니다."
    }
    exit 0
}

if ($IntervalMinutes -lt 1) { throw 'IntervalMinutes 는 1 이상이어야 합니다.' }
$script = Join-Path $PSScriptRoot 'autodeploy-windows.ps1'
if (-not (Test-Path $script)) { throw "스크립트가 없습니다: $script" }
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name

$action = New-ScheduledTaskAction -Execute 'powershell.exe' `
    -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$script`"" `
    -WorkingDirectory (Split-Path -Parent $PSScriptRoot)
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes $IntervalMinutes)
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 30)

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings `
    -Description 'aiagent: main 에 새 커밋이 있으면 deploy-windows.ps1 로 배포' -Force | Out-Null

$t = Get-ScheduledTask -TaskName $TaskName
Write-Host "예약 작업 $TaskName 등록 완료: $user 계정으로 $IntervalMinutes 분마다 실행 (상태 $($t.State))" -ForegroundColor Green
Write-Host "실행 기록: $(Join-Path (Split-Path -Parent $PSScriptRoot) 'data\deploy.log')"
Write-Host "지금 한 번 실행해 보려면: Start-ScheduledTask $TaskName"
Write-Host "끄려면: 이 스크립트를 -Remove 로 실행"
