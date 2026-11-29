/** The camera rig: framing for any window shape, the opening fly-in, parallax and hit testing. Pure. */
import { BELL, COUNTER_WIDTH, CTR } from './layout';

// The rig is solved so the whole counter and the whole bell are always inside
// the frame, whatever the window's shape: widen the lens for tall windows, then
// dolly back until everything fits.
const PITCH = Math.atan2(0.3, 1);
const DIR = [0, Math.sin(PITCH), Math.cos(PITCH)];
const HX = COUNTER_WIDTH / 2 + 0.15;
const isPhone = (aspect: number) => aspect < 0.85;
const PHONE_BELL_FRACTION = 2 / 3; // share of the screen width the bell fills on a phone
// the bell's silhouette and front edge (not its near corners, which would over-constrain a close camera)
const bellPts = [
  [-BELL.silhouetteR, 0, 0],
  [BELL.silhouetteR, 0, 0],
  [0, BELL.top, 0],
  [0, 0, BELL.front],
];
const ptsFor = (phone: boolean) => {
  if (!phone) {
    return [
      [-HX, CTR.y + CTR.cardH / 2, CTR.z],
      [HX, CTR.y + CTR.cardH / 2, CTR.z],
      [-HX, CTR.y - CTR.cardH / 2, CTR.z],
      [HX, CTR.y - CTR.cardH / 2, CTR.z],
      ...bellPts,
    ];
  }
  // phone: the bell sets the zoom and fills two thirds of the width; only the counter's
  // height is framed here (its x position is handled by sliding it left afterwards)
  const half = BELL.phoneHalfW / PHONE_BELL_FRACTION;
  return [
    [0, 0, CTR.z],
    [0, CTR.cardH, CTR.z],
    [-half, 0, 0],
    [half, 0, 0],
    [0, BELL.top, 0],
    [0, 0, BELL.front],
  ];
};
/** where the camera rests for a window shape, and how far a phone slides the counter left */
export type Framing = { pos: number[]; aim: number[]; tanHalf: number; shift: number };
const fitCache = new Map<number, Framing>();

export function basis(pos: number[], aim: number[]) {
  let f = [aim[0] - pos[0], aim[1] - pos[1], aim[2] - pos[2]];
  const fl = Math.hypot(...f);
  f = f.map((v) => v / fl);
  let rgt = [-f[2], 0, f[0]];
  const rl = Math.hypot(...rgt);
  rgt = rgt.map((v) => v / rl);
  const up = [
    rgt[1] * f[2] - rgt[2] * f[1],
    rgt[2] * f[0] - rgt[0] * f[2],
    rgt[0] * f[1] - rgt[1] * f[0],
  ];
  return { f, rgt, up };
}

// Past 16:9 the extra width is only extra room: keep the 16:9 framing (same distance, same
// vertical view) so the bell never swells to fill an ultrawide window, and the sides show more studio.
const WIDE_MAX = 16 / 9;

export function framing(aspect: number): Framing {
  if (aspect > WIDE_MAX) return framing(WIDE_MAX);
  const key = Math.round(aspect * 200);
  const hit = fitCache.get(key);
  if (hit) return hit;
  // tall windows: a wider lens and a closer camera, so the bell isn't dwarfed by the counter
  const phone = isPhone(aspect);
  const PTS = ptsFor(phone);
  const tanHalf = phone
    ? Math.min(0.9, Math.max(0.34, 0.34 * Math.pow(1.78 / aspect, 0.75)))
    : Math.min(1.2, Math.max(0.34, 0.34 * Math.pow(1.78 / aspect, 0.9)));
  let oy = phone ? 3 : 1.8;
  let D = phone ? 2.5 : 5;
  const aimZ = -1.5;
  // project every landmark for the current rig; returns the extents in tan-units
  const measure = (oyNow: number, Dnow: number) => {
    const aim = [0, oyNow, aimZ];
    const pos = [0, oyNow + DIR[1] * Dnow, aimZ + DIR[2] * Dnow];
    const { f, rgt, up } = basis(pos, aim);
    let maxX = 0;
    let minY = 1e9;
    let maxY = -1e9;
    let zsum = 0;
    let behind = false;
    for (const P of PTS) {
      const v = [P[0] - pos[0], P[1] - pos[1], P[2] - pos[2]];
      const z = v[0] * f[0] + v[1] * f[1] + v[2] * f[2];
      if (z < 0.25) behind = true;
      const x = v[0] * rgt[0] + v[1] * rgt[1] + v[2] * rgt[2];
      const y = v[0] * up[0] + v[1] * up[1] + v[2] * up[2];
      maxX = Math.max(maxX, Math.abs(x / z));
      minY = Math.min(minY, y / z);
      maxY = Math.max(maxY, y / z);
      zsum += z;
    }
    return { maxX, minY, maxY, zavg: zsum / PTS.length, behind };
  };
  // dolly back from close until everything fits; re-centre vertically at each distance
  for (; D < 90; D *= 1.01) {
    if (measure(oy, D).behind) continue; // landmarks behind the lens: dolly back first
    for (let k = 0; k < 14; k++) {
      const m = measure(oy, D);
      oy = Math.min(12, Math.max(0, oy + ((m.minY + m.maxY) / 2) * m.zavg * 0.45));
    }
    const m = measure(oy, D);
    if (m.maxX <= tanHalf * aspect * 0.97 && (m.maxY - m.minY) / 2 <= tanHalf * (phone ? 0.9 : 0.7)) break;
  }
  const finalPos = [0, oy + DIR[1] * D, aimZ + DIR[2] * D];
  // phone: slide the counter left just enough that its last (changing) digits stay in view
  let shift = 0;
  if (phone) {
    const bf = basis(finalPos, [0, oy, aimZ]);
    const v = [HX - finalPos[0], 0 - finalPos[1], CTR.z - finalPos[2]];
    const zc = v[0] * bf.f[0] + v[1] * bf.f[1] + v[2] * bf.f[2];
    shift = Math.max(0, HX - 0.9 * tanHalf * aspect * zc);
  }
  const out: Framing = {
    pos: finalPos,
    aim: [0, oy, aimZ],
    tanHalf,
    shift,
  };
  fitCache.set(key, out);
  return out;
}

