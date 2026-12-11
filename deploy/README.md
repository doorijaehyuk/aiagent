# Oracle Cloud(Ubuntu 24.04 ARM64)에 aiagent 올리기

화면 없는 Ubuntu 서버(Oracle Cloud Always Free, Ampere A1)에서 대시보드를 systemd 서비스로 띄우고,
내 PC에서 SSH 터널로 접속하는 방법입니다. 서버는 **127.0.0.1:4317 에만** 열리고 인터넷에 직접 노출되지 않습니다.

> 유료 API는 쓰지 않습니다. 각 CLI는 **구독 계정 로그인**(ChatGPT / Claude 구독 / Google 계정)만 씁니다.
> `.env` 의 `ENABLE_PAID_API_AGENTS` 는 `0` 그대로 두세요.

---

## 1. 설치 스크립트 실행

SSH 로 서버에 접속한 뒤 (`ubuntu` 사용자):

```bash
sudo apt-get update && sudo apt-get install -y git
git clone https://github.com/doorijaehyuk/aiagent.git ~/aiagent
bash ~/aiagent/deploy/install-ubuntu.sh
```

스크립트가 하는 일 (다시 실행해도 안전):

1. git / curl / gnupg 설치
2. **Node.js 24** 설치 — NodeSource apt 저장소 (arm64 지원, `apt upgrade` 로 보안 업데이트, 경로가 `/usr/bin/node` 로 고정)
3. npm 전역 설치 위치를 `~/.npm-global` 로 지정 (sudo 없이 `npm i -g`)
4. 저장소 clone 또는 `git pull --ff-only`
5. `server/`, `web/` 의존성 설치 + 웹 빌드(`web/dist`)
6. `.env` 가 없으면 `.env.example` 을 복사 (유료 API 꺼짐)
7. `/etc/systemd/system/aiagent.service` 설치 → enable → restart

**CLI 설치와 로그인은 하지 않습니다.** 끝에 할 일을 출력하니 아래 2~3단계를 직접 하세요.

## 2. CLI 설치

```bash
source ~/.profile                                  # ~/.local/bin, ~/.npm-global/bin 을 PATH 에 추가
npm i -g @openai/codex                             # Codex
curl -fsSL https://claude.ai/install.sh | bash     # Claude Code (공식 설치 스크립트 → ~/.local/bin/claude)
npm i -g @google/gemini-cli                        # Gemini (선택)
```

대시보드의 "설치" 버튼은 Codex/Gemini(npm) 만 지원합니다. Claude 는 위 명령으로 직접 설치하세요.

## 3. 로그인 (SSH 터미널에서)

서버에는 브라우저가 없어서 **대시보드의 로그인 버튼은 동작하지 않고**, 대신 아래 명령을 안내합니다.
각 명령이 주소를 출력하면 **내 PC 브라우저**에서 열어 로그인하세요.

| CLI | 명령 | 진행 |
| --- | --- | --- |
| Codex | `codex login --device-auth` | 출력된 주소를 PC 에서 열고 ChatGPT 계정으로 로그인 → 화면에 나온 코드 입력 |
| Claude | `claude auth login --claudeai` | 출력된 주소를 PC 에서 열어 claude.ai **구독** 계정으로 로그인 → 코드가 표시되면 SSH 터미널에 붙여 넣기 |
| Gemini | `gemini` | "Login with Google" 선택 → 출력된 주소를 PC 에서 열고 받은 인증 코드를 붙여 넣기 → `/quit` |

- Claude 에서 `--console`(Anthropic Console) 로그인은 **API 사용량 요금**이 부과되니 쓰지 마세요.
- Codex 기기 코드 로그인이 거부되면(계정/워크스페이스 설정에 따라 막혀 있을 수 있음) 대안으로,
  PC 에서 `ssh -L 1455:127.0.0.1:1455 ubuntu@<서버>` 로 접속한 상태에서 `codex login` 을 실행해
  출력된 주소를 PC 브라우저에서 여는 방법도 있습니다 (로그인 콜백이 터널을 통해 서버로 갑니다).
- 상태 확인: `codex login status`, `claude auth status`

로그인 후 서비스를 재시작하거나 대시보드에서 상태를 새로고침하세요.

## 4. 서비스 확인

```bash
sudo systemctl restart aiagent
systemctl status aiagent
journalctl -u aiagent -f            # 실시간 로그 (Ctrl+C 로 종료)
journalctl -u aiagent -n 200 --no-pager
curl -s http://127.0.0.1:4317/api/agents | head -c 400
```

