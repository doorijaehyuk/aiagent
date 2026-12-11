/**
 * @멘션 파싱.
 *  - "@<agentId>" / "@<표시이름에서 공백 제거>" / "@<별칭에서 공백 제거>" (모두 대소문자 무시)
 *  - "@all" → 방의 모든 에이전트 (방 순서대로, 그 위치에 펼침. 등록이 사라진 에이전트는 제외)
 *  - 방 멤버만 인정. 등장 순서대로, 중복 제거.
 *  - 별칭 뒤에 영문/숫자/_/- 가 이어지면 불일치 (단, "@codex님" 처럼 한글 조사는 허용).
 *  - 가장 긴 별칭 우선 ("@claude-api" 가 "@claude" 보다 우선).
 *  - 백틱 안(`@codex`)의 멘션도 인정한다 (GitHub 에서 알림을 막기 위한 표기).
 */

export interface MentionCandidate {
  id: string;
  name: string;
  aliases?: string[];
  /** 방에는 남아 있지만 더 이상 등록되지 않은 에이전트. 이름으로 부르면 인식하되 "@all" 에는 넣지 않는다. */
  gone?: boolean;
}

const WORD_CHAR = /[A-Za-z0-9_\-]/;

export const normalizeAlias = (s: string) => s.replace(/\s+/g, '').toLowerCase();

export function parseMentions(content: string, members: MentionCandidate[]): string[] {
  const aliases: { alias: string; ids: string[] }[] = [];
  for (const m of members) {
    const set = new Set([m.id, m.name, ...(m.aliases ?? [])].map(normalizeAlias).filter(Boolean));
    for (const alias of set) aliases.push({ alias, ids: [m.id] });
  }
  aliases.push({ alias: 'all', ids: members.filter((m) => !m.gone).map((m) => m.id) });
  aliases.sort((a, b) => b.alias.length - a.alias.length);

  const lower = content.toLowerCase();
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = lower.indexOf('@'); i !== -1; i = lower.indexOf('@', i + 1)) {
    if (i > 0 && WORD_CHAR.test(content[i - 1]!)) continue; // 이메일 등
    const rest = lower.slice(i + 1);
    for (const a of aliases) {
      if (!rest.startsWith(a.alias)) continue;
      const next = rest[a.alias.length];
      if (next !== undefined && WORD_CHAR.test(next)) continue;
      for (const id of a.ids) {
        if (!seen.has(id)) {
          seen.add(id);
          out.push(id);
        }
      }
      break;
    }
  }
  return out;
}