export type Camera = { pos: number[]; f: number[]; rgt: number[]; up: number[]; tanHalf: number; aspect: number };

/**
 * The camera this frame. `intro` runs 0..1 through the opening fly-in; `parallax` is the
 * smoothed pointer position, each axis -1..1.
 */
export function cameraAt(aspect: number, intro: number, parallax: { x: number; y: number }): Camera {
  const base = framing(aspect);
  // Orbit the whole rig a few degrees about the bell, so the bell holds still on
  // screen and only the counter far behind it drifts, a hint of depth.
  const pivot = [0, BELL.midY, 0];
  const yaw = -parallax.x * 0.03;
  const pitch = parallax.y * 0.014;
  const orbit = (v: number[]) => {
    let x = v[0] - pivot[0];
    let y = v[1] - pivot[1];
    let z = v[2] - pivot[2];
    const y1 = y * Math.cos(pitch) - z * Math.sin(pitch);
    const z1 = y * Math.sin(pitch) + z * Math.cos(pitch);
    y = y1;
    z = z1;
    const x2 = x * Math.cos(yaw) + z * Math.sin(yaw);
    const z2 = -x * Math.sin(yaw) + z * Math.cos(yaw);
    x = x2;
    z = z2;
    return [pivot[0] + x, pivot[1] + y, pivot[2] + z];
  };
  // Opening shot: start far back at desk level and glide in. Each part of the move has its
  // own curve, so it feels like a hand-flown dolly rather than one mechanical ease:
  //  - the approach decelerates (fast, then settles),
  //  - the camera rises late, once it has closed most of the distance,
  //  - the aim lags a touch behind the body,
  //  - a little sideways drift and bob that die away by the end.
  const k = Math.min(1, intro);
  const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
  const smooth = (v: number) => v * v * (3 - 2 * v);
  const approach = 1 - Math.pow(1 - k, 3.4);
  const rise = smooth(clamp01((k - 0.2) / 0.8));
  const look = smooth(clamp01((k - 0.08) / 0.92));
  const life = (1 - k) * (1 - k);
  const sway = Math.sin(k * 5.2) * 0.55 * life;
  const bob = Math.sin(k * 7.4 + 0.6) * 0.07 * life;
  const startPos = [0, 0.85, base.pos[2] + 15];
  const startAim = [0, 0.95, 0];
  const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
  const rawPos = [
    lerp(startPos[0], base.pos[0], approach) + sway,
    lerp(startPos[1], base.pos[1], rise) + bob,
    lerp(startPos[2], base.pos[2], approach),
  ];
  const rawAim = [
    lerp(startAim[0], base.aim[0], look) + sway * 0.4,
    lerp(startAim[1], base.aim[1], look),
    lerp(startAim[2], base.aim[2], look),
  ];
  const pos = orbit(rawPos);
  const aim = orbit(rawAim);
  const { f, rgt, up } = basis(pos, aim);
  return { pos, f, rgt, up, tanHalf: base.tanHalf, aspect };
}

/** Is the point (`nx`, `ny`, each -1..1, y up) on the bell, in a view `heightPx` CSS pixels tall? */
export function hitsBell(cam: Camera, nx: number, ny: number, heightPx: number) {
  const o = cam.pos;
  const ray = [0, 1, 2].map((i) => cam.f[i] + cam.rgt[i] * nx * cam.aspect * cam.tanHalf + cam.up[i] * ny * cam.tanHalf);
  const l = Math.hypot(...ray);
  const dir = ray.map((v) => v / l);
  // generous ellipsoid around the bell body
  const c = [0, BELL.hitY, 0];
  // keep a thumb-sized target even when the bell is small on screen
  const dist = Math.hypot(o[0] - c[0], o[1] - c[1], o[2] - c[2]);
  const radiusPx = (1.2 / dist / cam.tanHalf) * (heightPx / 2);
  const grow = Math.min(2.2, Math.max(1, 34 / radiusPx));
  const s = [1.25 * grow, 0.95 * grow, 1.25 * grow];
  const oc = [0, 1, 2].map((i) => (o[i] - c[i]) / s[i]);
  const dd = [0, 1, 2].map((i) => dir[i] / s[i]);
  const a = dd[0] ** 2 + dd[1] ** 2 + dd[2] ** 2;
  const b = oc[0] * dd[0] + oc[1] * dd[1] + oc[2] * dd[2];
  const cc = oc[0] ** 2 + oc[1] ** 2 + oc[2] ** 2 - 1;
  return b * b - a * cc > 0 && -b > 0;
}