로그 첫 부분의 `[agents] codex:ok, claude:x(...)` 줄로 각 CLI 의 상태를 볼 수 있습니다.

## 5. 내 PC 에서 접속 (SSH 터널)

```bash
ssh -L 4317:127.0.0.1:4317 ubuntu@<서버 공인 IP>
```

접속해 둔 채로 PC 브라우저에서 **http://localhost:4317** 을 엽니다.
(Windows 는 PowerShell 의 `ssh` 로 같은 명령을 쓰면 됩니다. 키 파일이 있으면 `-i <키 경로>` 추가.)

**방화벽:** Oracle Cloud 의 보안 목록(Security List)/NSG 와 인스턴스 방화벽은 **22번(SSH)만** 열려 있으면 됩니다.
4317 은 열지 마세요 — 서버가 127.0.0.1 에만 바인드하므로 열어도 접속되지 않고, 열 필요도 없습니다.

## 6. 나중에 Cloudflare Tunnel 을 붙일 때 (ALLOWED_HOSTS)

서버는 Host / Origin 헤더가 `localhost` 가 아니면 403 으로 거부합니다 (DNS 리바인딩·교차 사이트 요청 방지).
Cloudflare Tunnel(`cloudflared`)은 서버에 `127.0.0.1:4317` 로 붙지만, 요청의 Host 헤더는 공개 이름(예: `dash.example.com`)입니다.
이 이름을 허용하려면 `~/aiagent/.env` 에:

```
ALLOWED_HOSTS=dash.example.com
```

를 넣고 `sudo systemctl restart aiagent`.

- 쉼표로 여러 개, **정확히 일치**하는 이름만 (와일드카드 불가, 포트 무시). 비워 두면 예전과 똑같이 localhost 만 허용.
- 서버 바인드 주소는 바뀌지 않습니다 (여전히 127.0.0.1).
- ⚠ 허용한 이름으로 들어오는 사람은 **누구나** 에이전트를 실행하고 설정을 바꿀 수 있습니다.
  반드시 **Cloudflare Access**(이메일 인증 등)로 앞단을 막은 뒤에 켜세요.

## 7. 업데이트

```bash
bash ~/aiagent/deploy/install-ubuntu.sh
```

를 다시 실행하면 `git pull` → 의존성 설치 → 웹 빌드 → 서비스 재시작까지 합니다. 수동으로 하려면:

```bash
cd ~/aiagent
git pull --ff-only
npm ci --prefix server && npm ci --prefix web
npm --prefix web run build
sudo systemctl restart aiagent
```

유닛 파일(`deploy/aiagent.service`)이 바뀐 경우엔 스크립트를 다시 실행하세요 (유닛을 다시 설치하고 `daemon-reload` 함).

## 8. 데이터 위치

| 위치 | 내용 |
| --- | --- |
| `~/aiagent/data/app.db` | 방·메시지·에이전트 설정 (SQLite) |
| `~/aiagent/data/workdirs/` | 방마다 CLI 가 쓰는 작업 폴더 |
| `~/aiagent/.env` | 서버 설정 (권한 600, git 에 올리지 않음) |
| `~/.codex`, `~/.claude`, `~/.gemini` | 각 CLI 의 로그인 정보 (CLI 가 관리) |

백업은 서비스를 멈춘 뒤 `data/` 를 복사하세요: `sudo systemctl stop aiagent && tar czf aiagent-data.tgz -C ~/aiagent data && sudo systemctl start aiagent`.

## 문제 해결

- **`x(Codex CLI 설치 필요 …)` 인데 설치했다** — systemd 는 로그인 셸의 PATH 를 쓰지 않습니다. 유닛의 PATH 에
  `~/.local/bin`, `~/.npm-global/bin` 이 들어 있고, 서버는 nvm(`~/.nvm/versions/node/*/bin`), `/usr/local/bin` 등도 찾습니다.
  다른 곳에 설치했다면 `.env` 에 `CODEX_CLI_PATH=/절대/경로` (CLAUDE_CLI_PATH, GEMINI_CLI_PATH 도 같음).
- **`npm i -g` 가 EACCES** — `npm config get prefix` 가 `/usr` 이면 `npm config set prefix ~/.npm-global` (스크립트가 해 둠).
- **포트 변경** — `.env` 에 `PORT=4400` 후 재시작, 터널도 `-L 4317:127.0.0.1:4400` 으로.
- **.env 주의** — systemd 가 같은 파일을 읽으므로 `KEY=value # 주석` 처럼 줄 중간 주석을 쓰지 마세요.
