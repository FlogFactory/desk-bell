import { describe, expect, it } from 'vitest';
import { cameraAt, framing, hitsBell, type Camera } from '../src/camera';
import { BELL, COUNTER_WIDTH, CTR, digitX } from '../src/layout';

const rest = (aspect: number) => cameraAt(aspect, 1, { x: 0, y: 0 });

/** where a world point lands on screen, each axis -1..1 when in frame */
function project(cam: Camera, p: number[]) {
  const v = p.map((n, i) => n - cam.pos[i]);
  const dot = (a: number[]) => a[0] * v[0] + a[1] * v[1] + a[2] * v[2];
  const z = dot(cam.f);
  return { x: dot(cam.rgt) / z / (cam.tanHalf * cam.aspect), y: dot(cam.up) / z / cam.tanHalf };
}

const shapes = { phone: 0.46, square: 1, desktop: 16 / 9, ultrawide: 3.8 };

describe.each(Object.entries(shapes))('camera rig, %s window', (_, aspect) => {
  it('keeps the bell and the last digit in frame', () => {
    const cam = rest(aspect);
    const lastDigit = [digitX(8) - framing(aspect).shift, CTR.y, CTR.z];
    for (const p of [[-BELL.silhouetteR, 0, 0], [BELL.silhouetteR, 0, 0], [0, BELL.top, 0], lastDigit]) {
      const { x, y } = project(cam, p);
      expect(Math.abs(x)).toBeLessThanOrEqual(1);
      expect(Math.abs(y)).toBeLessThanOrEqual(1);
    }
  });

  it('takes a tap on the bell and ignores one in the corner', () => {
    const cam = rest(aspect);
    const { x, y } = project(cam, [0, BELL.hitY, 0]);
    expect(hitsBell(cam, x, y, 800)).toBe(true);
    expect(hitsBell(cam, 0.98, 0.98, 800)).toBe(false);
  });
});

it('slides the counter only on phones', () => {
  expect(framing(shapes.phone).shift).toBeGreaterThan(0);
  expect(framing(shapes.phone).shift).toBeLessThan(COUNTER_WIDTH);
  expect(framing(shapes.desktop).shift).toBe(0);
});
