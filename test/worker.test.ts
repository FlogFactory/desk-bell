import { exports } from 'cloudflare:workers';
import { describe, expect, it, vi } from 'vitest';
import { CLIENT_RINGS_PER_SEC, ROOM_RINGS_PER_SEC } from '../src/worker';
import type { RoomMessage } from '../src/protocol';

const origin = 'https://bell.test';

async function count(): Promise<number> {
  const r = await exports.default.fetch(`${origin}/api/count`);
  return ((await r.json()) as { c: number }).c;
}

function ringHttp(ip: string) {
  return exports.default.fetch(`${origin}/api/ring`, { method: 'POST', headers: { 'CF-Connecting-IP': ip } });
}

async function openSocket(ip: string) {
  const r = await exports.default.fetch(`${origin}/ws`, { headers: { Upgrade: 'websocket', 'CF-Connecting-IP': ip } });
  expect(r.status).toBe(101);
  const ws = r.webSocket!;
  const messages: RoomMessage[] = [];
  ws.addEventListener('message', (e) => {
    messages.push(JSON.parse(e.data as string));
  });
  ws.accept();
  return { ws, messages };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

describe('BellCounter', () => {
  it('serves the count and 404s unknown paths', async () => {
    expect(await count()).toBe(0);
    expect((await exports.default.fetch(`${origin}/api/nope`)).status).toBe(404);
    expect((await exports.default.fetch(`${origin}/api/ring`)).status).toBe(404);
  });

  it('rate-limits HTTP rings per client and reports the unchanged count', async () => {
    const before = await count();
    const statuses: number[] = [];
    for (let i = 0; i < CLIENT_RINGS_PER_SEC + 5; i++) statuses.push((await ringHttp('198.51.100.1')).status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(CLIENT_RINGS_PER_SEC);
    expect(statuses.slice(CLIENT_RINGS_PER_SEC).every((s) => s === 429)).toBe(true);
    expect(await count()).toBe(before + CLIENT_RINGS_PER_SEC);

    // another visitor is unaffected
    expect((await ringHttp('198.51.100.2')).status).toBe(200);
  });

  it('shares one per-client limit across sockets and HTTP, and broadcasts accepted rings', async () => {
    const ip = '198.51.100.3';
    const before = await count();
    const a = await openSocket(ip);
    const b = await openSocket(ip);
    const listener = await openSocket('198.51.100.4');
    await settle();
    const senderId = a.messages[0].id;

    for (let i = 0; i < CLIENT_RINGS_PER_SEC; i++) a.ws.send('r');
    await settle();
    for (let i = 0; i < 5; i++) b.ws.send('r'); // a fresh socket must not reset the allowance
    await settle(); // socket messages are delivered asynchronously
    expect((await ringHttp(ip)).status).toBe(429);

    expect(await count()).toBe(before + CLIENT_RINGS_PER_SEC);
    await vi.waitFor(() => {
      expect(listener.messages.filter((m) => m.from === senderId)).toHaveLength(CLIENT_RINGS_PER_SEC);
      // the rejected socket is told the real count so it can correct its optimistic display
      expect(b.messages.at(-1)).toEqual({ c: before + CLIENT_RINGS_PER_SEC });
    });

    for (const s of [a, b, listener]) s.ws.close();
  });

  it('counts every address in one IPv6 /64 as the same visitor', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < CLIENT_RINGS_PER_SEC + 1; i++) {
      statuses.push((await ringHttp(`2001:db8:1:2:${i.toString(16)}::1`)).status);
    }
    expect(statuses.filter((s) => s === 200)).toHaveLength(CLIENT_RINGS_PER_SEC);
    expect(statuses.at(-1)).toBe(429);
    expect((await ringHttp('2001:db8:1:3::1')).status).toBe(200); // the next /64 is someone else
  });

  it('caps the whole room so many clients cannot flood every listener', async () => {
    await new Promise((resolve) => setTimeout(resolve, 1000)); // let earlier tests' rings leave the window
    const before = await count();
    const statuses = await Promise.all(
      Array.from({ length: ROOM_RINGS_PER_SEC + 20 }, (_, i) => ringHttp(`203.0.113.${i % 250}`).then((r) => r.status)),
    );
    expect(statuses.filter((s) => s === 200)).toHaveLength(ROOM_RINGS_PER_SEC);
    expect(await count()).toBe(before + ROOM_RINGS_PER_SEC);
  });
});
