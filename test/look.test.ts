import { describe, expect, it } from 'vitest';
import { cameraAt, framing } from '../src/camera';
import { BELL, CTR, digitX, slotStates } from '../src/layout';
import { look, type Moment } from '../src/look';
import { RingMotion } from '../src/motion';

const pose = new RingMotion({ strike() {}, release() {} }).pose;
const camera = cameraAt(16 / 9, 1, { x: 0, y: 0 });
const moment: Moment = {
  time: 0,
  breath: 0,
  camera,
  home: framing(16 / 9),
  pose,
  fade: 1,
  flipping: false,
  aimX: digitX(8),
  slots: slotStates(() => [0, 0, 0]),
  still: false,
};
const distance = (y: number, z: number) => Math.hypot(camera.pos[0], camera.pos[1] - y, camera.pos[2] - z);

describe('look', () => {
  it('focuses on the bell at rest and on the counter when racked', () => {
    expect(look(moment).focus).toBeCloseTo(distance(BELL.midY, 0));
    expect(look({ ...moment, pose: { ...pose, focus: 1 } }).focus).toBeCloseTo(distance(CTR.y, CTR.z));
  });

  it('aims the digit lamp at the point asked for', () => {
    const { spot2Pos, spot2Dir } = look(moment);
    const reach = (CTR.z - spot2Pos[2]) / spot2Dir[2];
    expect(spot2Pos[0] + spot2Dir[0] * reach).toBeCloseTo(digitX(8));
    expect(spot2Pos[1] + spot2Dir[1] * reach).toBeCloseTo(CTR.y);
  });
});
