import { memo } from 'react';
import type { AgentInfo, Message } from '../../../shared/protocol';
import { cx, fmtFull, fmtTime, GUEST_COLOR, GUEST_TIP, safeColor } from '../lib/util';
import { Markdown } from './Markdown';
import { Avatar, GithubMark } from './ui';

function GhLink({ m }: { m: Message }) {
  if (m.source !== 'github') return null;
  if (!m.externalUrl) {
    return (
      <span className="gh-link" title="GitHub 댓글에서 가져온 메시지">
        <GithubMark size={12} />
      </span>
    );
  }
  return (
    <a className="gh-link" href={m.externalUrl} target="_blank" rel="noopener noreferrer" title="GitHub 댓글 열기">
      <GithubMark size={12} />
    </a>
  );
}

function StatusTags({ m }: { m: Message }) {
  if (m.status === 'cancelled') return <span className="tag muted">중단됨</span>;
  if (m.status === 'error') return <span className="tag danger">오류</span>;
  return null;
}

export const MessageItem = memo(function MessageItem({
  m,
  agents,
  grouped,
}: {
  m: Message;
  agents: Map<string, AgentInfo>;
  /** 직전 메시지와 같은 작성자라 머리(아바타/이름)를 생략 */
  grouped: boolean;
}) {
  if (m.authorType === 'system') {
    return (
      <div className="msg-system" title={fmtFull(m.createdAt)}>
        <span className={cx('msg-system-pill', m.status === 'error' && 'danger')}>
          {m.content || m.error}
          {m.status === 'error' && m.error && m.content ? ` — ${m.error}` : ''}
        </span>
      </div>
    );
  }

  const streaming = m.status === 'streaming';
  const body = (
    <>
      {m.content ? (
        <Markdown text={m.content} agents={agents} />
      ) : streaming ? (
        <span className="typing-dots" aria-label="입력 중">
          <i />
          <i />
          <i />
        </span>
      ) : m.status === 'done' || m.status === 'cancelled' ? (
        <span className="empty-content">{m.status === 'done' ? '(빈 응답)' : '(응답 전에 중단됨)'}</span>
      ) : null}
      {m.status === 'error' && (
        <div className="msg-error">
          <strong>오류</strong> {m.error || '알 수 없는 오류가 발생했습니다.'}
        </div>
      )}
    </>
  );

  if (m.authorType === 'user') {
    return (
      <div className={cx('msg-row user', grouped && 'grouped')}>
        <div className="msg-col">
          <div className={cx('bubble user', streaming && 'streaming', m.status === 'error' && 'is-error')}>{body}</div>
          <div className="msg-meta">
            <StatusTags m={m} />
            <GhLink m={m} />
            <time title={fmtFull(m.createdAt)}>{fmtTime(m.createdAt)}</time>
          </div>
        </div>
      </div>
    );
  }

  const guestMsg = m.authorType === 'guest';
  const a = guestMsg ? undefined : agents.get(m.authorId.toLowerCase());
  const guestName = m.authorName || m.authorId.replace(/^guest:/, '') || '게스트';
  const avatarAgent: AgentInfo | undefined = guestMsg
    ? { id: m.authorId, name: guestName, provider: 'github', kind: 'guest', color: GUEST_COLOR, available: true, enabled: true }
    : a;
  const color = guestMsg ? GUEST_COLOR : safeColor(a?.color, GUEST_COLOR);
  const isGuestAgent = guestMsg || a?.kind === 'guest';
  return (
    <div className={cx('msg-row agent', grouped && 'grouped', guestMsg && 'guest')} style={{ ['--ac' as string]: color }}>
      <div className="msg-avatar">{!grouped && <Avatar agent={avatarAgent} id={m.authorId} size={34} />}</div>
      <div className="msg-col">
        {!grouped && (
          <div className="msg-author">
            <span className="msg-name">{guestMsg ? guestName : (a?.name ?? m.authorName ?? m.authorId)}</span>
            {isGuestAgent && (
              <span className="tag guest" title={GUEST_TIP}>
                게스트
              </span>
            )}
            {!isGuestAgent && a?.model && <span className="msg-model">{a.model}</span>}
          </div>
        )}
        <div
          className={cx(
            'bubble agent',
            streaming && 'streaming',
            m.status === 'error' && 'is-error',
            m.status === 'cancelled' && 'is-cancelled',
          )}
        >
          {body}
        </div>
        <div className="msg-meta">
          <time title={fmtFull(m.createdAt)}>{fmtTime(m.createdAt)}</time>
          <GhLink m={m} />
          {streaming && <span className="tag live">응답 중</span>}
          <StatusTags m={m} />
        </div>
      </div>
    </div>
  );
});
