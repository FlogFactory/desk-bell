import { DurableObject } from 'cloudflare:workers';
import { RateLimiter, clientKey } from './limiter';
import { FROM_HTTP, RING, type RoomMessage } from './protocol';

/** Rings per second one visitor (by IPv4 address or IPv6 /64, across WebSocket and HTTP) may add. */
export const CLIENT_RINGS_PER_SEC = 14;
/** Rings per second the whole room accepts, so no crowd of clients can flood every listener. */
export const ROOM_RINGS_PER_SEC = 120;

type Attachment = { id: string; ip: string };

/**
 * One global Durable Object holds the total ring count and fans it out to every
 * connected visitor over hibernatable WebSockets.
 */
export class BellCounter extends DurableObject<Env> {
  private count = 0;
  private perClient = new RateLimiter(CLIENT_RINGS_PER_SEC, 1000);
  private room = new RateLimiter(ROOM_RINGS_PER_SEC, 1000);

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.count = (await ctx.storage.get<number>('count')) ?? 0;
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';

    if (url.pathname === '/ws') {
      if (request.headers.get('Upgrade') !== 'websocket') {
        return new Response('Expected websocket', { status: 426 });
      }
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]);
      // every visitor in the room gets a session id; others use it to place their ding in space
      const id = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
      pair[1].serializeAttachment({ id, ip } satisfies Attachment);
      pair[1].send(JSON.stringify({ c: this.count, id } satisfies RoomMessage));
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    const headers = { 'Cache-Control': 'no-store' };
    if (url.pathname === '/api/ring' && request.method === 'POST') {
      const ok = this.tryRing(ip, FROM_HTTP);
      return Response.json({ c: this.count }, { status: ok ? 200 : 429, headers });
    }
    if (url.pathname === '/api/count' && request.method === 'GET') {
      return Response.json({ c: this.count }, { headers });
    }
    return new Response('Not found', { status: 404 });
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    if (message !== RING) return;
    const att = ws.deserializeAttachment() as Attachment;
    if (!this.tryRing(att.ip, att.id)) ws.send(JSON.stringify({ c: this.count } satisfies RoomMessage));
  }

  private tryRing(ip: string, from: string): boolean {
    const client = clientKey(ip);
    // check both before recording either, so a ring one limit rejects doesn't spend the other's allowance
    if (!this.perClient.check(client) || !this.room.check('room')) return false;
    this.perClient.allow(client);
    this.room.allow('room');
    this.increment(from);
    return true;
  }

  private increment(from: string): void {
    this.count += 1;
    this.ctx.storage.put('count', this.count);
    const msg = JSON.stringify({ c: this.count, from } satisfies RoomMessage);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(msg);
      } catch {
        /* socket already gone */
      }
    }
  }
}

export default {
  async fetch(request, env): Promise<Response> {
    const stub = env.BELL.get(env.BELL.idFromName('global'));
    return stub.fetch(request);
  },
} satisfies ExportedHandler<Env>;
