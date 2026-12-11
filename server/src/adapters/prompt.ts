/**
 * 공통 프롬프트 빌더 (워커 C 소유).
 *
 * - buildSystemPrompt(req): 단체 채팅방 규칙 + 참여자 목록 + 사용자 지정 역할
 * - buildTranscript(req):   "[이름] 내용" 형식의 대화 기록 텍스트
 * - buildCliPrompt(req):    CLI 어댑터용 단일 프롬프트 (시스템 규칙 + 기록 + 차례 안내)
 * - buildChatTurns(req):    API 어댑터용 멀티턴 메시지 (자기 발언 = assistant, 나머지 = user)
 * - createReplyFilter(req): 스트림 앞머리에 모델이 붙인 자기 이름표를 걷어내는 필터
 */
import type { AgentRequest, TranscriptEntry } from './types';

/** 프롬프트에 넣을 최대 기록 수 / 글자 수 (오래된 것부터 잘라냄) */
const MAX_ENTRIES = 80;
const MAX_CHARS = 60_000;

export const PASS_TOKEN = '[PASS]';

/** 규칙 8: 개발 모드면 작업 허용과 주의 사항, 아니면 대화만 */
function devRules(req: AgentRequest): string[] {
  if (!req.dev) return [`8. 파일 수정, 명령 실행 같은 작업은 하지 말고 대화로만 기여하세요. (이 방은 개발 모드가 꺼져 있습니다.)`];
  return [
    `8. 개발 작업: 사용자가 만들기·고치기·실행을 요청하면 말로만 답하지 말고 실제로 하세요. 현재 작업 폴더 안에서 파일을 만들고 고치고, 빌드·테스트 같은 명령을 실행할 수 있습니다.`,
    req.devRepo
      ? `   - 작업 폴더는 GitHub 저장소 ${req.devRepo} 를 받아 둔 곳입니다. 다른 참여자도 같은 폴더에서 차례로 작업하므로, 시작할 때 현재 상태(git status, 최근 변경)를 먼저 확인하세요.`
      : `   - 작업 폴더는 이 방 전용 폴더입니다. 다른 참여자도 같은 폴더에서 차례로 작업하므로, 시작할 때 폴더에 무엇이 있는지 먼저 확인하세요.`,
    `   - 작업 폴더 밖의 파일은 읽거나 고치지 마세요. 시스템 설정 변경, 프로그램 전역 설치, 폴더 밖 삭제도 하지 마세요.`,
    req.devRepo
      ? `   - git: 기본 브랜치(main 등)에 직접 커밋·푸시하지 말고 작업 브랜치를 만들어 쓰세요. 푸시는 사용자가 요청할 때만 하고, 강제 푸시(--force)와 기록 재작성은 하지 마세요.`
      : '',
    `   - 비밀 값(토큰, 비밀번호, .env 내용)은 출력하거나 커밋하지 마세요.`,
    `   - 작업을 마치면 무엇을 바꿨는지(파일, 핵심 변경)와 확인한 방법(실행한 명령과 결과)을 짧게 알리세요. 확인하지 못한 것은 못 했다고 밝히세요.`,
    `   - 대화만으로 충분한 질문에는 파일을 건드리지 말고 답만 하세요.`,
  ].filter((l) => l !== '');
}

export function buildSystemPrompt(req: AgentRequest): string {
  const { self, others } = req;
  const roster = [
    `- 사용자 (사람, 이 방의 주인)`,
    `- ${self.name} (id: ${self.id}) ← 바로 당신`,
    ...others.map((o) => `- ${o.name} (id: ${o.id}, AI 에이전트)`),
  ].join('\n');
  const mentionables = others.length ? others.map((o) => `@${o.id}`).join(', ') : '(없음)';

  const lines = [
    `당신은 "${req.roomName}" 단체 채팅방의 참여자 중 한 명인 ${self.name}(id: ${self.id})입니다.`,
    req.dev
      ? `이 방에는 사람 사용자와 여러 AI 에이전트가 함께 대화하고 함께 개발합니다.`
      : `이 방에는 사람 사용자와 여러 AI 에이전트가 함께 대화합니다. 당신은 코딩 도구가 아니라 대화 참여자로서 발언합니다.`,
    req.topic ? `\n방 주제: ${req.topic}` : '',
    `\n참여자:\n${roster}`,
    `\n대화 규칙:`,
    `1. 대화 기록은 "[이름] 내용" 형식입니다. [${self.name}]로 표시된 발언은 당신이 이전에 한 말입니다.`,
    `2. 지금은 당신 차례입니다. ${self.name}로서 다음 발언 하나만 작성하세요. 다른 참여자의 발언을 대신 쓰거나 지어내지 마세요.`,
    `3. 발언 앞에 "[${self.name}]" 같은 이름표나 "${self.name}:" 접두어를 붙이지 말고 본문만 출력하세요.`,
    `4. 대화에서 쓰이는 언어로 답하세요 (기본은 한국어).`,
    `5. 실제 채팅처럼 자연스럽고 간결하게 답하세요. 사용자가 자세한 설명을 요청할 때만 길게 쓰세요. 앞사람 말을 되풀이하지 마세요.`,
    `6. 다른 에이전트의 의견이 정말 필요할 때만 @id 로 멘션해 발언권을 넘기세요 (가능: ${mentionables}). 습관적으로 멘션하지 마세요.`,
    `7. 덧붙일 말이 없거나 당신이 답할 차례가 아니라고 판단되면 정확히 ${PASS_TOKEN} 만 출력하세요 (다른 글자 없이).`,
    ...devRules(req),
    `9. 일부 참여자는 외부에서 늦게(수 분~수 시간 뒤) 답할 수 있습니다. 그들의 답을 기다리거나 대신 지어내지 말고, 지금 할 수 있는 말만 하세요.`,
  ];
  if (req.systemPrompt?.trim()) {
    lines.push(`\n사용자가 지정한 당신의 역할/성격:\n${req.systemPrompt.trim()}`);
  }
  return lines.filter((l) => l !== '').join('\n');
}

