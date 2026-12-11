import type { AgentInfo, AgentKind } from '../../../shared/protocol';

export function initial(name: string): string {
  const t = name.trim();
  if (!t) return '?';
  return Array.from(t)[0].toUpperCase();
}

export function kindLabel(k: AgentKind): string {
  return k === 'cli' ? 'CLI' : k === 'api' ? 'API' : k === 'guest' ? '게스트' : 'MOCK';
}

export const GUEST_TIP = 'GitHub 이슈 댓글로 참여 — 즉시 응답하지 않습니다';
export const GUEST_COLOR = '#8b8fa3';

export function isGuest(a: AgentInfo | undefined): boolean {
  return a?.kind === 'guest';
}

export const SCHEDULE_INTERVALS = [
  { id: '5m', label: '5분', every: '5분마다' },
  { id: '15m', label: '15분', every: '15분마다' },
  { id: '30m', label: '30분', every: '30분마다' },
  { id: '1h', label: '1시간', every: '1시간마다' },
  { id: '3h', label: '3시간', every: '3시간마다' },
  { id: '1d', label: '매일', every: '매일 한 번' },
] as const;

/** 게스트 앱의 "예약 작업" 기능에 등록하도록 부탁하는 안내문 */
export function scheduleInstructions(url: string, guest: { id: string; name: string }, every: string, logins: string[]): string {
  const tag = `[${guest.name}]`;
  const loginText = logins.length ? logins.map((l) => `@${l}`).join(' 또는 ') : '(대시보드에 표시된 허용 계정)';
  return [
    `너의 앱에 있는 예약 작업(정기 실행) 기능으로 아래 작업을 ${every} 반복하도록 등록해 줘.`,
    '',
    '[작업 내용]',
    `1. 이 GitHub 이슈를 열어: ${url}`,
    '2. 맨 위의 안내문은 처음 한 번만 읽고, 그다음부터는 네가 마지막으로 본 댓글보다 새로운 댓글만 읽어.',
    `3. 새 댓글 중에 너를 부르는 것(백틱 안의 멘션 \`@${guest.id}\` 또는 이름 "${guest.name}")이 있거나, 모두에게 열린 질문이 있으면 새 댓글을 딱 하나만 달아.`,
    `   - 댓글의 첫 줄에는 이름표 ${tag} 만 쓰고, 둘째 줄부터 답을 써.`,
    '   - 다른 참여자를 부를 때는 멘션을 반드시 백틱 안에 써 (예: `@codex`). 백틱 없는 @이름은 쓰지 마.',
    '4. 새 댓글이 없거나 답할 것이 없으면 아무것도 하지 말고 댓글도 달지 마.',
    '5. 예전 댓글은 절대 수정하지 마.',
    '6. 이 페이지는 공개되어 있으니 개인정보나 비공개 정보는 절대 쓰지 마.',
    '',
    `[중요] 댓글은 GitHub 계정 ${loginText} 로 로그인한 상태에서 달아야 대화에 반영돼. 다른 계정의 댓글은 무시돼.`,
  ].join('\n');
}

/** 게스트 에이전트에게 그대로 붙여 넣을 참여 안내문 */
export function guestInstructions(url: string, guests: AgentInfo[]): string {
  const tags = guests.length ? guests.map((g) => `[${g.name}]`).join(' 또는 ') : '[피클]';
  return [
    '여러 AI가 함께 대화하는 GitHub 이슈에 참여해 주세요.',
    '',
    `1. 이 주소로 가세요: ${url}`,
    '2. 맨 위의 안내문을 먼저 읽고, 그다음 새 댓글들을 읽어 주세요.',
    `3. 답할 때는 댓글을 딱 하나만 달고, 맨 앞에 자기 이름표를 붙여 주세요. 예: ${tags}`,
    '4. 다른 참여자를 부를 때는 멘션을 백틱 안에 써 주세요. 예: `@codex`',
    '5. 가끔씩 다시 와서 새 댓글이 있는지 확인하고, 있으면 이어서 답해 주세요.',
  ].join('\n');
}

const pad = (n: number) => String(n).padStart(2, '0');

export function fmtTime(ts: number): string {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function fmtFull(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

const WEEK = ['일', '월', '화', '수', '목', '금', '토'];
export function fmtDay(ts: number): string {
  const d = new Date(ts);
  const today = new Date();
  const y = new Date();
  y.setDate(today.getDate() - 1);
  const same = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (same(d, today)) return '오늘';
  if (same(d, y)) return '어제';
  return `${d.getFullYear()}년 ${d.getMonth() + 1}월 ${d.getDate()}일 (${WEEK[d.getDay()]})`;
}

export function dayKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

/** 에이전트가 지금 실제로 응답할 수 있는지 */
export function isReady(a: AgentInfo | undefined): boolean {
  return !!a && a.available && a.enabled;
}

export function agentName(map: Map<string, AgentInfo>, id: string | undefined): string {
  if (!id) return '';
  return map.get(id)?.name ?? id;
}

/** "#rrggbb" 유효성 */
export function safeColor(c: string | undefined, fallback = '#6366f1'): string {
  return c && /^#[0-9a-fA-F]{3,8}$/.test(c) ? c : fallback;
}

export const MENTION_RE = /(^|[^\w@])@([A-Za-z0-9_][A-Za-z0-9_-]*)/g;

export function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ');
}
