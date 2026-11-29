import { describe, expect, it } from 'vitest';
import { RingMotion } from '../src/motion';

function rig() {
  const heard: string[] = [];
  const motion = new RingMotion({ strike: () => heard.push('ring'), release: () => heard.push('release') });
  const run = (seconds: number, { dt = 1 / 60, busy = false } = {}) => {
    for (let t = 0; t < seconds; t += dt) motion.step(dt, () => busy);
  };
  return { motion, heard, run };
}

describe('RingMotion', () => {
  it('rings once for a tap shorter than a frame', () => {
    const { motion, heard, run } = rig();
    motion.pressDown();
    motion.letGo();
    run(1);
    expect(heard.filter((h) => h === 'ring')).toHaveLength(1);
    expect(motion.held).toBe(false);
  });

  it('rings for a tap even when the next frame stalls', () => {
    const { motion, heard, run } = rig();
    motion.pressDown();
    motion.letGo();
    run(0.15, { dt: 1 / 20 });
    expect(heard).toContain('ring');
  });

  it('rings once however long the button is held', () => {
    const { motion, heard, run } = rig();
    motion.pressDown();
    expect(motion.pressDown()).toBe(false);
    run(2);
    expect(heard).toEqual(['ring']);
  });

  it('racks focus for our own ring but not for a remote one', () => {
    const remote = rig();
    remote.run(1, { busy: true });
    expect(remote.motion.pose.focus).toBe(0);
    expect(remote.motion.pose.glow).toBeGreaterThan(0.9);

    const own = rig();
    own.motion.strike();
    own.run(1, { busy: true });
    expect(own.motion.pose.focus).toBeGreaterThan(0.9);
  });

  it('comes to rest after a ring', () => {
    const { motion, run } = rig();
    expect(motion.moving).toBe(false);
    motion.strike();
    run(1, { busy: true });
    expect(motion.moving).toBe(true);
    run(20);
    expect(motion.moving).toBe(false);
  });
});
