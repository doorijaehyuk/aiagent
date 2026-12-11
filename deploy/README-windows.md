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

## 자동 배포 (main 에 올리면 저절로 반영)

개발 PC 가 꺼져 있어도 main 에 푸시만 되면 서버가 알아서 받아 가게 하는 방식입니다. 서버 PC 에서 Owner 계정으로 한 번만 등록합니다(관리자 권한 불필요).

- 등록: `powershell -NoProfile -ExecutionPolicy Bypass -File F:\aiagent\deploy\register-autodeploy-windows.ps1`
- 해제: 같은 명령에 `-Remove`
- 주기 바꾸기: `-IntervalMinutes 10` (기본 5분)

동작:

- 예약 작업 `aiagent-autodeploy` 가 5분마다 `deploy/autodeploy-windows.ps1` 을 실행합니다. main 에 새 커밋이 있을 때만 `deploy-windows.ps1` 을 부르고, 없으면 조용히 끝납니다.
- 배포에 실패한 커밋은 다시 시도하지 않습니다(같은 실패로 5분마다 서버를 내렸다 올리지 않게). 고친 커밋을 main 에 올리면 다음 주기에 다시 배포합니다. 같은 커밋을 다시 시도하려면 서버에서 `deploy-windows.ps1 -Force` 를 직접 실행합니다.
- 실행 기록: `F:\aiagent\data\deploy.log` · 최근 결과: `F:\aiagent\data\deploy-status.json`
- 대시보드 왼쪽 아래 "버전" 줄에 지금 돌고 있는 커밋이 보입니다. 배포가 실패하면 그 옆에 "배포 실패 · 단계" 가 빨갛게 뜹니다. 상태는 `/api/version` 으로도 볼 수 있습니다.
- 로그온해 있을 때만 돕니다(서버 예약 작업 `aiagent` 와 같은 제약). 실행할 때 창이 잠깐 깜빡일 수 있습니다.
- 수동 배포(`npm run deploy:server`)와 같이 써도 됩니다.

## AI 개발 작업 (파일 수정·명령 실행)

방 설정에서 "개발 모드"를 켠 방의 AI 들은 작업 폴더에서 파일을 고치고 명령을 실행합니다. 꺼진 방(기본)은 읽기만 하고 대화만 합니다.

- 작업 폴더: `F:\aiagent\data\workdirs\<방 id>`. 방 설정에 "개발 저장소"(`owner/name`)를 적으면 그 저장소를 이 폴더 아래에 받아(`git clone`) 그 안에서 작업합니다.
- 비공개 저장소를 받거나 푸시하게 하려면 서버 PC 에서 Owner 계정으로 `gh auth login` 후 `gh auth setup-git` 을 한 번 실행해 두세요.
- 개발 모드의 권한: Claude 는 작업 폴더 안 파일 수정 + 명령 실행, Codex 는 workspace-write 샌드박스(폴더 안 쓰기 + 네트워크), Antigravity 는 auto 모드입니다.
  명령 실행은 CLI 에 따라 작업 폴더 밖을 완전히 막지 못합니다. 대시보드에 접속할 수 있는 사람은 AI 를 통해 이 PC 에서 명령을 실행시킬 수 있다는 뜻이니, 터널 앞단 인증(Cloudflare Access)을 반드시 유지하세요.
- 한 턴 제한 시간은 20분입니다(`.env` 의 `AGENT_CLI_TIMEOUT_MS`, `TURN_TIMEOUT_MS`).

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
