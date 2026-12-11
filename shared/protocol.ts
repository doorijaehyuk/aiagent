/**
 * 서버 <-> 웹 공통 계약. 타입 전용 파일 (런타임 코드 금지).
 * 서버와 웹 모두 `import type`으로만 가져온다.
 * 이 파일은 오케스트레이터 소유: 워커는 수정하지 말고 변경이 필요하면 보고할 것.
 */

/**
 * guest: 대시보드가 직접 호출할 수 없는 외부 에이전트(피클, Muse 앱 등).
 * 방에 연결된 GitHub 이슈에 댓글을 달아 참여한다. 서버는 guest의 send()를 절대 호출하지 않는다.
 */
export type AgentKind = 'cli' | 'api' | 'mock' | 'guest';

export interface AgentInfo {
  /** 안정적인 슬러그. @멘션에 그대로 쓰인다. 예: "codex", "antigravity", "claude", "claude-api" */
  id: string;
  /** 화면 표시 이름 */
  name: string;
  /** 예: "openai", "google", "anthropic", "meta", "pickle", "mock" */
  provider: string;
  kind: AgentKind;
  model?: string;
  /** 어댑터 기본 모델 (사용자가 따로 고르지 않았을 때 쓰는 값. 없으면 CLI 자체 설정을 따름) */
  defaultModel?: string;
  /** 설정 화면에서 고를 수 있는 모델 목록 (그 밖의 이름은 직접 입력) */
  modelOptions?: string[];
  /** 지금 적용되는 추론 강도 (지원하지 않는 에이전트면 없음) */
  effort?: string;
  /** 어댑터 기본 추론 강도 */
  defaultEffort?: string;
  /** 고를 수 있는 추론 강도 목록 (없으면 강도 설정을 지원하지 않음) */
  effortOptions?: string[];
  /** 말풍선/아바타 색 (hex) */
  color: string;
  /** 지금 호출 가능한지 (CLI 설치 여부, API 키 유무 등) */
  available: boolean;
  unavailableReason?: string;
  /**
   * CLI 에이전트 전용 상세 상태 (cli가 아니면 없음).
   * installed=false 면 설치 필요, auth='needed' 면 로그인 필요. available 은 installed && auth !== 'needed'.
   */
  setup?: AgentSetup;
  /** 사용자가 켜고 끈 상태 */
  enabled: boolean;
  /** 사용자 지정 역할/성격 프롬프트 */
  systemPrompt?: string;
}

export interface AgentSetup {
  installed: boolean;
  /** ok: 로그인됨, needed: 로그인 필요, unknown: 판별 불가(호출해 봐야 앎) */
  auth: 'ok' | 'needed' | 'unknown';
  /** 로그인된 계정/방식 등 짧은 설명 (비밀 값 금지) */
  authDetail?: string;
  /** POST /api/agents/:id/login 을 지원하는지 */
  canLogin: boolean;
  /** POST /api/agents/:id/install 을 지원하는지 (설치 안 된 경우에만 의미 있음) */
  canInstall: boolean;
  /** 버튼이 안 될 때 사용자가 직접 터미널에 칠 명령 (표시·복사용) */
  loginCommand?: string;
  installCommand?: string;
}

/** 로그인/설치 시작 결과: 새 터미널 창이 떴다는 뜻이지, 완료됐다는 뜻이 아니다. */
export interface SetupLaunchResult {
  started: boolean;
  /** 사용자에게 보여줄 다음 단계 안내 (한국어) */
  message: string;
  /** background 모드로 시작된 경우의 작업 */
  job?: SetupJob;
}

/**
 * 백그라운드 로그인/설치 작업 (터미널 창 없이 서버가 CLI를 숨겨서 실행).
 * 로그인은 CLI가 기본 웹 브라우저에 공급자 로그인 페이지를 열고, 사용자가 거기서 로그인하면 끝난다.
 */
export interface SetupJob {
  agentId: string;
  kind: 'login' | 'install';
  state: 'running' | 'succeeded' | 'failed' | 'cancelled';
  /** 현재 단계 안내 (한국어). 예: "브라우저에서 Google 계정으로 로그인하세요" */
  message: string;
  /** 브라우저가 자동으로 안 열렸을 때 사용자가 직접 열 공급자 로그인 주소 (https, 공급자 도메인만) */
  url?: string;
  /** CLI 출력 끝부분 (최대 ~2000자, ANSI 제거, 토큰/키로 보이는 값은 가림). 실패 원인 확인용. */
  log: string;
  startedAt: number;
  finishedAt?: number;
}

/** manual: @멘션된 에이전트만 응답. auto: 에이전트들이 차례로 토론. */
export type RoomMode = 'manual' | 'auto';

