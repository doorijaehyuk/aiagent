import { useState } from 'react';
import type { AgentInfo, UpdateAgentBody } from '../../../shared/protocol';
import { api, errorText } from '../lib/api';
import { useStore } from '../lib/store';
import { cx, GUEST_TIP, safeColor } from '../lib/util';
import { entryRunning, setupView, useSetup } from '../lib/setup';
import { CREDENTIAL_NOTE, ManualCommands, SetupButton, SetupStatusLine } from './Setup';
import { Avatar, GithubMark, Icon, KindBadge, Modal, Spinner, Switch } from './ui';

const CUSTOM = '__custom__';
const EFFORT_LABELS: Record<string, string> = { minimal: '최소', low: '낮음', medium: '중간', high: '높음', xhigh: '매우 높음', max: '최대' };
const effortLabel = (x: string) => (EFFORT_LABELS[x] ? `${EFFORT_LABELS[x]} (${x})` : x);

const SWATCHES = ['#10a37f', '#4285f4', '#d97757', '#0866ff', '#e0457b', '#8b5cf6', '#f59e0b', '#14b8a6', '#64748b'];

function ConnectionBlock({ agent }: { agent: AgentInfo }) {
  const v = setupView(agent)!;
  const s = agent.setup!;
  const entry = useSetup((st) => st.entries[agent.id]);
  const focus = useSetup((st) => st.focus);
  return (
    <div className="conn-block">
      <div className="conn-row">
        <span className="label">연결 상태</span>
        <SetupStatusLine agent={agent} />
        <span className="spacer" />
        {v.action && <SetupButton agent={agent} kind={v.action} size="sm" variant="primary" />}
        {!v.action && s.installed && s.auth === 'ok' && s.canLogin && <SetupButton agent={agent} kind="relogin" size="sm" variant="ghost" />}
        {!v.action && s.installed && s.auth === 'unknown' && s.canLogin && <SetupButton agent={agent} kind="login" size="sm" variant="ghost" />}
      </div>
      {s.authDetail && <div className="conn-detail">{s.authDetail}</div>}
      {v.blocked && agent.unavailableReason && <div className="conn-detail bad">{agent.unavailableReason}</div>}
      {v.blocked && !v.action && <div className="conn-detail">이 에이전트는 대시보드에서 {s.installed ? '로그인' : '설치'}할 수 없습니다. 아래 명령을 직접 실행하세요.</div>}
      {entryRunning(entry) && (
        <div className="conn-detail">
          <Spinner size={11} /> {entry!.kind === 'install' ? '설치' : '로그인'} 진행 중…{' '}
          <button type="button" className="link-btn" onClick={() => focus(agent.id)}>
            진행 상황 보기
          </button>
        </div>
      )}
      <p className="sp-note">{CREDENTIAL_NOTE}</p>
      <ManualCommands agent={agent} open={v.blocked && !v.action} />
    </div>
  );
}

