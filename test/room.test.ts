import { describe, expect, it } from 'vitest';
import type { RoomMessage } from '../src/protocol';
import { Tally } from '../src/room';

/** a tally that has been welcomed by the Room with a count of 10 */
function joined() {
  const t = new Tally();
  t.message({ c: 10, id: 'me' });
  return t;
}

const hear = (t: Tally, ...messages: RoomMessage[]) => messages.map((m) => t.message(m));

describe('Tally', () => {
  it('shows a pending ring at once, and does not count it twice when accepted', () => {
    const t = joined();
    t.ring('socket');
    expect(t.shown).toBe(11);
    expect(hear(t, { c: 11, from: 'me' })).toEqual([undefined]);
    expect(t.shown).toBe(11);
  });

  it('hears a remote ring that arrives while our own is pending', () => {
    const t = joined();
    t.ring('socket');
    expect(hear(t, { c: 11, from: 'them' })).toEqual(['them']);
    expect(t.shown).toBe(12);
    expect(hear(t, { c: 12, from: 'me' })).toEqual([undefined]);
    expect(t.shown).toBe(12);
  });

  it('takes a rejected ring back, and keeps following the Room afterwards', () => {
    const t = joined();
    t.ring('socket');
    hear(t, { c: 10 });
    expect(t.shown).toBe(10);
    expect(hear(t, { c: 11, from: 'them' })).toEqual(['them']);
    expect(t.shown).toBe(11);
  });

  it('counts an HTTP ring once, without a ding for whoever else rang meanwhile', () => {
    const t = joined();
    t.ring('http');
    expect(t.httpReply(14)).toBeUndefined();
    expect(t.shown).toBe(14);
  });

  it('takes back an HTTP ring that never arrived', () => {
    const t = joined();
    t.ring('http');
    t.httpFailed();
    expect(t.shown).toBe(10);
  });

  it('drops rings pending on a lost socket, but not ones still travelling over HTTP', () => {
    const t = joined();
    t.ring('socket');
    t.ring('socket');
    t.ring('http');
    t.disconnected();
    expect(t.shown).toBe(11);
    t.message({ c: 12, id: 'me-again' });
    expect(t.shown).toBe(13);
    t.httpReply(13);
    expect(t.shown).toBe(13);
  });

  it('never goes backwards on a stale count', () => {
    const t = joined();
    hear(t, { c: 15, from: 'them' });
    t.counted(12);
    expect(t.shown).toBe(15);
  });

  it('keeps rings made before the first count arrives', () => {
    const t = new Tally();
    t.ring('http');
    expect(t.known).toBe(false);
    expect(t.shown).toBe(1);
    t.counted(10);
    expect(t.known).toBe(true);
    expect(t.shown).toBe(11);
  });
});