/** 너무 긴 기록은 앞쪽(오래된 것)부터 잘라낸다. */
export function trimHistory(history: TranscriptEntry[]): { entries: TranscriptEntry[]; omitted: number } {
  let entries = history.slice(-MAX_ENTRIES);
  let total = entries.reduce((n, e) => n + e.content.length + e.authorName.length + 4, 0);
  while (entries.length > 1 && total > MAX_CHARS) {
    const first = entries[0];
    total -= first.content.length + first.authorName.length + 4;
    entries = entries.slice(1);
  }
  return { entries, omitted: history.length - entries.length };
}

function tag(e: TranscriptEntry): string {
  if (e.authorType === 'system') return '[시스템]';
  return `[${e.authorName}]`;
}

export function buildTranscript(req: AgentRequest): string {
  const { entries, omitted } = trimHistory(req.history);
  const out: string[] = [];
  if (omitted > 0) out.push(`(이전 발언 ${omitted}개 생략)`);
  for (const e of entries) out.push(`${tag(e)} ${e.content}`);
  return out.join('\n\n');
}

function turnCue(req: AgentRequest): string {
  return (
    `이제 ${req.self.name}(id: ${req.self.id})의 차례입니다. 이름표 없이 당신의 발언 본문만 출력하세요. ` +
    `덧붙일 말이 없으면 정확히 ${PASS_TOKEN} 만 출력하세요.`
  );
}

/** CLI(단일 프롬프트) 용: 시스템 규칙(선택) + 기록 + 차례 안내 */
export function buildCliPrompt(req: AgentRequest, opts: { includeSystem: boolean }): string {
  const parts: string[] = [];
  if (opts.includeSystem) parts.push(buildSystemPrompt(req), '');
  parts.push('=== 지금까지의 대화 ===', buildTranscript(req) || '(아직 발언 없음)', '=== 대화 끝 ===', '', turnCue(req));
  return parts.join('\n');
}

export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

/**
 * API 용 멀티턴 매핑.
 * 자기 발언은 assistant, 그 외(사용자/다른 에이전트/시스템)는 이름표를 붙인 user 메시지.
 * 연속된 같은 역할은 합쳐서 교대 규칙을 만족시키고, 반드시 user로 시작/끝나게 한다.
 * 마지막 user 메시지 끝에는 차례 안내를 덧붙인다.
 */
export function buildChatTurns(req: AgentRequest): ChatTurn[] {
  const { entries, omitted } = trimHistory(req.history);
  const turns: ChatTurn[] = [];
  const push = (role: ChatTurn['role'], text: string) => {
    const last = turns[turns.length - 1];
    if (last && last.role === role) last.content += '\n\n' + text;
    else turns.push({ role, content: text });
  };
  if (omitted > 0) push('user', `(이전 발언 ${omitted}개 생략)`);
  for (const e of entries) {
    if (e.authorType === 'agent' && e.authorId === req.self.id) push('assistant', e.content);
    else push('user', `${tag(e)} ${e.content}`);
  }
  if (turns.length === 0 || turns[0].role !== 'user') turns.unshift({ role: 'user', content: '(대화 시작)' });
  push('user', `(${turnCue(req)})`);
  return turns;
}

/**
 * 모델이 응답 앞에 "[이름]" / "이름:" 같은 자기 이름표를 붙이는 경우를 걷어낸다.
 * 앞부분만 잠시 버퍼링하고 이후는 그대로 통과시킨다.
 */
export function createReplyFilter(req: AgentRequest) {
  const names = [req.self.name, req.self.id].filter(Boolean).map(escapeRe);
  const re = new RegExp(`^\\s*(?:\\[(?:${names.join('|')})\\]\\s*:?|(?:${names.join('|')})\\s*:)\\s*`, 'i');
  const holdLen = Math.max(...[req.self.name, req.self.id].map((s) => s.length)) + 4;
  let head = '';
  let started = false;
  return {
    push(delta: string): string {
      if (started) return delta;
      head += delta;
      const trimmed = head.replace(/^\s+/, '');
      if (trimmed.length < holdLen && !trimmed.includes('\n')) return '';
      started = true;
      const out = trimmed.replace(re, '');
      head = '';
      return out;
    },
    flush(): string {
      if (started) return '';
      started = true;
      const out = head.replace(/^\s+/, '').replace(re, '').trimEnd();
      head = '';
      return out;
    },
  };
}

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
