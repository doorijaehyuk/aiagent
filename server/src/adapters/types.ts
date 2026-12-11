/**
 * 에이전트 어댑터 계약. 모든 연동(CLI, API, 기타)은 이 인터페이스를 구현한다.
 * 이 파일은 오케스트레이터 소유: 워커는 수정하지 말고 변경이 필요하면 보고할 것.
 *
 * 설계 원칙: 어댑터는 무상태(stateless)다. 매 턴마다 방의 대화 기록 전체를 받아
 * 자기 차례의 발언 1개를 생성한다. 세션 유지는 어댑터 내부 최적화로만 허용.
 */
import type { AgentKind } from '../../../shared/protocol';

export interface TranscriptEntry {
  authorType: 'user' | 'agent' | 'system' | 'guest';
  /** agent id, "user", "system", "guest:<이름>" */
  authorId: string;
  /** 표시 이름 (예: "사용자", "Codex") */
  authorName: string;
  content: string;
  createdAt: number;
}

export interface AgentRequest {
  roomId: string;
  roomName: string;
  topic?: string;
  /** 이 어댑터가 맡은 에이전트 */
  self: { id: string; name: string };
  /** 방의 다른 참여 에이전트 (자기 제외) */
  others: { id: string; name: string }[];
  /** 오래된 순. 마지막 항목이 방금 올라온 발언. */
  history: TranscriptEntry[];
  /** 사용자 지정 역할 프롬프트 */
  systemPrompt?: string;
  /** 사용자 지정 모델 (없으면 어댑터 defaultModel) */
  model?: string;
  /** 추론 강도 (사용자 지정 또는 어댑터 defaultEffort. 어댑터가 effortOptions 를 선언한 경우에만 온다) */
  effort?: string;
  /** 중단 신호: abort되면 즉시 프로세스/요청을 정리하고 종료할 것 */
  signal: AbortSignal;
  /** 개발 모드. true 면 작업 폴더에서 파일 수정·명령 실행을 허용하고, 아니면 읽기만 하고 대화로만 참여한다. */
  dev?: boolean;
  /** CLI 에이전트의 작업 폴더 (방마다 따로. 개발 모드에서 저장소를 지정한 방은 그 저장소 폴더). */
  workdir: string;
  /** 작업 폴더에 받아 둔 개발 저장소 ("owner/name"). 없으면 저장소 없이 빈 폴더에서 작업. */
  devRepo?: string;
}

export interface AgentChunk {
  type: 'text';
  delta: string;
}

/** runLogin/runInstall 진행 보고. 준 필드만 갱신된다. log 는 "추가할 출력 조각"(서버가 누적·절단). */
export interface SetupUpdate {
  message?: string;
  /** 공급자 로그인 주소 (https). 브라우저가 자동으로 안 열릴 때 대시보드가 링크로 보여준다. */
  url?: string;
  log?: string;
}

export interface SetupOutcome {
  ok: boolean;
  /** 한국어 결과 안내 (실패 시 원인과 다음 행동) */
  message: string;
}

export interface Availability {
  available: boolean;
  reason?: string;
}

export interface AgentAdapter {
  /** AgentInfo.id 와 동일. 소문자/숫자/하이픈만. */
  readonly id: string;
  readonly name: string;
  readonly provider: string;
  readonly kind: AgentKind;
  readonly defaultModel?: string;
  /** 설정 화면에 보여 줄 모델 후보 (사용자는 이 밖의 이름도 직접 입력할 수 있다) */
  readonly modelOptions?: string[];
  /** 지원하는 추론 강도. 선언하면 설정 화면에 강도 선택이 나오고 AgentRequest.effort 로 전달된다. */
  readonly effortOptions?: string[];
  readonly defaultEffort?: string;
  /** 기본 색 (hex) */
  readonly color: string;
  /**
   * 추가 별칭 (예: ['뮤즈']). @멘션 매칭과, GitHub 댓글 맨 앞 이름표("[뮤즈] ...")로
   * 게스트 에이전트를 식별하는 데 쓰인다. id와 name은 항상 별칭으로 취급되므로 넣지 않아도 된다.
   */
  readonly aliases?: string[];

  /** CLI 존재 여부, API 키 유무 등. 빠르게(수 초 내) 끝나야 하며 throw 금지. */
  checkAvailability(): Promise<Availability>;

  /**
   * CLI 어댑터 전용(선택): 설치·로그인 상세 상태. 빠르게 끝나야 하며 throw 금지, 모델 호출 금지.
   * 구현했다면 checkAvailability 는 이 결과와 일치해야 한다 (미설치/로그인 필요 → available:false + 한국어 사유).
   */
  checkSetup?(): Promise<import('../../../shared/protocol').AgentSetup>;
  /**
   * CLI 어댑터 전용(선택): 공식 로그인 명령을 "사용자에게 보이는 새 터미널 창"에서 실행한다.
   * 창을 띄우는 즉시 resolve (완료를 기다리지 않음). 고정된 명령만 실행하고 외부 입력을 명령에 섞지 않는다.
   * 자격 증명은 절대 이 프로세스가 받거나 저장하지 않는다 (CLI와 공급자 로그인 페이지가 처리).
   */
  startLogin?(): Promise<import('../../../shared/protocol').SetupLaunchResult>;
  /**
   * CLI 어댑터 전용(선택): 터미널 창 없이 공식 로그인을 끝까지 수행한다 (숨김 프로세스).
   * CLI가 기본 웹 브라우저에 공급자 로그인 페이지를 열게 하고, 사용자가 브라우저에서 로그인을 마치면 resolve.
   * 진행 상황은 onUpdate 로 알린다. signal abort 시 프로세스 트리를 정리하고 종료.
   * 자격 증명·토큰은 이 프로세스가 받거나 로그에 남기지 않는다. throw 금지 (실패는 ok:false + 한국어 message).
   */
  runLogin?(onUpdate: (u: SetupUpdate) => void, signal: AbortSignal): Promise<SetupOutcome>;
  /** CLI 어댑터 전용(선택): 터미널 창 없이 공식 설치를 수행. runLogin 과 같은 규칙. */
  runInstall?(onUpdate: (u: SetupUpdate) => void, signal: AbortSignal): Promise<SetupOutcome>;
  /** CLI 어댑터 전용(선택): 공식 설치 명령을 새 터미널 창에서 실행. startLogin 과 같은 규칙. */
  startInstall?(): Promise<import('../../../shared/protocol').SetupLaunchResult>;

  /**
   * 발언 1개를 스트리밍으로 생성. 스트리밍이 안 되는 대상은 전체를 한 청크로 내보내면 된다.
   * 실패 시 throw (메시지는 사용자에게 그대로 보이므로 한국어로 이해 가능하게).
   * signal이 abort되면 조용히 종료(throw 해도 됨: 서버가 cancelled로 처리).
   */
  send(req: AgentRequest): AsyncIterable<AgentChunk>;
}

/**
 * 공통 프롬프트 빌더는 ./prompt.ts 에 둔다 (워커 C 소유):
 *   buildSystemPrompt(req): string   - 단체 채팅방 규칙 + 참여자 목록 + 사용자 지정 역할
 *   buildTranscript(req): string     - "[이름] 내용" 형식의 대화 기록 텍스트
 * 채팅방 규칙 요지: 너는 {self.name}이다 / 다른 참여자에게 말을 넘기려면 @id 로 멘션 /
 * 자기 이름표를 앞에 붙이지 말 것 / 간결하게 / 할 말이 없으면 정확히 "[PASS]" 만 출력.
 */