export interface Room {
  id: string;
  name: string;
  topic?: string;
  mode: RoomMode;
  /** 참여 에이전트 id (순서 = 자동 모드 발언 순서) */
  agentIds: string[];
  /** 사용자 메시지 1개당 에이전트 발언 최대 횟수 (수동 모드의 연쇄 멘션에도 적용) */
  maxAutoTurns: number;
  createdAt: number;
  /**
   * 개발 모드. 켜면 이 방의 에이전트들이 작업 폴더에서 파일을 고치고 명령을 실행한다.
   * 꺼져 있으면(기본) 읽기만 하고 대화로만 참여한다.
   */
  devMode?: boolean;
  /**
   * 개발 저장소 ("owner/name", GitHub). 개발 모드에서만 쓰인다. 지정하면 서버가 이 방의 작업 폴더에 받아 두고, 에이전트들이 그 안에서
   * 파일을 고치고 명령을 실행한다. 없으면 방마다 주어지는 빈 작업 폴더에서 작업한다.
   */
  devRepo?: string;
  /** 연결된 GitHub 이슈 (없으면 미연동) */
  github?: RoomGithubLink;
}

/** 채팅방 1개 <-> 공개 GitHub 이슈 1개. 방의 발언은 댓글로 올라가고, 외부 댓글은 방으로 들어온다. */
export interface RoomGithubLink {
  /** "owner/name" */
  repo: string;
  issueNumber: number;
  /** 이슈 웹 주소 (게스트 에이전트에게 알려줄 링크) */
  url: string;
  lastSyncAt?: number;
  /** 마지막 동기화 오류 (정상이면 없음) */
  error?: string;
}

export interface GithubStatus {
  /** gh 로그인 또는 GITHUB_TOKEN으로 인증 가능한지 */
  authenticated: boolean;
  login?: string;
  /** 새 연동 시 기본으로 쓸 저장소 "owner/name" (env GITHUB_REPO 또는 "<login>/ai-agent-rooms") */
  defaultRepo?: string;
  /** 댓글을 받아들이는 GitHub 계정 목록 (그 외 계정의 댓글은 무시) */
  allowedLogins: string[];
  reason?: string;
}

/**
 * guest: 등록된 에이전트로 식별되지 않은 외부(GitHub) 작성자.
 * 식별된 게스트 에이전트(예: muse, pickle)의 댓글은 authorType 'agent' + source 'github' 로 들어온다.
 */
export type AuthorType = 'user' | 'agent' | 'system' | 'guest';
export type MessageStatus = 'streaming' | 'done' | 'error' | 'cancelled';

export interface Message {
  id: string;
  roomId: string;
  authorType: AuthorType;
  /** agent면 AgentInfo.id, user면 "user", system이면 "system", guest면 "guest:<이름표 또는 GitHub 로그인>" */
  authorId: string;
  /** guest일 때 표시 이름 */
  authorName?: string;
  /** 'github'이면 GitHub 이슈 댓글에서 들어온 메시지. 없으면 대시보드에서 생성. */
  source?: 'github';
  /** source가 github일 때 해당 댓글 주소 */
  externalUrl?: string;
  content: string;
  status: MessageStatus;
  error?: string;
  /** content에서 파싱된 멘션 대상 agent id들 ("@all"은 방의 모든 에이전트로 풀어서 저장) */
  mentions: string[];
  createdAt: number;
}

export interface RoomRunState {
  roomId: string;
  running: boolean;
  /** 지금 응답 중인 에이전트 */
  activeAgentId?: string;
  /** 대기 중인 에이전트 순서 */
  queue: string[];
  turnsUsed: number;
  maxTurns: number;
}

