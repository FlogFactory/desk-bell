/** How a moment looks: turns what is happening into the numbers the shaders read. Pure. */
import { basis, type Camera, type Framing } from './camera';
import { BELL, CTR, type SlotState } from './layout';
import type { RingMotion } from './motion';

/** the spotlight cone, as tan(angle) from the lamp straight above the bell: ~90% sharp */
export const SPOT_IN = 0.27;
export const SPOT_OUT = 0.33;

/** everything that changes from one frame to the next */
export type Moment = {
  /** seconds */
  time: number;
  /** the lamp's slow drift */
  breath: number;
  camera: Camera;
  /** the camera's resting framing for this window */
  home: Framing;
  pose: RingMotion['pose'];
  /** 0..1 through the opening fade */
  fade: number;
  /** the counter is mid-flip */
  flipping: boolean;
  /** where along the counter the digit lamp points */
  aimX: number;
  slots: SlotState[];
  /** nothing is moving: worth a fully supersampled frame */
  still: boolean;
};

const distanceTo = (cam: Camera, y: number, z: number) => Math.hypot(cam.pos[0], cam.pos[1] - y, cam.pos[2] - z);

export function look(m: Moment) {
  const { camera: cam, home, pose } = m;
  // second lamp: behind and just right of the viewer, following the digits that are flipping
  const { f, rgt, up } = basis(home.pos, home.aim);
  const lamp = [0, 1, 2].map((i) => home.pos[i] + rgt[i] * 3.4 - f[i] * 3.5 + up[i] * 0.9);
  const toTarget = [m.aimX - lamp[0], CTR.y - lamp[1], CTR.z - lamp[2]];
  const length = Math.hypot(...toTarget);

  const bellDist = distanceTo(cam, BELL.midY, 0);
  const counterDist = distanceTo(cam, CTR.y, CTR.z);
  // Equal blur at both ends of the rack: the counter softens by exactly as much when the
  // bell is sharp as the bell softens when the counter is sharp.
  const BLUR = 8; // px at 1080p
  const span = Math.max(counterDist - bellDist, 0.5);

  return {
    focus: bellDist + (counterDist - bellDist) * pose.focus,
    cocFar: (BLUR * counterDist) / span,
    cocNear: (BLUR * bellDist) / span,
    bgAmb: 0.0002 + (0.0063 - 0.0002) * pose.focus, // ~2% grey at rest, ~10% while the bell rings
    fade: m.fade * m.fade * (3 - 2 * m.fade),
    spot2Pos: lamp,
    spot2Dir: toTarget.map((v) => v / length),
    spot2Tan: 0.15,
  };
}
