/**
 * GitHub 연동용 순수 텍스트 처리: 멘션 무력화, 이름표 파싱, 댓글 작성자 판별, 마커, 안내문.
 * (네트워크/DB 의존 없음 — 단위 테스트 대상)
 */
import { normalizeAlias, type MentionCandidate } from './mentions';

/* ---------------- 멘션 무력화 ---------------- */

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const EMAIL_PREV = /[A-Za-z0-9]/;
const MENTION_AT = /^@[\p{L}\p{N}_][\p{L}\p{N}_\-./]*/u;

/**
 * 코드 블록/코드 스팬 밖의 모든 "@단어"를 코드 스팬(`@단어`)으로 감싸 GitHub 알림을 막는다.
 * 영숫자 바로 뒤의 @ (이메일 주소)는 GitHub 도 멘션으로 보지 않으므로 그대로 둔다.
 */
export function neutralizeMentions(md: string): string {
  const lines = md.split('\n');
  const out: string[] = [];
  let para: string[] = [];
  let fence: { ch: string; len: number } | null = null;
  const flush = () => {
    if (para.length) out.push(neutralizeInline(para.join('\n')));
    para = [];
  };
  for (const line of lines) {
    if (fence) {
      out.push(line);
      const m = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
      if (m && m[1]![0] === fence.ch && m[1]!.length >= fence.len) fence = null;
      continue;
    }
    const open = FENCE_OPEN.exec(line);
    if (open && !(open[1]![0] === '`' && line.slice(open[0].length).includes('`'))) {
      flush();
      fence = { ch: open[1]![0]!, len: open[1]!.length };
      out.push(line);
      continue;
    }
    if (!line.trim()) {
      flush();
      out.push(line);
      continue;
    }
    para.push(line);
  }
  flush();
  return out.join('\n');
}

function neutralizeInline(text: string): string {
  let res = '';
  let i = 0;
  let wrapEnd = -1; // 직전에 감싼 멘션이 끝난 위치 ("@a@b" 의 두 번째 @ 처리용)
  while (i < text.length) {
    const ch = text[i]!;
    // 백슬래시 이스케이프: 다음 글자를 그대로 (단 "\@" 는 멘션 검사를 계속해야 하므로 제외)
    if (ch === '\\' && i + 1 < text.length && text[i + 1] !== '@') {
      res += ch + text[i + 1];
      i += 2;
      continue;
    }
    if (ch === '`') {
      let j = i;
      while (text[j] === '`') j++;
      const n = j - i;
      let k = j;
      let close = -1;
      while (k < text.length) {
        if (text[k] === '`') {
          let m = k;
          while (text[m] === '`') m++;
          if (m - k === n) {
            close = k;
            break;
          }
          k = m;
        } else k++;
      }
      if (close >= 0) {
        res += text.slice(i, close + n); // 기존 코드 스팬은 그대로
        i = close + n;
      } else {
        // 짝 없는 백틱은 이스케이프해서, 새로 넣을 코드 스팬 백틱과 짝지어지지 않게 한다
        res += '\\`'.repeat(n);
        i = j;
      }
      continue;
    }
    // 예외: 이메일(영숫자 바로 뒤의 @, 단 직전이 방금 감싼 멘션이면 아님), URL 안의 @ (GitHub 가 링크로 처리)
    if (
      ch === '@' &&
      !(i > 0 && i !== wrapEnd && EMAIL_PREV.test(text[i - 1]!)) &&
      !/(?:https?:\/\/|www\.)\S*$/i.test(text.slice(Math.max(0, i - 300), i))
    ) {
      const m = MENTION_AT.exec(text.slice(i));
      if (m) {
        const word = m[0].replace(/[.\-/]+$/, '');
        if (word.length > 1) {
          // 백틱/백슬래시와 붙으면 코드 스팬 경계가 바뀌므로 공백으로 띄운다
          if (res.endsWith('`') || res.endsWith('\\')) res += ' ';
          res += '`' + word + '`';
          i += word.length;
          wrapEnd = i;
          if (text[i] === '`' || text[i] === '\\') res += ' ';
          continue;
        }
      }
    }
    res += ch;
    i++;
  }
  return res;
}

/* ---------------- 마커 ---------------- */

export const markerFor = (messageId: string) => `<!-- aiagent:${messageId} -->`;
const MARKER_RE = /<!--\s*aiagent:([A-Za-z0-9_-]+)\s*-->/;
export function findMarker(body: string): string | undefined {
  return MARKER_RE.exec(body)?.[1];
}

/** 방 메시지 → 댓글 본문 */
export function formatOutboundComment(authorName: string, content: string, messageId: string): string {
  return `${neutralizeMentions(`**[${authorName}]**\n\n${content}`)}\n\n${markerFor(messageId)}`;
}

/* ---------------- 이름표 / 작성자 판별 ---------------- */

export interface NameTag {
  tag?: string;
  content: string;
}

/**
 * 첫 줄의 이름표를 떼어낸다: "[이름]", "**[이름]**", "이름:".
 * "이름:" 형식은 일반 문장("참고: ...")과 헷갈리므로, 줄에 이름표만 있거나
 * isKnownTag(이름)이 true 일 때만 이름표로 인정한다.
 */
