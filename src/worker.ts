import { DurableObject } from 'cloudflare:workers';

/**
 * One global Durable Object holds the total ring count and fans it out to every
 * connected visitor over hibernatable WebSockets.
 */
export class BellCounter extends DurableObject<Env> {
  private count = 0;
  private recent = new Map<WebSocket, number[]>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.count = (await ctx.storage.get<number>('count')) ?? 0;
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/ws') {
      if (request.headers.get('Upgrade') !== 'websocket') {
        return new Response('Expected websocket', { status: 426 });
      }
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]);
      // every visitor in the room gets a session id; others use it to place their ding in space
      const id = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
      pair[1].serializeAttachment({ id });
      pair[1].send(JSON.stringify({ c: this.count, id }));
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    if (url.pathname === '/api/ring' && request.method === 'POST') {
      this.increment('http');
    }
    return Response.json({ c: this.count }, { headers: { 'Cache-Control': 'no-store' } });
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    if (message !== 'r') return;
    // Token-bucket-ish limit: at most 14 rings per second per connection.
    const now = Date.now();
    const times = (this.recent.get(ws) ?? []).filter((t) => now - t < 1000);
    if (times.length >= 14) {
      ws.send(JSON.stringify({ c: this.count }));
      return;
    }
    times.push(now);
    this.recent.set(ws, times);
    const att = ws.deserializeAttachment() as { id?: string } | null;
    this.increment(att?.id ?? 'anon');
  }

  webSocketClose(ws: WebSocket): void {
    this.recent.delete(ws);
    ws.close();
  }

  webSocketError(ws: WebSocket): void {
    this.recent.delete(ws);
  }

  private increment(from: string): void {
    this.count += 1;
    this.ctx.storage.put('count', this.count);
    const msg = JSON.stringify({ c: this.count, from });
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
