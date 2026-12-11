import { useEffect, useState } from 'react';
import type { AgentInfo, Room, RoomMode } from '../../../shared/protocol';
import { api, errorText } from '../lib/api';
import { useStore } from '../lib/store';
import { cx } from '../lib/util';
import { GithubSection } from './GithubSection';
import { Avatar, Confirm, Icon, KindBadge, Modal, Spinner, Switch } from './ui';

export function RoomDialog({
  room,
  agents,
  onClose,
  onCreated,
  section,
}: {
  /** 없으면 새 방 만들기 */
  room?: Room;
  agents: AgentInfo[];
  onClose: () => void;
  onCreated?: (r: Room) => void;
  /** 열릴 때 스크롤할 섹션 */
  section?: 'github';
}) {
  const toast = useStore((s) => s.toast);
  const upsertRoom = useStore((s) => s.upsertRoom);
  const removeRoom = useStore((s) => s.removeRoom);
  const editing = !!room;

  const [name, setName] = useState(room?.name ?? '');
  const [topic, setTopic] = useState(room?.topic ?? '');
  const [devRepo, setDevRepo] = useState(room?.devRepo ?? '');
  const [devMode, setDevMode] = useState(room?.devMode ?? false);
  const [mode, setMode] = useState<RoomMode>(room?.mode ?? 'manual');
  const [maxTurns, setMaxTurns] = useState<string>(String(room?.maxAutoTurns ?? 8));
  const [selected, setSelected] = useState<string[]>(
    () => room?.agentIds ?? agents.filter((a) => a.available && a.enabled && a.kind !== 'guest').map((a) => a.id),
  );
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (section !== 'github') return;
    const t = setTimeout(() => document.getElementById('github-section')?.scrollIntoView({ block: 'start', behavior: 'smooth' }), 60);
    return () => clearTimeout(t);
  }, [section]);

  const byId = new Map(agents.map((a) => [a.id, a]));
  const unselected = agents.filter((a) => !selected.includes(a.id));
  const turnsNum = Number(maxTurns);
  const turnsValid = Number.isInteger(turnsNum) && turnsNum >= 1 && turnsNum <= 100;
  const valid = name.trim().length > 0 && turnsValid;

  const move = (i: number, d: -1 | 1) => {
    const j = i + d;
    if (j < 0 || j >= selected.length) return;
    const next = selected.slice();
    [next[i], next[j]] = [next[j], next[i]];
    setSelected(next);
  };

  const save = async () => {
    if (!valid || saving) return;
    setSaving(true);
    setErr(null);
    const body = {
      name: name.trim(),
      topic: topic.trim() || undefined,
      mode,
      agentIds: selected,
      maxAutoTurns: turnsNum,
      devMode,
      devRepo: devRepo.trim(),
    };
    try {
      if (room) {
        upsertRoom(await api.updateRoom(room.id, { ...body, topic: topic.trim() }));
      } else {
        const r = await api.createRoom(body);
        upsertRoom(r);
        onCreated?.(r);
      }
      onClose();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setSaving(false);
    }
  };

  const doDelete = async () => {
    if (!room) return;
    try {
      await api.deleteRoom(room.id);
      removeRoom(room.id);
      onClose();
    } catch (e) {
      setConfirmDelete(false);
      toast(`삭제 실패: ${errorText(e)}`);
    }
  };

  return (
    <>
      <Modal
        title={editing ? '채팅방 설정' : '새 채팅방'}
        onClose={onClose}
        footer={
          <>
            {editing && (
              <button className="btn ghost danger-text" onClick={() => setConfirmDelete(true)}>
                <Icon name="trash" size={14} /> 방 삭제
              </button>
            )}
            <span className="spacer" />
            <button className="btn ghost" onClick={onClose}>
              취소
            </button>
            <button className="btn primary" onClick={() => void save()} disabled={!valid || saving}>
              {saving && <Spinner size={12} />}
              {editing ? '저장' : '만들기'}
            </button>
          </>
        }
      >
        <form
          className="form"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <label className="field">
            <span className="label">이름</span>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="예: 아키텍처 회의" maxLength={80} data-autofocus />
          </label>
          <label className="field">
            <span className="label">
              주제 <span className="muted">(선택)</span>
            </span>
            <input value={topic} onChange={(e) => setTopic(e.target.value)} placeholder="AI들에게 공유할 대화 주제나 맥락" maxLength={300} />
          </label>

          <div className="field">
            <span className="label">개발 모드</span>
            <div className="switch-line">
              <Switch checked={devMode} onChange={setDevMode} label={devMode ? '개발 모드 켜짐' : '개발 모드 꺼짐'} />
              <span>{devMode ? '켜짐 — AI들이 파일을 고치고 명령을 실행합니다' : '꺼짐 — AI들이 대화만 합니다'}</span>
            </div>
            {devMode && (
              <small className="hint">
                이 방에서 대화할 수 있는 사람은 AI를 통해 서버 PC에서 명령을 실행시킬 수 있습니다. 필요한 방에서만 켜세요.
              </small>
            )}
          </div>

          {devMode && (
            <label className="field">
              <span className="label">
                개발 저장소 <span className="muted">(선택)</span>
              </span>
              <input
                value={devRepo}
                onChange={(e) => setDevRepo(e.target.value)}
                placeholder="owner/name 또는 https://github.com/owner/name"
                spellCheck={false}
                autoCapitalize="off"
                maxLength={300}
              />
              <small className="hint">
                적어 두면 서버가 이 GitHub 저장소를 받아 오고, AI들이 그 안에서 작업합니다. 비워 두면 이 방 전용 빈 폴더에서 작업합니다. 비공개
                저장소는 서버 PC에 GitHub 로그인이 되어 있어야 합니다.
              </small>
            </label>
          )}

          <div className="field">
            <span className="label">
              참여 AI <span className="muted">— 순서 = 자동 모드 발언 순서</span>
            </span>
            {selected.length === 0 ? (
              <div className="picker-empty">아래에서 참여할 AI를 추가하세요.</div>
            ) : (
              <ol className="picker">
                {selected.map((id, i) => {
                  const a = byId.get(id);
                  return (
                    <li key={id} className="picker-row">
                      <span className="picker-num">{i + 1}</span>
                      <Avatar agent={a} id={id} size={24} />
                      <span className="picker-name">
                        {a?.name ?? id} <span className="muted">@{id}</span>
                      </span>
                      {a?.kind === 'guest' && <KindBadge kind="guest" />}
                      {!a && agents.length > 0 && (
                        <span className="tag warn" title="더 이상 등록되어 있지 않은 에이전트입니다. 이 방에서 응답하지 않으니 빼도 됩니다.">
                          제거됨
                        </span>
                      )}
                      {a && !a.available && (
                        <span className="tag warn" title={a.unavailableReason}>
                          사용 불가
                        </span>
                      )}
                      {a && a.available && !a.enabled && <span className="tag muted">꺼짐</span>}
                      <span className="picker-actions">
                        <button type="button" className="icon-btn sm" onClick={() => move(i, -1)} disabled={i === 0} title="위로" aria-label="위로">
                          <Icon name="up" size={14} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn sm"
                          onClick={() => move(i, 1)}
                          disabled={i === selected.length - 1}
                          title="아래로"
                          aria-label="아래로"
                        >
                          <Icon name="down" size={14} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn sm"
                          onClick={() => setSelected(selected.filter((x) => x !== id))}
                          title="빼기"
                          aria-label="빼기"
                        >
                          <Icon name="x" size={14} />
                        </button>
                      </span>
                    </li>
                  );
                })}
              </ol>
            )}
            {unselected.length > 0 && (
              <div className="add-list">
                {unselected.map((a) => (
                  <button
                    type="button"
                    key={a.id}
                    className={cx('add-chip', !a.available && 'dim')}
                    onClick={() => setSelected([...selected, a.id])}
                    title={a.available ? `${a.name} 추가` : `사용 불가: ${a.unavailableReason ?? ''}`}
                  >
                    <Icon name="plus" size={12} />
                    <span className="dot" style={{ background: a.color }} />
                    {a.name}
                    <KindBadge kind={a.kind} />
                  </button>
                ))}
              </div>
            )}
            {agents.length === 0 && <div className="picker-empty">등록된 AI가 없습니다.</div>}
          </div>

          <div className="field-row">
            <div className="field grow">
              <span className="label">모드</span>
              <div className="seg">
                <button type="button" className={cx(mode === 'manual' && 'on')} onClick={() => setMode('manual')}>
                  <b>수동</b>
                  <small>@멘션한 AI만 응답</small>
                </button>
                <button type="button" className={cx(mode === 'auto' && 'on')} onClick={() => setMode('auto')}>
                  <b>자동</b>
                  <small>AI들이 차례로 토론</small>
                </button>
              </div>
            </div>
            <label className="field turns-field">
              <span className="label">최대 턴</span>
              <input
                type="number"
                min={1}
                max={100}
                value={maxTurns}
                onChange={(e) => setMaxTurns(e.target.value)}
                className={cx(!turnsValid && 'invalid')}
              />
              <small className={cx('hint', !turnsValid && 'danger-text')}>1–100, 메시지 1개당</small>
            </label>
          </div>
          {err && <div className="form-error">{err}</div>}
          <button type="submit" hidden />
        </form>
        {room ? (
          <GithubSection room={room} agents={agents} />
        ) : (
          selected.some((id) => byId.get(id)?.kind === 'guest') && (
            <p className="note gh-create-note">
              게스트는 GitHub 이슈로 참여합니다. 방을 만든 뒤 <b>방 설정 → GitHub 연동</b>을 켜세요.
            </p>
          )
        )}
      </Modal>
      {confirmDelete && room && (
        <Confirm
          title="채팅방 삭제"
          body={
            <>
              <b>{room.name}</b> 방과 모든 메시지가 삭제됩니다. 되돌릴 수 없습니다.
            </>
          }
          confirmLabel="삭제"
          danger
          onCancel={() => setConfirmDelete(false)}
          onConfirm={() => void doDelete()}
        />
      )}
    </>
  );
}
