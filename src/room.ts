/** This visitor's side of the Room: the connection (WebSocket, HTTP fallback) and the count to show. */
import { RING, type RoomMessage } from './protocol';

/**
 * What the counter should read: the count as last heard from the Room, plus our own
 * pending rings. The Room answers each ring exactly once, so pending rings are tallied
 * per route: a lost socket takes its own with it, while HTTP requests still resolve.
 */
export class Tally {
  private confirmed = 0;
  private onSocket = 0;
  private overHttp = 0;
  private id = ''; // this socket's session id, assigned by the Room
  /** false until the Room has told us the count at least once */
  known = false;

  get shown() {
    return this.confirmed + this.onSocket + this.overHttp;
  }

  ring(via: 'socket' | 'http') {
    if (via === 'socket') this.onSocket++;
    else this.overHttp++;
  }

  /** the count only rises, so an older answer arriving late is ignored */
  counted(c: number) {
    this.confirmed = Math.max(this.confirmed, c);
    this.known = true;
  }

  /** A message from the socket. Returns who rang, if it was another visitor. */
  message({ c, id, from }: RoomMessage): string | undefined {
    this.counted(c);
    if (id) {
      this.id = id; // welcome
    } else if (from === undefined || from === this.id) {
      this.onSocket--; // our ring was rejected, or accepted
    } else {
      return from;
    }
  }

  httpReply(c: number) {
    this.overHttp--;
    this.counted(c);
  }

  httpFailed() {
    this.overHttp--;
  }

  /** whether those rings arrived is unknowable; the next welcome brings the true count */
  disconnected() {
    this.onSocket = 0;
  }
}

/** the count in an HTTP response body; throws if there isn't one (offline, server error) */
async function countIn(response: Response) {
  const { c } = (await response.json()) as { c?: unknown };
  if (typeof c !== 'number') throw new Error('no count');
  return c;
}

export class Room {
  private ws: WebSocket | null = null;
  private retry = 0;
  private tally = new Tally();
  private published = '';
  /** the number to show changed; `known` is false until the Room's count has been heard */
  onCount: (n: number, known: boolean) => void = () => {};
  /** another visitor rang; `from` identifies them, so their ding has a place of its own */
  onRemoteRing: (from: string) => void = () => {};

  async start() {
    try {
      this.tally.counted(await countIn(await fetch('/api/count', { cache: 'no-store' })));
      this.publish();
    } catch {
      /* offline: stay at zero */
    }
    this.connect();
  }

  ring() {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(RING);
      this.tally.ring('socket');
    } else {
      this.tally.ring('http');
      fetch('/api/ring', { method: 'POST' })
        .then(countIn) // a rejected ring (429) still carries the count
        .then(
          (c) => this.tally.httpReply(c),
          () => this.tally.httpFailed(),
        )
        .then(() => this.publish());
    }
    this.publish();
  }

  private connect() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws`);
    this.ws = ws;
    ws.onmessage = (e) => {
      let message: RoomMessage;
      try {
        message = JSON.parse(e.data) as RoomMessage;
      } catch {
        return;
      }
      if (typeof message.c !== 'number') return;
      const from = this.tally.message(message);
      this.publish();
      if (from !== undefined) this.onRemoteRing(from);
    };
    ws.onopen = () => {
      this.retry = 0;
    };
    ws.onclose = () => {
      this.ws = null;
      this.tally.disconnected();
      this.publish();
      setTimeout(() => this.connect(), Math.min(10000, 500 * 2 ** this.retry++));
    };
    ws.onerror = () => ws.close();
  }

  private publish() {
    const { shown, known } = this.tally;
    const next = `${shown} ${known}`;
    if (next === this.published) return;
    this.published = next;
    this.onCount(shown, known);
  }
}
