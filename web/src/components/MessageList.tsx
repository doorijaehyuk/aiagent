import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { AgentInfo, Message, Room, RoomRunState } from '../../../shared/protocol';
import { dayKey, fmtDay, GUEST_COLOR, safeColor } from '../lib/util';
import { MessageItem } from './MessageItem';
import { Avatar, Icon, Spinner } from './ui';

const NEAR_BOTTOM_PX = 120;
const GROUP_MS = 5 * 60 * 1000;

export function MessageList({
  room,
  messages,
  loading,
  agents,
  run,
}: {
  room: Room;
  messages: Message[] | undefined;
  loading: boolean;
  agents: Map<string, AgentInfo>;
  run: RoomRunState | undefined;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const nearBottom = useRef(true);
  const [showPill, setShowPill] = useState(false);
  const list = messages ?? [];
  const last = list[list.length - 1];
  // room.state가 activeAgentId를 알린 뒤 message.created가 오기 전까지는 "입력 중"
  const activeId = run?.running ? run.activeAgentId : undefined;
  const typingId =
    activeId && !(last && last.authorType === 'agent' && last.authorId.toLowerCase() === activeId.toLowerCase())
      ? activeId
      : undefined;
  // 새 메시지 또는 스트리밍 조각이 붙을 때마다 바뀌는 서명
  const sig = `${list.length}:${last?.id ?? ''}:${last?.content.length ?? 0}:${last?.status ?? ''}:${typingId ?? ''}`;

  const scrollToBottom = (smooth: boolean) => {
    const el = ref.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
    nearBottom.current = true;
    setShowPill(false);
  };

  // 방이 바뀌면 맨 아래로
  useLayoutEffect(() => {
    nearBottom.current = true;
    setShowPill(false);
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [room.id]);

  const prevSig = useRef(sig);
  useLayoutEffect(() => {
    if (prevSig.current === sig) return;
    prevSig.current = sig;
    const el = ref.current;
    if (!el) return;
    // 내가 보낸 메시지는 항상 따라간다
    if (nearBottom.current || last?.authorType === 'user') {
      el.scrollTop = el.scrollHeight;
      nearBottom.current = true;
    } else {
      setShowPill(true);
    }
  }, [sig, last?.authorType]);

  // 이미지·코드블록 등으로 높이가 바뀔 때도 바닥 고정 유지
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const inner = el.firstElementChild;
    if (!inner) return;
    const ro = new ResizeObserver(() => {
      if (nearBottom.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(inner);
    return () => ro.disconnect();
  }, []);

  const onScroll = () => {
    const el = ref.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
    nearBottom.current = near;
    if (near) setShowPill(false);
  };

  return (
    <div className="msg-list-wrap">
      <div className="msg-list" ref={ref} onScroll={onScroll}>
        <div className="msg-list-inner">
          {loading && list.length === 0 && (
            <div className="center-note">
              <Spinner /> 메시지를 불러오는 중…
            </div>
          )}
          {list.map((m, i) => {
            const prev = list[i - 1];
            const newDay = !prev || dayKey(prev.createdAt) !== dayKey(m.createdAt);
            const grouped =
              !!prev &&
              !newDay &&
              m.authorType !== 'system' &&
              prev.authorType === m.authorType &&
              prev.authorId === m.authorId &&
              m.createdAt - prev.createdAt < GROUP_MS;
            return (
              <Fragment key={m.id}>
                {newDay && (
                  <div className="day-sep">
                    <span>{fmtDay(m.createdAt)}</span>
                  </div>
                )}
                <MessageItem m={m} agents={agents} grouped={grouped} />
              </Fragment>
            );
          })}
          {typingId && <TypingRow agent={agents.get(typingId.toLowerCase())} id={typingId} />}
          {!loading && !typingId && list.every((m) => m.authorType === 'system') && <EmptyRoomHint room={room} />}
        </div>
      </div>
      {showPill && (
        <button className="new-pill" onClick={() => scrollToBottom(true)}>
          새 메시지 <Icon name="down" size={14} />
        </button>
      )}
    </div>
  );
}

function TypingRow({ agent, id }: { agent?: AgentInfo; id: string }) {
  return (
    <div className="msg-row agent typing-row" style={{ ['--ac' as string]: safeColor(agent?.color, GUEST_COLOR) }}>
      <div className="msg-avatar">
        <Avatar agent={agent} id={id} size={34} />
      </div>
      <div className="msg-col">
        <div className="msg-author">
          <span className="msg-name">{agent?.name ?? id}</span>
          <span className="msg-model">입력 중…</span>
        </div>
        <div className="bubble agent streaming">
          <span className="typing-dots" aria-label="입력 중">
            <i />
            <i />
            <i />
          </span>
        </div>
      </div>
    </div>
  );
}

function EmptyRoomHint({ room }: { room: Room }) {
  return (
    <div className="empty-room">
      <div className="empty-icon">
        <Icon name="chat" size={28} />
      </div>
      <h3>대화를 시작해 보세요</h3>
      <ul>
        <li>
          <span className="mention static">@codex</span> 처럼 <b>@멘션</b>하면 그 AI가 답합니다.{' '}
          <span className="mention static">@all</span> 은 방의 모든 AI를 부릅니다.
        </li>
        <li>
          <b>수동 모드</b>에서는 멘션한 AI만 응답하고, AI가 다른 AI를 멘션하면 이어서 대답합니다.
        </li>
        <li>
          <b>자동 모드</b>에서는 메시지를 보내면 참여한 AI들이 정해진 순서대로 최대 {room.maxAutoTurns}턴까지 토론합니다.
        </li>
      </ul>
      {room.agentIds.length === 0 && <p className="warn-note">이 방에는 아직 참여 중인 AI가 없습니다. 방 설정에서 추가하세요.</p>}
    </div>
  );
}
