/**
 * WebSocket 클라이언트 집합 + 브로드캐스트.
 */
import type { ServerEvent } from '../../shared/protocol';

interface Sock {
  readyState: number;
  send(data: string): void;
}

const OPEN = 1;

export class Hub {
  private clients = new Set<Sock>();

  add(s: Sock) {
    this.clients.add(s);
  }

  remove(s: Sock) {
    this.clients.delete(s);
  }

  get size() {
    return this.clients.size;
  }

  send(s: Sock, ev: ServerEvent) {
    if (s.readyState !== OPEN) return;
    try {
      s.send(JSON.stringify(ev));
    } catch {
      /* 끊긴 소켓 */
    }
  }

  broadcast(ev: ServerEvent) {
    const data = JSON.stringify(ev);
    for (const s of this.clients) {
      if (s.readyState !== OPEN) continue;
      try {
        s.send(data);
      } catch {
        /* ignore */
      }
    }
  }
}