/* ---------- REST (모두 JSON, prefix /api) ----------
 * GET    /api/agents                       -> AgentInfo[]
 * PATCH  /api/agents/:id   UpdateAgentBody -> AgentInfo
 * POST   /api/agents/refresh               -> AgentInfo[]   (가용성 재검사)
 * POST   /api/agents/:id/login             -> SetupLaunchResult (CLI 공식 로그인 명령을 새 터미널 창으로 실행)
 * POST   /api/agents/:id/install           -> SetupLaunchResult (CLI 공식 설치 명령을 새 터미널 창으로 실행)
 *        로그인/설치 시작 후 서버는 최대 10분간 5초마다 그 에이전트의 상태를 재검사해, 바뀌면 `agents` 이벤트를 보낸다.
 *        위 두 경로는 body { mode?: 'background' | 'terminal' } 를 받는다 (기본 'background').
 *        background: 터미널 창 없이 SetupJob 으로 진행 (응답의 job 필드 + `agent.setup` 이벤트로 진행 상황 전달).
 *        terminal: 예전 방식(새 터미널 창). background 가 실패했을 때의 대안.
 * GET    /api/agents/:id/setup-job         -> SetupJob | null   (가장 최근 작업; 페이지 새로고침 후 복원용)
 * POST   /api/agents/:id/setup-job/cancel  -> SetupJob | null   (진행 중인 작업 중단: 프로세스 트리 종료)
 * GET    /api/rooms                        -> Room[]
 * POST   /api/rooms        CreateRoomBody  -> Room
 * PATCH  /api/rooms/:id    UpdateRoomBody  -> Room
 * DELETE /api/rooms/:id                    -> { ok: true }
 * GET    /api/rooms/:id/messages           -> Message[]     (오래된 순)
 * POST   /api/rooms/:id/messages SendMessageBody -> Message (사용자 메시지; 라우팅 시작)
 * POST   /api/rooms/:id/stop               -> RoomRunState  (진행 중인 응답/대기열 중단)
 * POST   /api/rooms/:id/continue           -> RoomRunState  (자동 모드: 턴 카운터 리셋 후 이어서 토론)
 * GET    /api/rooms/:id/state              -> RoomRunState
 * GET    /api/version                      -> VersionInfo   (돌고 있는 커밋 + 최근 배포 결과)
 * GET    /api/github/status                -> GithubStatus
 * POST   /api/rooms/:id/github/link  LinkGithubBody -> Room  (저장소 없으면 공개로 생성 + 이슈 생성 + 안내문 작성)
 * DELETE /api/rooms/:id/github/link        -> Room          (연동 해제; 이슈는 지우지 않음)
 * POST   /api/rooms/:id/github/sync        -> { imported: number }  (지금 즉시 새 댓글 가져오기)
 * 오류: HTTP 4xx/5xx + ApiError
 */

/** 배포 스크립트가 data/deploy-status.json 에 남기는 최근 배포 결과 */
export interface DeployStatus {
  state: 'ok' | 'failed';
  /** ok: 배포된 커밋. failed: 배포하려던 커밋. (전체 해시) */
  commit: string;
  /** 배포가 끝난 시각 (ms) */
  at: number;
  /** 실패한 단계 이름 (failed 일 때) */
  step?: string;
  /** 실패 사유 (failed 일 때) */
  message?: string;
}

export interface VersionInfo {
  /** 지금 돌고 있는 서버 코드의 커밋 (git 이 없거나 저장소가 아니면 없음) */
  commit?: string;
  /** 서버가 시작된 시각 (ms) */
  startedAt: number;
  /** 최근 배포 결과 (배포 스크립트를 쓰지 않는 환경이면 없음) */
  lastDeploy?: DeployStatus;
}

export interface UpdateAgentBody {
  name?: string;
  enabled?: boolean;
  /** 빈 문자열이면 기본 모델로 되돌린다 */
  model?: string;
  /** 추론 강도. 빈 문자열이면 기본값으로 되돌린다. AgentInfo.effortOptions 중 하나여야 한다. */
  effort?: string;
  systemPrompt?: string;
  color?: string;
}

export interface CreateRoomBody {
  name: string;
  topic?: string;
  mode?: RoomMode; // 기본 'manual'
  agentIds: string[];
  maxAutoTurns?: number; // 기본 8
  /** 개발 모드 (기본 꺼짐) */
  devMode?: boolean;
  /** 개발 저장소: "owner/name" 또는 GitHub 주소. 빈 문자열이면 지정 해제. */
  devRepo?: string;
}

export type UpdateRoomBody = Partial<CreateRoomBody>;

export interface LinkGithubBody {
  /** "owner/name". 생략하면 GithubStatus.defaultRepo */
  repo?: string;
}

export interface SendMessageBody {
  content: string;
}

export interface ApiError {
  error: string;
}

/* ---------- WebSocket: GET /ws (서버 -> 클라이언트 단방향 이벤트, JSON 텍스트 프레임) ---------- */

export type ServerEvent =
  | { type: 'hello'; serverTime: number }
  | { type: 'agents'; agents: AgentInfo[] }
  /** 백그라운드 로그인/설치 작업의 진행 상황 (상태·안내·주소·로그가 바뀔 때마다, 최대 초당 2회) */
  | { type: 'agent.setup'; job: SetupJob }
  | { type: 'room.created'; room: Room }
  | { type: 'room.updated'; room: Room }
  | { type: 'room.deleted'; roomId: string }
  /** 새 메시지 (에이전트 메시지는 status 'streaming', content ''로 먼저 생성됨) */
  | { type: 'message.created'; message: Message }
  /** 스트리밍 조각: 클라이언트는 해당 메시지 content 뒤에 delta를 붙인다 */
  | { type: 'message.delta'; roomId: string; messageId: string; delta: string }
  /** 최종본(또는 오류/취소): 클라이언트는 메시지를 통째로 교체한다 */
  | { type: 'message.updated'; message: Message }
  | { type: 'room.state'; state: RoomRunState };
