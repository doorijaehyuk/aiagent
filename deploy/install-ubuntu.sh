#!/usr/bin/env bash
# aiagent 설치/업데이트 스크립트 — Ubuntu 24.04 (ARM64 Ampere A1 포함), 헤드리스 서버용.
#
# 하는 일 (여러 번 실행해도 안전):
#   1. apt 로 git / curl / ca-certificates / gnupg 설치
#   2. Node.js 24 설치 (NodeSource apt 저장소) — 이미 24 이상이면 건너뜀
#   3. npm 전역 설치 위치를 ~/.npm-global 로 지정 (sudo 없이 `npm i -g` 가능하게)
#   4. 저장소 clone (있으면 git pull --ff-only)
#   5. server/web 의존성 설치 + 웹 빌드
#   6. systemd 유닛 설치·활성화·재시작
#
# 하지 않는 일: Codex/Claude/Gemini CLI 설치나 로그인 (마지막에 직접 할 명령을 출력한다), API 키 설정.
#
# 사용법 (sudo 권한이 있는 일반 사용자, 예: ubuntu):
#   bash install-ubuntu.sh
# 환경변수로 바꿀 수 있는 값:
#   REPO_URL (기본 https://github.com/doorijaehyuk/aiagent.git)
#   APP_DIR  (기본 $HOME/aiagent)
set -euo pipefail

REPO_URL="${REPO_URL:-https://github.com/doorijaehyuk/aiagent.git}"
APP_DIR="${APP_DIR:-$HOME/aiagent}"
NODE_MAJOR=24
SERVICE_NAME=aiagent
UNIT_DST="/etc/systemd/system/${SERVICE_NAME}.service"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || true)"

log() { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m[경고] %s\033[0m\n' "$*" >&2; }
die() { printf '\033[1;31m[오류] %s\033[0m\n' "$*" >&2; exit 1; }

[ "$(id -u)" -ne 0 ] || die "root 가 아닌 일반 사용자(예: ubuntu)로 실행하세요. 필요한 곳에서만 sudo 를 씁니다."
command -v sudo >/dev/null || die "sudo 가 필요합니다."
RUN_USER="$(id -un)"
RUN_GROUP="$(id -gn)"

if [ -r /etc/os-release ]; then
  # shellcheck disable=SC1091
  . /etc/os-release
  [ "${ID:-}" = "ubuntu" ] || warn "Ubuntu 가 아닙니다 (${ID:-?}). 계속 진행하지만 검증되지 않은 환경입니다."
  [ "${VERSION_ID:-}" = "24.04" ] || warn "Ubuntu 24.04 가 아닙니다 (${VERSION_ID:-?})."
fi
ARCH="$(uname -m)"
[ "$ARCH" = "aarch64" ] || [ "$ARCH" = "x86_64" ] || warn "예상하지 못한 아키텍처: $ARCH"

# ---------------------------------------------------------------- 1. 기본 패키지
log "기본 패키지 설치 (git, curl, ca-certificates, gnupg)"
sudo apt-get update -y
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y git curl ca-certificates gnupg

# ---------------------------------------------------------------- 2. Node.js 24
# NodeSource apt 저장소를 쓰는 이유: arm64 패키지를 제공하고, apt upgrade 로 보안 업데이트를 받으며,
# node 가 항상 /usr/bin/node 에 있어 systemd 유닛의 ExecStart 경로가 고정된다 (tarball 은 수동 업데이트 필요).
node_major() { node -v 2>/dev/null | sed -E 's/^v([0-9]+).*/\1/' || true; }
CUR_MAJOR="$(node_major)"
if [ -n "$CUR_MAJOR" ] && [ "$CUR_MAJOR" -ge "$NODE_MAJOR" ]; then
  log "Node.js $(node -v) 이미 설치됨 — 건너뜀"
else
  log "Node.js ${NODE_MAJOR}.x 설치 (NodeSource)"
  sudo install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key \
    | sudo gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main" \
    | sudo tee /etc/apt/sources.list.d/nodesource.list >/dev/null
  sudo apt-get update -y
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y nodejs
fi
NODE_BIN="$(command -v node)"
[ "$NODE_BIN" = "/usr/bin/node" ] || warn "node 위치가 /usr/bin/node 가 아닙니다 ($NODE_BIN). 유닛의 ExecStart 를 이 경로로 바꿉니다."
log "node $(node -v), npm $(npm -v)"

# ---------------------------------------------------------------- 3. npm 사용자 전역 prefix
NPM_PREFIX="$HOME/.npm-global"
CUR_PREFIX="$(npm config get prefix 2>/dev/null || true)"
if [ "$CUR_PREFIX" != "$NPM_PREFIX" ]; then
  case "$CUR_PREFIX" in
    /usr|/usr/local|"")
      log "npm 전역 설치 위치를 $NPM_PREFIX 로 지정 (sudo 없이 npm i -g 가능)"
      mkdir -p "$NPM_PREFIX"
      npm config set prefix "$NPM_PREFIX"
      ;;
    *) log "npm 전역 prefix 가 이미 사용자 지정값입니다 ($CUR_PREFIX) — 그대로 둠" ;;
  esac
fi
mkdir -p "$NPM_PREFIX/bin" "$HOME/.local/bin"
PROFILE_LINE='export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:$PATH"'
if ! grep -qsF "$PROFILE_LINE" "$HOME/.profile"; then
  printf '\n# aiagent: 사용자 CLI 설치 위치\n%s\n' "$PROFILE_LINE" >> "$HOME/.profile"
