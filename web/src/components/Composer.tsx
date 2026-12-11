import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { AgentInfo, Room } from '../../../shared/protocol';
import { api, errorText } from '../lib/api';
import { useStore } from '../lib/store';
import { cx, GUEST_TIP, isReady, safeColor } from '../lib/util';
import { Avatar, Icon } from './ui';

interface Option {
  id: string;
  name: string;
  agent?: AgentInfo;
}

const drafts = new Map<string, string>();

/** 커서 앞의 "@검색어" 토큰 */
function mentionQuery(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const m = /(^|[^\w@])@([\w-]*)$/.exec(before);
  if (!m) return null;
  return { start: caret - m[2].length - 1, query: m[2] };
}

export function Composer({ room, agents }: { room: Room; agents: Map<string, AgentInfo> }) {
  const toast = useStore((s) => s.toast);
  const upsertMsg = useStore((s) => s.applyEvent);
  const [text, setText] = useState(() => drafts.get(room.id) ?? '');
  const [sending, setSending] = useState(false);
  const [menu, setMenu] = useState<{ start: number; query: string } | null>(null);
  const [active, setActive] = useState(0);
  const ta = useRef<HTMLTextAreaElement>(null);

  // 방 전환 시 초안 복원
  useEffect(() => {
    setText(drafts.get(room.id) ?? '');
    setMenu(null);
    ta.current?.focus();
  }, [room.id]);
  useEffect(() => {
    drafts.set(room.id, text);
  }, [room.id, text]);

  // 높이 자동 조절 + 멘션 삽입 후 커서 위치 복원
  const pendingCaret = useRef<number | null>(null);
  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    if (pendingCaret.current !== null) {
      const pos = pendingCaret.current;
      pendingCaret.current = null;
      el.focus();
      el.setSelectionRange(pos, pos);
    }
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [text]);

  const roomAgents: Option[] = useMemo(
    () =>
      room.agentIds
        // 더 이상 등록되지 않은 에이전트(옛 방에 남은 id)는 멘션 후보에서 뺀다. 목록을 아직 못 받았으면 그대로 둔다.
        .filter((id) => agents.size === 0 || agents.has(id.toLowerCase()))
        .map((id) => ({ id, name: agents.get(id.toLowerCase())?.name ?? id, agent: agents.get(id.toLowerCase()) })),
    [room.agentIds, agents],
  );

  const options: Option[] = useMemo(() => {
    if (!menu) return [];
    const q = menu.query.toLowerCase();
    const all: Option[] = [...roomAgents, { id: 'all', name: '모두' }];
    return all.filter((o) => !q || o.id.toLowerCase().startsWith(q) || o.name.toLowerCase().includes(q));
  }, [menu, roomAgents]);

  useEffect(() => {
    setActive(0);
  }, [menu?.query, menu?.start]);

  const updateMenu = (value: string, caret: number) => {
    setMenu(mentionQuery(value, caret));
  };

  const insertMention = (id: string, replace?: { start: number; end: number }) => {
    const el = ta.current;
    const caret = el?.selectionStart ?? text.length;
    let start = replace?.start ?? caret;
    const end = replace?.end ?? (el?.selectionEnd ?? caret);
    let prefix = text.slice(0, start);
    if (!replace && prefix && !/\s$/.test(prefix)) prefix += ' ';
    start = prefix.length;
    const ins = `@${id} `;
    const next = prefix + ins + text.slice(end).replace(/^ /, '');
    setText(next);
    setMenu(null);
    pendingCaret.current = start + ins.length;
    el?.focus();
  };

  const pick = (o: Option) => {
    if (!menu) return;
    insertMention(o.id, { start: menu.start, end: menu.start + 1 + menu.query.length });
  };

  const send = async () => {
    const content = text.trim();
    if (!content || sending) return;
    setSending(true);
    try {
      const msg = await api.send(room.id, { content });
      // WS가 늦게 와도 바로 보이도록 (중복은 id로 병합됨)
      upsertMsg({ type: 'message.created', message: msg });
      setText('');
      drafts.delete(room.id);
      setMenu(null);
    } catch (e) {
      toast(`전송 실패: ${errorText(e)}`);
    } finally {
      setSending(false);
      ta.current?.focus();
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // 한글 등 IME 조합 중에는 Enter/화살표를 가로채지 않는다
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (menu && options.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActive((i) => (i + 1) % options.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActive((i) => (i - 1 + options.length) % options.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        pick(options[Math.min(active, options.length - 1)]);
        return;
      }
    }
    if (menu && e.key === 'Escape') {
      e.preventDefault();
      setMenu(null);
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void send();
    }
  };

  const noAgents = room.agentIds.length === 0;
  const placeholder = noAgents
    ? '방 설정에서 AI를 추가하세요'
    : room.mode === 'auto'
      ? '메시지를 입력하면 AI들이 차례로 토론합니다 (Enter 전송, Shift+Enter 줄바꿈)'
      : '@로 AI를 멘션해 질문하세요 (Enter 전송, Shift+Enter 줄바꿈)';

  return (
    <div className="composer">
      {roomAgents.length > 0 && (
        <div className="chip-row" aria-label="멘션 넣기">
          {roomAgents.map((o) => (
            <button
              key={o.id}
              className={cx('agent-chip', !isReady(o.agent) && 'dim', o.agent?.kind === 'guest' && 'guest')}
              style={{ ['--ac' as string]: safeColor(o.agent?.color) }}
              title={
                !o.agent
                  ? `알 수 없는 에이전트 (${o.id})`
                  : !o.agent.available
                    ? `사용 불가: ${o.agent.unavailableReason ?? ''}`
                    : !o.agent.enabled
                      ? '꺼져 있음'
                      : o.agent.kind === 'guest'
                        ? `@${o.id} 멘션 넣기 · 게스트: ${GUEST_TIP}`
                        : `@${o.id} 멘션 넣기`
              }
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => insertMention(o.id)}
            >
              <span className="dot" />@{o.id}
            </button>
          ))}
          {roomAgents.length > 1 && (
            <button className="agent-chip all" onMouseDown={(e) => e.preventDefault()} onClick={() => insertMention('all')} title="방의 모든 AI 멘션">
              @all
            </button>
          )}
        </div>
      )}
      <div className={cx('composer-box', sending && 'sending')}>
        {menu && options.length > 0 && (
          <div className="mention-menu" role="listbox">
            {options.map((o, i) => (
              <div
                key={o.id}
                role="option"
                aria-selected={i === active}
                className={cx('mention-opt', i === active && 'active')}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pick(o);
                }}
                onMouseEnter={() => setActive(i)}
              >
                {o.agent ? (
                  <Avatar agent={o.agent} size={22} />
                ) : (
                  <span className="avatar all" style={{ width: 22, height: 22 }}>
                    <Icon name="at" size={13} />
                  </span>
                )}
                <span className="mo-name">{o.id === 'all' ? '모든 AI' : o.name}</span>
                <span className="mo-id">@{o.id}</span>
                {o.agent?.kind === 'guest' && (
                  <span className="badge k-guest" title={GUEST_TIP}>
                    게스트
                  </span>
                )}
                {o.agent && !isReady(o.agent) && (
                  <span className="mo-state">{o.agent.available ? '꺼짐' : '사용 불가'}</span>
                )}
              </div>
            ))}
          </div>
        )}
        <textarea
          ref={ta}
          rows={1}
          value={text}
          placeholder={placeholder}
          onChange={(e) => {
            setText(e.target.value);
            updateMenu(e.target.value, e.target.selectionStart);
          }}
          onKeyDown={onKeyDown}
          onKeyUp={(e) => {
            if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) {
              updateMenu(e.currentTarget.value, e.currentTarget.selectionStart);
            }
          }}
          onClick={(e) => updateMenu(e.currentTarget.value, e.currentTarget.selectionStart)}
          onBlur={() => setTimeout(() => setMenu(null), 100)}
        />
        <button className="send-btn" onClick={() => void send()} disabled={!text.trim() || sending} title="보내기 (Enter)" aria-label="보내기">
          <Icon name="send" size={18} />
        </button>
      </div>
    </div>
  );
}
