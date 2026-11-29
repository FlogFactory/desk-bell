import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RING, type RoomMessage } from '../src/protocol';
import { Room } from '../src/room';

class FakeSocket {
  static OPEN = 1;
  static last: FakeSocket;
  readyState = 0;
  sent: string[] = [];
  onopen = () => {};
  onclose = () => {};
  onerror = () => {};
  onmessage = (_: { data: string }) => {};
  constructor() {
    FakeSocket.last = this;
  }
  send(message: string) {
    this.sent.push(message);
  }
  close() {
    this.readyState = 3;
    this.onclose();
  }
  open() {
    this.readyState = FakeSocket.OPEN;
    this.onopen();
  }
  say(message: RoomMessage) {
    this.onmessage({ data: JSON.stringify(message) });
  }
}

let ringReply: () => Promise<Response>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('location', { protocol: 'http:', host: 'test' });
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('fetch', (url: string) => (url === '/api/ring' ? ringReply() : Promise.resolve(Response.json({ c: 10 }))));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function joined() {
  const room = new Room();
  const shown: number[] = [];
  const remote: string[] = [];
  room.onCount = (n) => shown.push(n);
  room.onRemoteRing = (from) => remote.push(from);
  await room.start();
  return { room, shown, remote, socket: FakeSocket.last };
}

async function online() {
  const v = await joined();
  v.socket.open();
  v.socket.say({ c: 10, id: 'me' });
  return v;
}

const settle = () => vi.advanceTimersByTimeAsync(0);

describe('Room', () => {
  it('rings over an open socket and hears only other visitors', async () => {
    const { room, shown, remote, socket } = await online();
    room.ring();
    expect(socket.sent).toEqual([RING]);
    socket.say({ c: 11, from: 'me' });
    socket.say({ c: 12, from: 'them' });
    expect(shown).toEqual([10, 11, 12]);
    expect(remote).toEqual(['them']);
  });

  it('takes back a ring the socket rejects', async () => {
    const { room, shown, socket } = await online();
    room.ring();
    socket.say({ c: 10 });
    expect(shown).toEqual([10, 11, 10]);
  });

  it.each([
    ['is rate limited', () => Promise.resolve(Response.json({ c: 10 }, { status: 429 }))],
    ['never arrives', () => Promise.reject(new Error('offline'))],
  ])('rings over HTTP before the socket opens, and takes it back if it %s', async (_, reply) => {
    ringReply = reply;
    const { room, shown, socket } = await joined();
    room.ring();
    expect(socket.sent).toEqual([]);
    await settle();
    expect(shown).toEqual([10, 11, 10]);
  });

  it('drops pending rings with a lost socket, then reconnects to the true count', async () => {
    const { room, shown, socket } = await online();
    room.ring();
    socket.close();
    expect(shown).toEqual([10, 11, 10]);
    await vi.advanceTimersByTimeAsync(500);
    expect(FakeSocket.last).not.toBe(socket);
    FakeSocket.last.open();
    FakeSocket.last.say({ c: 11, id: 'me-again' });
    expect(shown).toEqual([10, 11, 10, 11]);
  });
});
