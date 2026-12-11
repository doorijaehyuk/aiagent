import type {
  AgentInfo,
  ApiError,
  CreateRoomBody,
  GithubStatus,
  LinkGithubBody,
  Message,
  Room,
  RoomRunState,
  SendMessageBody,
  SetupJob,
  SetupLaunchResult,
  UpdateAgentBody,
  UpdateRoomBody,
  VersionInfo,
} from '../../../shared/protocol';

export type SetupMode = 'background' | 'terminal';

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new HttpError(0, '서버에 연결할 수 없습니다');
  }
  const text = await res.text();
  let data: unknown = undefined;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = undefined;
    }
  }
  if (!res.ok) {
    const msg = (data as ApiError | undefined)?.error || `요청 실패 (HTTP ${res.status})`;
    throw new HttpError(res.status, msg);
  }
  return data as T;
}

const enc = encodeURIComponent;

export const api = {
  agents: () => request<AgentInfo[]>('GET', '/agents'),
  updateAgent: (id: string, body: UpdateAgentBody) => request<AgentInfo>('PATCH', `/agents/${enc(id)}`, body),
  refreshAgents: () => request<AgentInfo[]>('POST', '/agents/refresh'),
  loginAgent: (id: string, mode: SetupMode = 'background') =>
    request<SetupLaunchResult>('POST', `/agents/${enc(id)}/login`, { mode }),
  installAgent: (id: string, mode: SetupMode = 'background') =>
    request<SetupLaunchResult>('POST', `/agents/${enc(id)}/install`, { mode }),
  setupJob: (id: string) => request<SetupJob | null>('GET', `/agents/${enc(id)}/setup-job`),
  cancelSetupJob: (id: string) => request<SetupJob | null>('POST', `/agents/${enc(id)}/setup-job/cancel`),
  rooms: () => request<Room[]>('GET', '/rooms'),
  createRoom: (body: CreateRoomBody) => request<Room>('POST', '/rooms', body),
  updateRoom: (id: string, body: UpdateRoomBody) => request<Room>('PATCH', `/rooms/${enc(id)}`, body),
  deleteRoom: (id: string) => request<{ ok: true }>('DELETE', `/rooms/${enc(id)}`),
  messages: (id: string) => request<Message[]>('GET', `/rooms/${enc(id)}/messages`),
  send: (id: string, body: SendMessageBody) => request<Message>('POST', `/rooms/${enc(id)}/messages`, body),
  stop: (id: string) => request<RoomRunState>('POST', `/rooms/${enc(id)}/stop`),
  cont: (id: string) => request<RoomRunState>('POST', `/rooms/${enc(id)}/continue`),
  state: (id: string) => request<RoomRunState>('GET', `/rooms/${enc(id)}/state`),
  version: () => request<VersionInfo>('GET', '/version'),
  githubStatus: () => request<GithubStatus>('GET', '/github/status'),
  linkGithub: (id: string, body: LinkGithubBody) => request<Room>('POST', `/rooms/${enc(id)}/github/link`, body),
  unlinkGithub: (id: string) => request<Room>('DELETE', `/rooms/${enc(id)}/github/link`),
  syncGithub: (id: string) => request<{ imported: number }>('POST', `/rooms/${enc(id)}/github/sync`),
};

export function errorText(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}
