# Windows 서버 PC 배포 (aiagent)

Ubuntu 배포는 [README.md](README.md) 를 보세요. 이 문서는 지금 쓰는 Windows 10 서버 PC 용입니다.

## 이 PC 구성

- 저장소: `F:\aiagent` (브랜치 `main`, 서버에서는 코드를 고치지 않음)
- 서버: `127.0.0.1:4317` — 예약 작업 `aiagent` (Owner 로그온 시 실행, 작업 폴더 `F:\aiagent\server`, `NODE_ENV=production`, `node --import tsx src/index.ts`)
- 웹: `web/dist` 를 서버가 정적으로 제공
- 터널: 예약 작업 `aiagent-tunnel` (cloudflared, `aiagent.yml`) — 배포 스크립트는 건드리지 않음
- 로그: `F:\aiagent\data\server.log`
- 상태 확인: `http://127.0.0.1:4317/api/agents` 가 200 이면 정상

## 배포

- 개발 PC에서(커밋·푸시 뒤): `npm run deploy:server`
- 서버에서 직접: `powershell -NoProfile -ExecutionPolicy Bypass -File F:\aiagent\deploy\deploy-windows.ps1`

순서: 사전 확인 → `git pull --ff-only` → (바뀐 경우) web `npm ci` → 웹 빌드 → 서버 중지(예약 작업 중지 + 4317 의 node 종료) → (바뀐 경우) server `npm ci` → 예약 작업 시작 → 상태 확인. 관리자 권한은 필요 없습니다. 의존성 설치는 `npm ci` 만 쓰고, 실패해도 `npm install` 로 우회하지 않습니다.

## 옵션

- `-Force` 받을 변경이 없어도 다시 빌드·재시작
- `-NoPull` git 확인·pull 없이 현재 코드로 빌드·재시작(`-Force` 포함)
- `-AlwaysInstall` server, web 모두 `npm ci`
- `-AppPort` 기본 4317(`.env` 에 `PORT=` 가 있으면 그 값), `-TaskName` 기본 `aiagent`, `-HealthTimeoutSeconds` 기본 60

## 실패했을 때

- 스크립트가 실패 단계, 현재 커밋, 예약 작업 상태, 포트 열림 여부와 복구 방법을 출력합니다.
- 서버 로그: `Get-Content F:\aiagent\data\server.log -Tail 50`
- 서버만 다시 띄우기: `Start-ScheduledTask aiagent` (Owner 가 로그온해 있어야 뜸)
- `Stop-ScheduledTask aiagent` 만으로는 node 가 죽지 않습니다. 4317 을 잡은 node 를 직접 종료해야 합니다.
