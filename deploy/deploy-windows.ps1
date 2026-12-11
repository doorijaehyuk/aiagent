<#
.SYNOPSIS
  Windows 서버 PC에서 aiagent 대시보드를 업데이트한다.
  사전 확인 → git pull --ff-only → (바뀐 경우) web npm ci → 웹 빌드(서버를 내리기 전)
  → 예약 작업 중지 + 포트의 node 종료 → (바뀐 경우) server npm ci → 예약 작업 시작 → /api/agents 확인.
  한 단계라도 실패하면 그 자리에서 멈추고 실패 단계·현재 상태·복구 방법을 알린다.

  server 의 npm ci 는 서버를 내린 뒤에 한다(실행 중인 tsx/esbuild 가 node_modules 안의 파일을 잠그고 있어서).
  의존성 설치는 npm ci 만 쓴다. 실패해도 npm install 로 우회하지 않는다.
  관리자 권한이 필요 없다.

  결과는 data\deploy-status.json 에 남긴다(대시보드 왼쪽 아래 "버전" 표시와 자동 배포가 읽는다).

  건드리지 않는 것: 터널 예약 작업(aiagent-tunnel)과 cloudflared 프로세스·서비스,
  같은 PC의 다른 앱(포트 3010, 3300), 다른 예약 작업, .env.

  제약: 예약 작업 aiagent 는 "로그온 시(Interactive)" 방식이다. Owner 가 로그온해 있지 않으면
  Start-ScheduledTask 를 해도 서버가 뜨지 않는다(이때 상태 확인 단계에서 실패로 끝난다).

.EXAMPLE
  개발 PC에서:  npm run deploy:server
  서버에서:     powershell -NoProfile -ExecutionPolicy Bypass -File F:\aiagent\deploy\deploy-windows.ps1
  현재 코드로 다시 빌드·재시작(git 확인·pull 생략): ... deploy-windows.ps1 -NoPull
#>
param(
    # 기본 4317. .env 에 PORT=숫자 줄이 있으면 그 값이 기본이 된다.
    [int]$AppPort = 0,
    [string]$TaskName = 'aiagent',
    # 받을 변경이 없어도 끝까지 진행한다(다시 빌드·재시작)
    [switch]$Force,
    # package-lock.json / package.json 이 바뀌지 않았어도 server, web 모두 npm ci 를 한다
    [switch]$AlwaysInstall,
    # git 확인과 pull 을 건너뛰고 현재 코드로 빌드·재시작한다(-Force 포함)
    [switch]$NoPull,
    [int]$HealthTimeoutSeconds = 60
)

$ErrorActionPreference = 'Stop'
# SSH로 실행할 때 한글 출력이 깨지지 않게 UTF-8로 내보낸다
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false; $OutputEncoding = [Console]::OutputEncoding } catch { }
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
if ($NoPull) { $Force = $true }

if (-not $PSBoundParameters.ContainsKey('AppPort')) {
    $AppPort = 4317
    $envFile = Join-Path $root '.env'
    if (Test-Path $envFile) {
        # PORT 줄만 본다(다른 값은 읽지도 출력하지도 않는다)
        $m = Select-String -Path $envFile -Pattern '^\s*PORT\s*=\s*"?(\d+)"?\s*$' | Select-Object -First 1
        if ($m) { $AppPort = [int]$m.Matches[0].Groups[1].Value }
    }
}

$script:step = '시작'
$script:appStopped = $false
$script:pulled = $false
function Write-Step($m) { $script:step = $m; Write-Host "`n==> $m" -ForegroundColor Cyan }
function Invoke-Native([string]$what, [scriptblock]$cmd) {
    & $cmd
    if ($LASTEXITCODE -ne 0) { throw "$what 실패 (종료 코드 $LASTEXITCODE)" }
}
# 최근 배포 결과를 data\deploy-status.json 에 남긴다(대시보드 /api/version 과 자동 배포가 읽는다). 기록 실패는 배포를 막지 않는다.
function Write-DeployStatus([string]$state, [string]$commit, [string]$stepName, [string]$msg) {
    try {
        $dir = Join-Path $root 'data'
        if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir | Out-Null }
        $o = [ordered]@{ state = $state; commit = $commit; at = (Get-Date).ToUniversalTime().ToString('o') }
        if ($stepName) { $o.step = $stepName }
        if ($msg) { $o.message = $msg }
        [IO.File]::WriteAllText((Join-Path $dir 'deploy-status.json'), ($o | ConvertTo-Json -Compress), (New-Object System.Text.UTF8Encoding $false))
    } catch { }
}
function Test-Port($p) { [bool](Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue) }
function Get-PortNode($p) {
    @(Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue |
        ForEach-Object { Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue } |
        Where-Object ProcessName -eq 'node' | Sort-Object Id -Unique)
}
function Test-NeedInstall([string]$dir, [string]$before, [string]$after) {
    if ($AlwaysInstall) { return $true }
    if (-not (Test-Path (Join-Path $root "$dir\node_modules"))) { return $true }
    if ($before -and $after -and $before -ne $after) {
        return [bool](& $git diff --name-only $before $after -- "$dir/package-lock.json" "$dir/package.json")
    }
    return $false
}

