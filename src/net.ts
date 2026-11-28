/** Talks to the BellCounter Durable Object: the shared room, over a WebSocket (HTTP fallback). */
export class Net {
  private ws: WebSocket | null = null;
  private retry = 0;
  /** this visitor's session id, assigned by the room */
  id = '';
  /** `from` is the session id of whoever rang (absent for the initial count) */
  onCount: (n: number, from?: string) => void = () => {};

  async start() {
    try {
      const r = await fetch('/api/count', { cache: 'no-store' });
      const j = (await r.json()) as { c: number };
      this.onCount(j.c);
    } catch {
      /* offline: stay at zero */
    }
    this.connect();
  }

  private connect() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws`);
    this.ws = ws;
    ws.onmessage = (e) => {
      try {
        const m = JSON.parse(e.data) as { c: number; id?: string; from?: string };
        if (m.id) this.id = m.id;
        this.onCount(m.c, m.from);
      } catch {
        /* ignore */
      }
    };
    ws.onopen = () => (this.retry = 0);
    ws.onclose = () => {
      this.ws = null;
      setTimeout(() => this.connect(), Math.min(10000, 500 * 2 ** this.retry++));
    };
    ws.onerror = () => ws.close();
  }

  ring() {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send('r');
    } else {
      fetch('/api/ring', { method: 'POST' })
        .then((r) => r.json() as Promise<{ c: number }>)
        .then((j) => this.onCount(j.c, 'http'))
        .catch(() => {});
    }
  }
}