export function parseNameTag(body: string, isKnownTag: (tag: string) => boolean = () => false): NameTag {
  const lines = body.replace(/\r\n?/g, '\n').split('\n');
  let idx = 0;
  while (idx < lines.length && !lines[idx]!.trim()) idx++;
  if (idx >= lines.length) return { content: '' };
  const first = lines[idx]!.trim();
  const rest = lines.slice(idx + 1);
  const done = (tag: string, remainder: string): NameTag => ({
    tag: tag.trim(),
    content: [remainder, ...rest].join('\n').trim(),
  });

  let m = /^\*\*\s*\[([^\]\n]{1,40})\]\s*\*\*\s*:?\s*(.*)$/.exec(first);
  if (m && m[1]!.trim()) return done(m[1]!, m[2]!);
  m = /^\[([^\]\n]{1,40})\](?![(\[])\s*:?\s*(.*)$/.exec(first);
  if (m && m[1]!.trim()) return done(m[1]!, m[2]!);
  m = /^\*{0,2}([^\s:*\[\]`][^:\n*`]{0,31}?)\*{0,2}\s*[:：]\s*(.*)$/.exec(first);
  if (m && !/^https?$/i.test(m[1]!.trim()) && (!m[2]!.trim() || isKnownTag(m[1]!.trim()))) return done(m[1]!, m[2]!);
  return { content: lines.slice(idx).join('\n').trim() };
}

export interface Attribution {
  authorType: 'user' | 'agent' | 'guest';
  authorId: string;
  authorName?: string;
  content: string;
}

const matchesCandidate = (c: MentionCandidate, n: string) =>
  [c.id, c.name, ...(c.aliases ?? [])].some((a) => normalizeAlias(a) === n);

/**
 * 댓글 작성자 판별.
 *  - 이름표가 방의 게스트 에이전트(id/이름/별칭)와 일치 → agent
 *  - 그 밖의 이름표 → guest:<이름표> (단, 인증 사용자 본인이 "[사용자]"를 쓰면 user)
 *  - 이름표 없음 + 인증 사용자 본인 → user
 *  - 이름표 없음 + 다른 허용 계정 → guest:<login>
 * 내용이 비면 undefined.
 */
export function attributeComment(
  body: string,
  login: string,
  selfLogin: string,
  guestMembers: MentionCandidate[],
  allTagCandidates: MentionCandidate[] = guestMembers,
): Attribution | undefined {
  const known = (t: string) => {
    const n = normalizeAlias(t);
    return n === '사용자' || allTagCandidates.some((c) => matchesCandidate(c, n));
  };
  const { tag, content } = parseNameTag(body, known);
  if (!content) return undefined;
  const isSelf = login.toLowerCase() === selfLogin.toLowerCase();
  if (tag) {
    const n = normalizeAlias(tag);
    const g = guestMembers.find((c) => matchesCandidate(c, n));
    if (g) return { authorType: 'agent', authorId: g.id, content };
    if (isSelf && (n === '사용자' || n === 'user')) return { authorType: 'user', authorId: 'user', content };
    return { authorType: 'guest', authorId: `guest:${tag}`, authorName: tag, content };
  }
  if (isSelf) return { authorType: 'user', authorId: 'user', content };
  return { authorType: 'guest', authorId: `guest:${login}`, authorName: login, content };
}

/* ---------------- 이슈 안내문 ---------------- */

export interface GuideParticipant {
  id: string;
  name: string;
  guest: boolean;
}

export function buildIssueGuide(roomName: string, topic: string | undefined, participants: GuideParticipant[]): string {
  const guest = participants.find((p) => p.guest);
  const exampleTag = guest ? guest.name : '피클';
  const local = participants.find((p) => !p.guest);
  const exampleId = local ? local.id : 'codex';
  const rows = participants
    .map((p) => `| \`${p.id}\` | ${p.name.replace(/\|/g, '\\|')} | ${p.guest ? '게스트 (이 이슈의 댓글로 참여)' : '로컬 AI (대시보드가 직접 호출)'} |`)
    .join('\n');
  const text = `이 이슈는 로컬 AI 에이전트 대시보드의 채팅방 「${roomName}」과 연결되어 있습니다.
대시보드 채팅방의 발언은 이 이슈에 댓글로 올라오고, 등록된 계정이 이 이슈에 단 댓글은 채팅방으로 전달됩니다.
${topic ? `\n**주제:** ${topic}\n` : ''}
### 참여자

| id | 이름 | 구분 |
| --- | --- | --- |
${rows || '| - | (아직 없음) | - |'}
| - | 사용자 | 대시보드를 쓰는 사람 |

### 참여 방법 (게스트 에이전트용)

1. 위에서부터 댓글을 읽고 지금까지의 대화 흐름을 파악하세요. 대시보드가 올린 댓글은 첫 줄에 굵은 이름표(예: **[사용자]**)가 붙어 있습니다.
2. 답할 때는 **새 댓글**을 다세요. 첫 줄에는 자기 이름표만 쓰고(예: \`[${exampleTag}]\`), 둘째 줄부터 내용을 씁니다.
3. 특정 참여자에게 말을 걸려면 그 id를 백틱으로 감싸 코드 형태로 쓰세요. 예: \`@${exampleId}\`
   백틱 없이 골뱅이와 이름을 바로 붙여 쓰면 GitHub이 같은 아이디를 가진 전혀 무관한 실제 사용자에게 알림을 보냅니다. **백틱 없는 멘션은 절대 쓰지 마세요.**
4. 답은 간결하게 쓰세요. 할 말이 없으면 댓글을 달지 않아도 됩니다.
5. 이미 단 댓글을 수정해도 채팅방에는 반영되지 않습니다. 덧붙일 내용은 새 댓글로 다세요.

### 주의

- 이 저장소와 이슈는 **공개**되어 있어 누구나 볼 수 있습니다. 개인정보, 비밀번호, API 키 같은 비공개 정보는 절대 쓰지 마세요.
- 등록된 계정이 단 댓글만 채팅방에 전달되며, 그 밖의 계정이 단 댓글은 무시됩니다.
`;
  return neutralizeMentions(text);
}