fi

# ---------------------------------------------------------------- 4. 저장소
if [ -d "$APP_DIR/.git" ]; then
  log "저장소 업데이트: $APP_DIR"
  git -C "$APP_DIR" pull --ff-only
elif [ -e "$APP_DIR" ]; then
  die "$APP_DIR 가 이미 있지만 git 저장소가 아닙니다. 옮기거나 APP_DIR 을 바꿔 다시 실행하세요."
else
  log "저장소 clone: $REPO_URL → $APP_DIR"
  git clone "$REPO_URL" "$APP_DIR"
fi

# ---------------------------------------------------------------- 5. 의존성 + 웹 빌드
install_deps() {
  local dir="$1"
  if [ -f "$dir/package-lock.json" ]; then
    npm ci --prefix "$dir" --no-audit --no-fund
  else
    npm install --prefix "$dir" --no-audit --no-fund
  fi
}
log "server 의존성 설치"
install_deps "$APP_DIR/server"
log "web 의존성 설치"
install_deps "$APP_DIR/web"
log "웹 빌드 (web/dist)"
npm --prefix "$APP_DIR/web" run build

mkdir -p "$APP_DIR/data"
if [ ! -f "$APP_DIR/.env" ] && [ -f "$APP_DIR/.env.example" ]; then
  log ".env 생성 (.env.example 복사, 유료 API 꺼짐 상태)"
  cp "$APP_DIR/.env.example" "$APP_DIR/.env"
fi
[ -f "$APP_DIR/.env" ] && chmod 600 "$APP_DIR/.env"

# ---------------------------------------------------------------- 6. systemd 유닛
UNIT_SRC="$APP_DIR/deploy/aiagent.service"
[ -f "$UNIT_SRC" ] || UNIT_SRC="${SCRIPT_DIR:-.}/aiagent.service"
[ -f "$UNIT_SRC" ] || die "aiagent.service 를 찾을 수 없습니다 (저장소의 deploy/ 또는 이 스크립트 옆)."

log "systemd 유닛 설치: $UNIT_DST"
TMP_UNIT="$(mktemp)"
trap 'rm -f "$TMP_UNIT"' EXIT
# 기본값(ubuntu, /home/ubuntu/aiagent, /usr/bin/node)을 실제 사용자/경로로 바꾼다. 순서 중요: 저장소 경로 → 홈 → 사용자.
sed -e "s#/home/ubuntu/aiagent#${APP_DIR}#g" \
    -e "s#/home/ubuntu#${HOME}#g" \
    -e "s#^User=ubuntu\$#User=${RUN_USER}#" \
    -e "s#^Group=ubuntu\$#Group=${RUN_GROUP}#" \
    -e "s#^ExecStart=/usr/bin/node #ExecStart=${NODE_BIN} #" \
    "$UNIT_SRC" > "$TMP_UNIT"
sudo install -m 0644 "$TMP_UNIT" "$UNIT_DST"
sudo systemctl daemon-reload
sudo systemctl enable "$SERVICE_NAME" >/dev/null
sudo systemctl restart "$SERVICE_NAME"

# ---------------------------------------------------------------- 확인
PORT_VAL="$(sed -n -E 's/^PORT=([0-9]+)\s*$/\1/p' "$APP_DIR/.env" 2>/dev/null | tail -n1)"
PORT_VAL="${PORT_VAL:-4317}"
log "서버 응답 확인 (http://127.0.0.1:${PORT_VAL}/api/agents)"
ok=0
for _ in $(seq 1 20); do
  if curl -fsS -o /dev/null "http://127.0.0.1:${PORT_VAL}/api/agents"; then ok=1; break; fi
  sleep 1
done
if [ "$ok" = 1 ]; then
  echo "서버가 응답합니다."
else
  warn "20초 안에 응답이 없습니다. 'sudo journalctl -u ${SERVICE_NAME} -n 100 --no-pager' 로 로그를 확인하세요."
fi

cat <<EOF

================================================================================
설치 완료. 다음 단계는 직접 하세요 (이 스크립트는 CLI 를 설치/로그인하지 않습니다):

 0) 새 PATH 적용:  source ~/.profile

 1) CLI 설치 (필요한 것만)
      Codex :  npm i -g @openai/codex
      Claude:  curl -fsSL https://claude.ai/install.sh | bash
      Gemini:  npm i -g @google/gemini-cli

 2) 로그인 (이 SSH 터미널에서, 구독 계정으로 — API 키/Console 방식은 요금이 부과되니 쓰지 마세요)
      Codex :  codex login --device-auth
               → 출력된 주소를 내 PC 브라우저에서 열고 ChatGPT 계정으로 로그인 후 코드 입력
      Claude:  claude auth login --claudeai
               → 출력된 주소를 내 PC 브라우저에서 열어 로그인, 코드가 나오면 터미널에 붙여 넣기
      Gemini:  gemini   → "Login with Google" 선택 → 주소를 PC 브라우저에서 열고 인증 코드 붙여 넣기 → /quit

 3) 서비스 재시작 후 상태 확인
      sudo systemctl restart ${SERVICE_NAME}
      systemctl status ${SERVICE_NAME}
      journalctl -u ${SERVICE_NAME} -f

 4) 내 PC 에서 SSH 터널로 접속
      ssh -L 4317:127.0.0.1:${PORT_VAL} ${RUN_USER}@<서버 공인 IP>
      → 브라우저에서 http://localhost:4317

자세한 내용: ${APP_DIR}/deploy/README.md
================================================================================
EOF