$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { $node = 'C:\Program Files\nodejs\node.exe' }
$npm = Join-Path (Split-Path -Parent $node) 'npm.cmd'
$git = (Get-Command git -ErrorAction Stop).Source
$healthUrl = "http://127.0.0.1:$AppPort/api/agents"
$logFile = Join-Path $root 'data\server.log'
$started = Get-Date

try {
    Write-Step '사전 확인'
    if (-not (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue)) { throw "예약 작업 $TaskName 이 없습니다." }
    if (-not (Test-Path (Join-Path $root '.env'))) { throw '.env 가 없습니다.' }
    if ($NoPull) {
        Write-Host '-NoPull: git 확인과 pull 을 건너뛰고 현재 코드로 빌드·재시작합니다.' -ForegroundColor Yellow
    } else {
        $branch = (& $git rev-parse --abbrev-ref HEAD).Trim()
        if ($branch -ne 'main') { throw "브랜치가 main 이 아닙니다: $branch" }
        $dirty = @(& $git status --porcelain)
        if ($dirty.Count -gt 0) { throw "작업 폴더에 바뀐 파일이 있습니다. 서버에서는 코드를 고치지 않습니다:`n$($dirty -join "`n")" }
    }
    Write-Host "Node $(& $node --version), npm $(& $npm --version), 저장소 $root, 포트 $AppPort, 예약 작업 $TaskName"

    $before = (& $git rev-parse HEAD).Trim()
    $after = $before
    if (-not $NoPull) {
        Write-Step 'git pull --ff-only origin main'
        Invoke-Native 'git pull' { & $git pull --ff-only origin main }
        $after = (& $git rev-parse HEAD).Trim()
        if ($before -eq $after) {
            Write-Host "받을 변경이 없습니다($($after.Substring(0,7)))."
            if (-not $Force) {
                # 기록이 아직 없으면(처음 실행) 지금 커밋을 배포된 것으로 적어 둔다
                if (-not (Test-Path (Join-Path $root 'data\deploy-status.json'))) { Write-DeployStatus 'ok' $after }
                Write-Host '배포할 것이 없어 끝냅니다. 다시 빌드·재시작하려면 -Force.' -ForegroundColor Green; exit 0
            }
        } else {
            $script:pulled = $true
            Write-Host "$($before.Substring(0,7)) -> $($after.Substring(0,7))"
            & $git --no-pager log --oneline "$before..$after"
        }
    }
    $needWeb = Test-NeedInstall 'web' $before $after
    $needServer = Test-NeedInstall 'server' $before $after

    if ($needWeb) {
        Write-Step 'web: npm ci'
        Invoke-Native 'web npm ci' { & $npm ci --prefix web --no-audit --no-fund }
    } else {
        Write-Host "`nweb: npm ci 건너뜀 (package-lock.json / package.json 변경 없음)"
    }

    Write-Step '웹 빌드 (npm --prefix web run build, 서버는 아직 그대로)'
    Invoke-Native '웹 빌드' { & $npm --prefix web run build }

    Write-Step "서버 중지 (예약 작업 $TaskName 중지 → 포트 $AppPort 의 node 만 종료)"
    $script:appStopped = $true
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    $old = Get-PortNode $AppPort
    if ($old.Count -gt 0) {
        Write-Host "종료할 node PID: $(($old | ForEach-Object Id) -join ', ')"
        $old | Stop-Process -Force
    } else {
        Write-Host "포트 $AppPort 를 쓰는 node 가 없습니다(이미 꺼져 있음)."
    }
    $t = 0; while ((Test-Port $AppPort) -and $t -lt 10) { Start-Sleep 1; $t++ }
    if (Test-Port $AppPort) { throw "포트 $AppPort 가 아직 열려 있습니다(node 가 아닌 프로그램이 쓰고 있을 수 있음)." }

    if ($needServer) {
        Write-Step 'server: npm ci (서버를 내린 뒤에 해야 파일 잠금이 없다)'
        Invoke-Native 'server npm ci' { & $npm ci --prefix server --no-audit --no-fund }
    } else {
        Write-Host "`nserver: npm ci 건너뜀 (package-lock.json / package.json 변경 없음)"
    }

    Write-Step "서버 시작 (Start-ScheduledTask $TaskName)"
    Start-ScheduledTask -TaskName $TaskName
    $script:appStopped = $false

    Write-Step "상태 확인 ($healthUrl, 최대 $HealthTimeoutSeconds 초)"
    $ok = $false; $deadline = (Get-Date).AddSeconds($HealthTimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        try { if ((Invoke-WebRequest $healthUrl -UseBasicParsing -TimeoutSec 5).StatusCode -eq 200) { $ok = $true; break } } catch { }
        Start-Sleep 2
    }
    if (-not $ok) {
        throw "서버가 $HealthTimeoutSeconds 초 안에 200 으로 응답하지 않습니다. $logFile 를 확인하세요. (Owner 가 로그온해 있지 않으면 로그온 시 방식 예약 작업은 뜨지 않습니다.)"
    }
    $newPid = (Get-PortNode $AppPort | ForEach-Object Id) -join ', '

    $tunnel = @(Get-CimInstance Win32_Process -Filter "Name='cloudflared.exe'" | Where-Object { $_.CommandLine -like '*aiagent.yml*' }).Count
    $sec = [int]((Get-Date) - $started).TotalSeconds
    Write-DeployStatus 'ok' $after
    Write-Host "`n배포 완료: 커밋 $($after.Substring(0,7)), 서버 정상(node PID $newPid), aiagent 터널 프로세스 $tunnel 개, $sec 초" -ForegroundColor Green
    if ($tunnel -lt 1) { Write-Host '주의: aiagent.yml 을 쓰는 cloudflared 프로세스가 없습니다. 예약 작업 aiagent-tunnel 상태를 확인하세요(이 스크립트는 터널을 건드리지 않습니다).' -ForegroundColor Yellow }
    elseif ($tunnel -gt 1) { Write-Host "주의: aiagent.yml 을 쓰는 cloudflared 프로세스가 $tunnel 개입니다." -ForegroundColor Yellow }
    exit 0
}
catch {
    Write-Host "`n배포 실패 — 단계: $script:step" -ForegroundColor Red
    Write-Host $_.Exception.Message -ForegroundColor Red
    $state = (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue).State
    $head = (& $git rev-parse --short HEAD)
    Write-DeployStatus 'failed' ((& $git rev-parse HEAD) | Out-String).Trim() $script:step $_.Exception.Message
    Write-Host "현재: 커밋 $head, 예약 작업 $TaskName $state, 포트 $AppPort 열림=$(Test-Port $AppPort)"
    if ($script:appStopped) {
        Write-Host '서버를 내린 상태에서 멈췄습니다. 원인을 고친 뒤 이 스크립트를 -Force(또는 -NoPull)로 다시 실행하거나,' -ForegroundColor Yellow
        Write-Host "지금 코드로 그냥 띄우려면: Start-ScheduledTask $TaskName  (로그: $logFile)" -ForegroundColor Yellow
    } elseif ($script:step -like '상태 확인*') {
        Write-Host "예약 작업은 시작했지만 응답이 없습니다. $logFile 의 마지막 줄을 확인하세요: Get-Content $logFile -Tail 50" -ForegroundColor Yellow
    } else {
        Write-Host '실행 중인 서버는 건드리지 않았습니다.' -ForegroundColor Yellow
        if ($script:pulled) {
            Write-Host "주의: 소스는 이미 새 커밋($head)으로 받아졌지만, 실행 중인 서버는 옛 코드로 계속 돌고 있습니다(web/dist 도 이전 빌드 또는 일부만 바뀐 상태일 수 있음)." -ForegroundColor Yellow
            Write-Host '원인을 고친 뒤 이 스크립트를 -Force 로 다시 실행하세요.' -ForegroundColor Yellow
        } elseif ($script:step -like '웹 빌드*') {
            Write-Host '주의: 빌드가 중간에 실패했다면 web/dist 가 일부만 바뀌었을 수 있습니다.' -ForegroundColor Yellow
        }
    }
    exit 1
}
