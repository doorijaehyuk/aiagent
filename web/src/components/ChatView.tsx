import type { AgentInfo, Room } from '../../../shared/protocol';
import { useStore } from '../lib/store';
import { isGuest } from '../lib/util';
import { Composer } from './Composer';
import { MessageList } from './MessageList';
import { RoomHeader } from './RoomHeader';
import { GithubMark } from './ui';
import { RoomSetupNotices } from './Setup';

export function ChatView({
  room,
  agents,
  onEdit,
  onToggleSidebar,
}: {
  room: Room;
  agents: Map<string, AgentInfo>;
  onEdit: (section?: 'github') => void;
  onToggleSidebar: () => void;
}) {
  const messages = useStore((s) => s.messages[room.id]);
  const loading = useStore((s) => !!s.loadingRooms[room.id]);
  const run = useStore((s) => s.runStates[room.id]);
  const members = room.agentIds.map((id) => agents.get(id.toLowerCase())).filter((a): a is AgentInfo => !!a);
  const hasGuests = members.some(isGuest);
  return (
    <section className="chat">
      <RoomHeader room={room} run={run} agents={agents} onEdit={onEdit} onToggleSidebar={onToggleSidebar} />
      <MessageList key={room.id} room={room} messages={messages} loading={loading} agents={agents} run={run} />
      <div className="notice-stack">
        <RoomSetupNotices agents={members} />
        {hasGuests && !room.github && (
          <div className="room-notice">
            <GithubMark size={14} />
            <span>게스트가 참여하려면 GitHub 연동을 켜세요.</span>
            <button className="btn soft xs" onClick={() => onEdit('github')}>
              GitHub 연동 설정
            </button>
          </div>
        )}
      </div>
      <Composer room={room} agents={agents} />
    </section>
  );
}