export function AgentDialog({ agent, onClose }: { agent: AgentInfo; onClose: () => void }) {
  const toast = useStore((s) => s.toast);
  const upsertAgent = useStore((s) => s.upsertAgent);
  const setAgents = useStore((s) => s.setAgents);
  // 최신 가용성 표시는 스토어에서
  const live = useStore((s) => s.agents.find((a) => a.id === agent.id)) ?? agent;

  const [name, setName] = useState(agent.name);
  // 모델: '' = 기본값, CUSTOM = 직접 입력, 그 밖 = 고른 모델 이름
  const initialModel = agent.model && agent.model !== agent.defaultModel ? agent.model : '';
  const modelChoices = [...new Set([...(agent.modelOptions ?? []), ...(initialModel ? [initialModel] : [])])].filter(
    (m) => m !== agent.defaultModel,
  );
  const [modelChoice, setModelChoice] = useState(initialModel);
  const [customModel, setCustomModel] = useState('');
  const initialEffort = agent.effort && agent.effort !== agent.defaultEffort ? agent.effort : '';
  const [effort, setEffort] = useState(initialEffort);
  const [prompt, setPrompt] = useState(agent.systemPrompt ?? '');
  const [color, setColor] = useState(safeColor(agent.color));
  const [enabled, setEnabled] = useState(agent.enabled);
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const guest = agent.kind === 'guest';

  const save = async () => {
    if (!name.trim()) return;
    const body: UpdateAgentBody = {};
    if (name.trim() !== agent.name) body.name = name.trim();
    if (!guest) {
      const chosen = modelChoice === CUSTOM ? customModel.trim() : modelChoice;
      // 직접 입력을 골라 놓고 비워 두면 바꾸지 않는다. 빈 문자열 = 기본 모델로
      if (!(modelChoice === CUSTOM && !chosen) && chosen !== initialModel) body.model = chosen;
      if (agent.effortOptions?.length && effort !== initialEffort) body.effort = effort;
      if (prompt !== (agent.systemPrompt ?? '')) body.systemPrompt = prompt;
    }
    if (color.toLowerCase() !== (agent.color ?? '').toLowerCase()) body.color = color;
    if (enabled !== agent.enabled) body.enabled = enabled;
    if (Object.keys(body).length === 0) {
      onClose();
      return;
    }
    setSaving(true);
    setErr(null);
    try {
      upsertAgent(await api.updateAgent(agent.id, body));
      onClose();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setSaving(false);
    }
  };

  const refresh = async () => {
    setRefreshing(true);
    try {
      setAgents(await api.refreshAgents());
      toast('가용성을 다시 확인했습니다', 'info');
    } catch (e) {
      toast(`확인 실패: ${errorText(e)}`);
    } finally {
      setRefreshing(false);
    }
  };

  const preview: AgentInfo = { ...live, name: name || live.name, color };

  return (
    <Modal
      title={
        <span className="agent-title">
          <Avatar agent={preview} size={28} />
          에이전트 설정
        </span>
      }
      onClose={onClose}
      footer={
        <>
          <button className="btn ghost" onClick={() => void refresh()} disabled={refreshing}>
            {refreshing ? <Spinner size={12} /> : <Icon name="refresh" size={14} />} 가용성 다시 확인
          </button>
          <span className="spacer" />
          <button className="btn ghost" onClick={onClose}>
            취소
          </button>
          <button className="btn primary" onClick={() => void save()} disabled={saving || !name.trim()}>
            {saving && <Spinner size={12} />}
            저장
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
        <div className="agent-facts">
          <span className="fact">
            <span className="muted">ID</span> <code>@{live.id}</code>
          </span>
          <span className="fact">
            <span className="muted">제공자</span> {live.provider}
          </span>
          <KindBadge kind={live.kind} />
          <span className={cx('avail', live.available ? 'ok' : 'bad')}>
            <span className="state-dot" />
            {live.available ? '사용 가능' : '사용 불가'}
          </span>
        </div>
        {live.setup ? (
          <ConnectionBlock agent={live} />
        ) : (
          !live.available && live.unavailableReason && <div className="note warn">{live.unavailableReason}</div>
        )}

        <div className="field-row">
          <label className="field grow">
            <span className="label">표시 이름</span>
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={40} data-autofocus />
          </label>
          <div className="field">
            <span className="label">사용</span>
            <div className="switch-line">
              <Switch checked={enabled} onChange={setEnabled} label={enabled ? '켜짐' : '꺼짐'} />
              <span>{enabled ? '켜짐' : '꺼짐'}</span>
            </div>
          </div>
        </div>
        {guest ? (
          <div className="note gh-guest-note">
            <GithubMark size={14} /> {GUEST_TIP}. 방에 GitHub 이슈를 연동하면, 이 에이전트는 이슈 댓글로 대화에 참여합니다.
          </div>
        ) : (
          <>
            <div className="field-row">
              <label className="field grow">
                <span className="label">모델</span>
                <select value={modelChoice} onChange={(e) => setModelChoice(e.target.value)}>
                  <option value="">{agent.defaultModel ? `기본값 (${agent.defaultModel})` : '기본값 (CLI 설정을 따름)'}</option>
                  {modelChoices.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                  <option value={CUSTOM}>직접 입력…</option>
                </select>
              </label>
              {!!agent.effortOptions?.length && (
                <label className="field">
                  <span className="label">추론 강도</span>
                  <select value={effort} onChange={(e) => setEffort(e.target.value)}>
                    <option value="">{agent.defaultEffort ? `기본값 (${effortLabel(agent.defaultEffort)})` : '기본값 (CLI 설정을 따름)'}</option>
                    {agent.effortOptions
                      .filter((x) => x !== agent.defaultEffort)
                      .map((x) => (
                        <option key={x} value={x}>
                          {effortLabel(x)}
                        </option>
                      ))}
                  </select>
                </label>
              )}
            </div>
            {modelChoice === CUSTOM && (
              <label className="field">
                <input
                  value={customModel}
                  onChange={(e) => setCustomModel(e.target.value)}
                  placeholder="모델 이름을 정확히 입력 (예: CLI 의 모델 목록에 보이는 이름)"
                  spellCheck={false}
                  maxLength={200}
                  aria-label="모델 이름 직접 입력"
                />
                <small className="hint">CLI 가 이 이름을 받아들이지 않으면 응답할 때 오류가 납니다.</small>
              </label>
            )}
            <label className="field">
              <span className="label">역할 / 시스템 프롬프트</span>
              <textarea
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                rows={5}
                placeholder="예: 너는 꼼꼼한 코드 리뷰어야. 보안 문제를 먼저 지적해."
              />
            </label>
          </>
        )}
        <div className="field">
          <span className="label">색상</span>
          <div className="swatches">
            {SWATCHES.map((c) => (
              <button
                type="button"
                key={c}
                className={cx('swatch', c.toLowerCase() === color.toLowerCase() && 'on')}
                style={{ background: c }}
                onClick={() => setColor(c)}
                aria-label={c}
                title={c}
              />
            ))}
            <label className="swatch custom" title="직접 선택">
              <input type="color" value={color.length === 7 ? color : '#6366f1'} onChange={(e) => setColor(e.target.value)} />
            </label>
            <code className="muted">{color}</code>
          </div>
        </div>
        {err && <div className="form-error">{err}</div>}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}
