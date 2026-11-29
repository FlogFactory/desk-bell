import tgpu, { common, d, std } from 'typegpu';
import { BUMP_TILE } from './bump';

/* -------------------------------------------------------------------------- */
/*  Scene constants (world units: the bell base has a radius of ~1.1)          */
/* -------------------------------------------------------------------------- */

export const CTR = {
  z: -8.0, // counter plane
  y: 1.153, // counter centre height: the board stands directly on the floor
  cardW: 1.34,
  cardWComma: 0.46,
  cardH: 2.3,
  pitch: 1.46,
  commaPitch: 0.62,
  depth: 0.2,
  flap: 0.03,
};
const GROUP = 3 * CTR.pitch + CTR.commaPitch;
export const COUNTER_WIDTH = 9 * CTR.pitch + 2 * CTR.commaPitch;
const HALF_W = COUNTER_WIDTH / 2;
export const SLOT_COUNT = 11;

// portrait layout: three rows (most significant on top), each a group of three digits
export const ROWP = CTR.cardH + 0.25; // row pitch
export const ROW_HALF = 1.5 * CTR.pitch + CTR.commaPitch + 0.1; // half width of one row, comma included

export const GLYPH_CELL_W = 512;


// Caustics: baked once at start-up. Photons from the lamp bounce off the resting brass onto a floor grid.
const CAU_N = 512; // grid resolution
const CAU_R = 5.0; // grid covers [-R, R] on the floor around the bell
const CAU_FIX = 256; // fixed-point scale for atomic accumulation
const CAU_PLANE_Y = 3.0;
const CAU_EMIT = 1.7; // half-size of the emitting square above the bell

export const GLYPH_COLS = 6;
export const GLYPH_ROWS = 2;

/* -------------------------------------------------------------------------- */
/*  Uniforms and resources                                                     */
/* -------------------------------------------------------------------------- */

export const Frame = d.struct({
  res: d.vec2f,
  time: d.f32,
  focus: d.f32,
  camPos: d.vec3f,
  tanHalf: d.f32,
  camRight: d.vec3f,
  press: d.f32,
  camUp: d.vec3f,
  vib: d.f32,
  camFwd: d.vec3f,
  fade: d.f32,
  tilt: d.vec2f,
  lift: d.f32,
  phase: d.f32,
  cocScale: d.f32,
  hover: d.f32,
  flipping: d.f32,
  aaSamples: d.f32,
  stack: d.f32, // (unused: the stacked layout is switched off)
  cocFar: d.f32, // blur strength for things behind the focal plane (px at 1080p per unit)
  cocNear: d.f32, // …and for things in front of it; the two are balanced for bell vs counter
  bgAmb: d.f32, // backdrop level; lifts toward ~10% grey while the bell rings
  glow: d.f32, // 0..1: the digits' backlight, up while the bell is ringing
  cshift: d.f32, // phones: the counter slides left so its last digits stay in frame
  spotIn: d.f32, // spotlight cone, as tan(angle) from the lamp straight above the bell
  spotOut: d.f32,
  spot2Pos: d.vec3f, // second lamp: behind-right of the viewer, aimed at the flipping digits
  spot2Int: d.f32,
  spot2Dir: d.vec3f,
  spot2Tan: d.f32,
  strike: d.f32, // seconds since the bell was last struck (drives the dust)
  breath: d.f32, // the lamp's slow drift, about +-1%
  // (old digit, new digit, flap angle, unused) per counter slot
  slots: d.arrayOf(d.vec4f, SLOT_COUNT),
});

/* -------------------------------------------------------------------------- */
/*  SDF helpers                                                                */
/* -------------------------------------------------------------------------- */

const sdRoundCyl = (p: d.v3f, r: number, h: number, rr: number) => {
  'use gpu';
  const q = d.vec2f(std.length(p.xz) - r + rr, std.abs(p.y) - h + rr);
  return std.min(std.max(q.x, q.y), 0) + std.length(std.max(q, d.vec2f(0))) - rr;
};

const sdRoundBox = (p: d.v3f, b: d.v3f, rr: number) => {
  'use gpu';
  const q = std.abs(p) - b + rr;
  return std.length(std.max(q, d.vec3f(0))) + std.min(std.max(q.x, std.max(q.y, q.z)), 0) - rr;
};

const hash11 = (x: number) => {
  'use gpu';
  return std.fract(std.sin(x * 127.1) * 43758.5453);
};

const hash21 = (p: d.v2f) => {
  'use gpu';
  return std.fract(std.sin(std.dot(p, d.vec2f(127.1, 311.7))) * 43758.5453);
};

const vnoise = (p: d.v2f) => {
  'use gpu';
  const i = std.floor(p);
  const f = std.fract(p);
  const w = f * f * (3 - 2 * f);
  const a = hash21(i);
  const b = hash21(i + d.vec2f(1, 0));
  const c = hash21(i + d.vec2f(0, 1));
  const e = hash21(i + d.vec2f(1, 1));
  return a + (b - a) * w.x + (c - a) * w.y + (a - b - c + e) * w.x * w.y;
};

/* -------------------------------------------------------------------------- */
/*  The counter: eleven slots (nine flipping digits and two static commas)     */
/* -------------------------------------------------------------------------- */

const slotCenterX = (s: number) => {
  'use gpu';
  const g = std.floor(s / 4);
  const k = s - 4 * g;
  const inGroup = std.select(3 * CTR.pitch + CTR.commaPitch * 0.5, (k + 0.5) * CTR.pitch, k < 2.5);
  return -HALF_W + g * GROUP + inGroup;
};

const slotAt = (x: number) => {
  'use gpu';
  const lx = x + HALF_W;
  const g = std.clamp(std.floor(lx / GROUP), 0, 2);
  const r = lx - g * GROUP;
  let k = std.clamp(std.floor(r / CTR.pitch), 0, 2);
  if (r >= 3 * CTR.pitch && g < 1.5) {
    k = 3;
  }
  return 4 * g + k;
};

/**
 * Domain folding for the portrait layout: the counter is authored as one long row, so
 * the stacked layout simply maps each row of the world back into that row's group.
 */
const foldCounter = (p: d.v3f, stack: number, shift: number) => {
  'use gpu';
  let q = d.vec3f(p.x + shift, p.y, p.z);
  if (stack > 0.5) {
    const r = std.clamp(std.floor((p.y - (CTR.cardH * 0.5 - ROWP * 0.5)) / ROWP), 0, 2);
    const g = 2 - r;
    q = d.vec3f(p.x + (-HALF_W + g * GROUP + 1.5 * CTR.pitch), p.y - r * ROWP + (CTR.y - CTR.cardH * 0.5), p.z);
  }
  return q;
};

/** returns (distance, material). Materials: 4 static top, 5 static bottom, 6 flap */
const slotMap = (p: d.v3f, s: number, slotsData: d.v4f) => {
  'use gpu';
  const k = s - 4 * std.floor(s / 4);
  const w = std.select(CTR.cardW, CTR.cardWComma, k > 2.5);
  const l = p - d.vec3f(slotCenterX(s), CTR.y, CTR.z);

  const zHi = CTR.flap - 0.004;
  const zc = (zHi - CTR.depth) * 0.5;
  const zh = (zHi + CTR.depth) * 0.5;
  const hh = CTR.cardH * 0.25;
  const gap = 0.0;

  const top = sdRoundBox(l - d.vec3f(0, hh + gap, zc), d.vec3f(w * 0.5, hh - gap, zh), 0.012);
  const bot = sdRoundBox(l - d.vec3f(0, -hh - gap, zc), d.vec3f(w * 0.5, hh - gap, zh), 0.012);

  let res = d.vec2f(top, 4);
  if (bot < res.x) {
    res = d.vec2f(bot, 5);
  }

  const ang = slotsData.z;
  const c = std.cos(ang);
  const sn = std.sin(ang);
  const fl = d.vec3f(l.x, l.y * c + l.z * sn, -l.y * sn + l.z * c);
  const flap = sdRoundBox(fl - d.vec3f(0, hh + gap, 0), d.vec3f(w * 0.5 - 0.003, hh - gap, CTR.flap), 0.01);
  if (flap < res.x) {
    res = d.vec2f(flap, 6);
  }
  return res;
};

/* -------------------------------------------------------------------------- */
/*  The bell                                                                   */
/* -------------------------------------------------------------------------- */

const BASE_R = 1.15;
const DOME_Y = 0.3;
const FLUTES = 44;

/** returns (distance, material). Materials: 1 dome, 2 engraved base, 3 polished neck + button */
const bellMap = (p: d.v3f, press: number, tilt: d.v2f, lift: number, fast: number) => {
  'use gpu';
  // ---- base: wide plinth + engraved tier
  let res = d.vec2f(p.y - 0.3, 2); // lower bound on the base when we are well above it
  if (p.y < 0.55 || fast < 0.5) {
    const plinth = sdRoundCyl(p - d.vec3f(0, 0.06, 0), BASE_R, 0.06, 0.04);
    res = d.vec2f(plinth, 2);
    const tier = sdRoundCyl(p - d.vec3f(0, 0.2, 0), 1.02, 0.08, 0.035);
    if (tier < res.x) {
      res = d.vec2f(tier, 2);
    }
  }

  // ---- dome rig: tiny rigid tilt + sink while it rings / is pressed
  let q = p - d.vec3f(0, DOME_Y, 0);
  q = q + d.vec3f(-tilt.y * q.y, tilt.y * q.x - tilt.x * q.z, tilt.x * q.y);
  q.y += lift;

  // smooth trim band at the foot of the dome
  const trim = sdRoundCyl(q - d.vec3f(0, 0.075, 0), 0.94, 0.075, 0.04);
  if (trim < res.x) {
    res = d.vec2f(trim, 1);
  }

  // fluted dome
  let e = (std.length(q / d.vec3f(0.86, 0.92, 0.86)) - 1) * 0.86;
  if (e < 0.06 && e > -0.06) {
    // flutes only matter right at the surface
    const rr = std.length(q.xz);
    const ang = std.atan2(q.z, q.x);
    e += 0.017 * std.cos(FLUTES * ang) * std.clamp(rr / 0.45, 0, 1);
  }
  const dome = std.max(e, 0.1 - q.y);
  if (dome < res.x) {
    res = d.vec2f(dome, 1);
  }

  // polished neck group (only evaluated near the top of the dome)
  const topY = 0.9;
  if (q.y > 0.72 || fast < 0.5) {
    const plate = sdRoundCyl(q - d.vec3f(0, topY - 0.015, 0), 0.31, 0.03, 0.025);
    if (plate < res.x) {
      res = d.vec2f(plate, 3);
    }
    const collar = sdRoundCyl(q - d.vec3f(0, topY + 0.07, 0), 0.115, 0.035, 0.02);
    if (collar < res.x) {
      res = d.vec2f(collar, 3);
    }
    // plunger: slim stem + mushroom button, travelling with the press
    const travel = 0.09;
    const capY = topY + 0.225 - press * travel;
    const stemMid = (topY + 0.04 + capY) * 0.5;
    const stem = sdRoundCyl(q - d.vec3f(0, stemMid, 0), 0.07, std.max((capY - topY - 0.04) * 0.5, 0.01), 0.02);
    if (stem < res.x) {
      res = d.vec2f(stem, 3);
    }
    const cap = (std.length((q - d.vec3f(0, capY, 0)) / d.vec3f(0.25, 0.12, 0.25)) - 1) * 0.12;
    if (cap < res.x) {
      res = d.vec2f(cap, 3);
    }
  } else {
    const bound = 0.84 - q.y;
    if (bound < res.x) {
      res = d.vec2f(bound, 3);
    }
  }
  return res;
};

/* -------------------------------------------------------------------------- */
/*  Pipeline factory                                                           */
/* -------------------------------------------------------------------------- */

export function createRenderer(
  root: Awaited<ReturnType<typeof tgpu.init>>,
  context: GPUCanvasContext,
  presentationFormat: GPUTextureFormat,
  glyphAtlas: ImageBitmap,
  bumpMap: ImageBitmap,
  opts: { photons: number },
) {
  const CAU_PH = opts.photons; // photons per side (fewer on phones)
  const frame = root.createUniform(Frame);

  // glyph atlas ---------------------------------------------------------------
  const glyphTexture = root
    .createTexture({
      size: [glyphAtlas.width, glyphAtlas.height],
      format: 'rgba8unorm',
      mipLevelCount: Math.floor(Math.log2(Math.max(glyphAtlas.width, glyphAtlas.height))) + 1,
    })
    .$usage('sampled', 'render');
  glyphTexture.write(glyphAtlas);
  glyphTexture.generateMipmaps();
  const glyphView = glyphTexture.createView(d.texture2d(d.f32));
  const glyphSampler = root.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    maxAnisotropy: 8,
  });

  // brass micro-surface (tileable normal map, rg = slope, b = height)
  const bumpTexture = root
    .createTexture({
      size: [bumpMap.width, bumpMap.height],
      format: 'rgba8unorm',
      mipLevelCount: Math.floor(Math.log2(bumpMap.width)) + 1,
    })
    .$usage('sampled', 'render');
  bumpTexture.write(bumpMap);
  bumpTexture.generateMipmaps();
  const bumpView = bumpTexture.createView(d.texture2d(d.f32));
  const bumpSampler = root.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
    addressModeU: 'repeat',
    addressModeV: 'repeat',
    maxAnisotropy: 8,
  });

  // --------------------------------------------------------------------------
  // scene maps: the bell and the counter are separate so each query only pays
  // for the object it cares about.

  const mapBell = (p: d.v3f) => {
    'use gpu';
    const u = frame.$;
    const bb = std.length(p - d.vec3f(0, 0.72, 0)) - 1.62;
    let res = d.vec2f(bb, 1);
    if (bb < 1.6) {
      res = bellMap(p, u.press, u.tilt, u.lift, 0);
    }
    return res;
  };

  const mapCounter = (p: d.v3f) => {
    'use gpu';
    const u = frame.$;
    const stk = u.stack > 0.5;
    const cyc = std.select(CTR.y, CTR.cardH * 0.5 + ROWP, stk);
    const chy = std.select(CTR.cardH * 0.5 + 0.05, ROWP + CTR.cardH * 0.5 + 0.05, stk);
    const chx = std.select(HALF_W + 0.1, ROW_HALF + 0.2, stk);
    const cp = p - d.vec3f(-u.cshift, cyc, CTR.z);
    const cb = sdRoundBox(cp, d.vec3f(chx, chy, 0.4), 0.001);
    let res = d.vec2f(cb, 4);
    if (cb < 0.25) {
      const pf = foldCounter(p, u.stack, u.cshift);
      const s = slotAt(pf.x);
      const sd = std.clamp(s, 0, 10);
      res = slotMap(pf, sd, u.slots[d.u32(sd)]);
      const dir = std.select(d.f32(-1), d.f32(1), pf.x > slotCenterX(sd));
      const sn = std.clamp(sd + dir, 0, 10);
      const there = slotMap(pf, sn, u.slots[d.u32(sn)]);
      if (there.x < res.x) {
        res = d.vec2f(there);
      }
    }
    return res;
  };

  const calcNormalBell = (p: d.v3f, eps: number) => {
    'use gpu';
    const k1 = d.vec3f(1, -1, -1);
    const k2 = d.vec3f(-1, -1, 1);
    const k3 = d.vec3f(-1, 1, -1);
    const k4 = d.vec3f(1, 1, 1);
    return std.normalize(
      k1 * mapBell(p + k1 * eps).x +
        k2 * mapBell(p + k2 * eps).x +
        k3 * mapBell(p + k3 * eps).x +
        k4 * mapBell(p + k4 * eps).x,
    );
  };

  const calcNormalCounter = (p: d.v3f, eps: number) => {
    'use gpu';
    const k1 = d.vec3f(1, -1, -1);
    const k2 = d.vec3f(-1, -1, 1);
    const k3 = d.vec3f(-1, 1, -1);
    const k4 = d.vec3f(1, 1, 1);
    return std.normalize(
      k1 * mapCounter(p + k1 * eps).x +
        k2 * mapCounter(p + k2 * eps).x +
        k3 * mapCounter(p + k3 * eps).x +
        k4 * mapCounter(p + k4 * eps).x,
    );
  };

  const shadowBell = (ro: d.v3f, rd: d.v3f, k: number) => {
    'use gpu';
    let res = d.f32(1);
    let t = d.f32(0.03);
    for (let i = 0; i < 28; i++) {
      const h = mapBell(ro + rd * t).x;
      const atten = std.exp(-t * 0.3);
      res = std.min(res, 1 - (1 - std.min((k * h) / t, 1)) * atten);
      t += std.clamp(h, 0.02, 0.6);
      if (res < 0.002 || t > 4.5) {
        break;
      }
    }
    const r = std.clamp(res, 0, 1);
    return r * r * (3 - 2 * r);
  };

  /** the floor shadow: very soft, so a short trace with generous steps is plenty */
  const shadowBellSoft = (ro: d.v3f, rd: d.v3f) => {
    'use gpu';
    let res = d.f32(1);
    let t = d.f32(0.05);
    for (let i = 0; i < 12; i++) {
      const h = mapBell(ro + rd * t).x;
      res = std.min(res, (2.5 * h) / t);
      t += std.clamp(h, 0.06, 0.9);
      if (res < 0.002 || t > 4.5) {
        break;
      }
    }
    const r = std.clamp(res, 0, 1);
    return r * r * (3 - 2 * r);
  };

  const shadowCounter = (ro: d.v3f, rd: d.v3f, k: number) => {
    'use gpu';
    let res = d.f32(1);
    let t = d.f32(0.02);
    for (let i = 0; i < 16; i++) {
      const h = mapCounter(ro + rd * t).x;
      res = std.min(res, (k * h) / t);
      t += std.clamp(h, 0.015, 0.4);
      if (res < 0.002 || t > 2.5) {
        break;
      }
    }
    const r = std.clamp(res, 0, 1);
    return r * r * (3 - 2 * r);
  };

  const aoBell = (p: d.v3f, n: d.v3f) => {
    'use gpu';
    let occ = d.f32(0);
    let w = d.f32(1);
    for (let i = 1; i < 5; i++) {
      const h = 0.03 + 0.22 * d.f32(i);
      const q = p + n * h;
      const dd = std.min(mapBell(q).x, q.y);
      occ += (h - dd) * w;
      w *= 0.75;
    }
    return std.clamp(1 - 1.5 * occ, 0, 1);
  };

  const aoCounter = (p: d.v3f, n: d.v3f) => {
    'use gpu';
    let occ = d.f32(0);
    let w = d.f32(1);
    for (let i = 1; i < 4; i++) {
      const h = 0.02 + 0.07 * d.f32(i);
      const q = p + n * h;
      const dd = std.min(mapCounter(q).x, q.y);
      occ += (h - dd) * w;
      w *= 0.7;
    }
    return std.clamp(1 - 2.2 * occ, 0, 1);
  };

  // --------------------------------------------------------------------------
  // lighting

  const KEY_DIR = std.normalize(d.vec3f(-0.2, 1.0, 0.16));

  // The studio is dark. One soft spotlight hangs above the bell; ringing widens it.
  const AMB_COUNTER = 0.0018; // at rest the digits are all but imperceptible // the counter is a hair above the backdrop, so it can just be felt
  const LAMP_H = 9;
  const BULB = d.vec3f(1.0, 0.85, 0.6); // warm tungsten-sunlight, about 2800 K

  const spotLight = (p: d.v3f) => {
    'use gpu';
    const u = frame.$;
    const tanT = std.length(p.xz) / std.max(LAMP_H - p.y, 0.5);
    const i = 1 - std.smoothstep(u.spotIn, u.spotOut, tanT);
    return i * std.sqrt(i);
  };

  /** cone falloff of the second lamp at p (no cosine term) */
  const spot2Cone = (p: d.v3f) => {
    'use gpu';
    const u = frame.$;
    const v = p - u.spot2Pos;
    const dist = std.length(v);
    const cosA = std.dot(v / dist, u.spot2Dir);
    const tanA = std.sqrt(std.max(1 - cosA * cosA, 0)) / std.max(cosA, 0.001);
    const cone = 1 - std.smoothstep(u.spot2Tan * 0.3, u.spot2Tan, tanA);
    return cone * std.sqrt(cone) * u.spot2Int * std.select(d.f32(0), d.f32(1), cosA > 0);
  };

  /** the visible shaft of the main lamp hanging over the bell */
  const beamMain = (ro: d.v3f, rd: d.v3f, tEnd: number, pxSeed: number) => {
    'use gpu';
    const u = frame.$;
    // the shaft is inside a cylinder around the vertical axis: skip rays that miss it
    const rMax = (LAMP_H + 0.5) * u.spotOut * 1.8;
    const a = std.dot(rd.xz, rd.xz);
    const b = std.dot(ro.xz, rd.xz);
    const c = std.dot(ro.xz, ro.xz) - rMax * rMax;
    let acc = d.f32(0);
    const disc = b * b - a * c;
    if (disc > 0 && a > 0.000001) {
      const sq = std.sqrt(disc);
      const t0 = std.max((-b - sq) / a, 0);
      const t1 = std.min((-b + sq) / a, tEnd);
      if (t1 > t0) {
        const dt = (t1 - t0) / 14;
        for (let i = 0; i < 14; i++) {
          const q = ro + rd * (t0 + (d.f32(i) + pxSeed) * dt);
          if (q.y > 0 && q.y < LAMP_H) {
            const tanT = std.length(q.xz) / (LAMP_H - q.y);
            const cone = 1 - std.smoothstep(u.spotIn, u.spotOut, tanT);
            const dens = 0.55 + 0.45 / (1 + q.y * q.y * 0.35); // dust hangs lower
            // faint haze: dust that hangs round the beam, thickest at its edge, thinning outward
            const haze = 0.1 * std.exp(-(tanT * tanT) / 0.14);
            acc += (cone + haze) * dens;
          }
        }
        acc = acc * dt * 0.02;
      }
    }
    return acc;
  };

  /** in-scattering along a view ray: the visible beam of the second lamp */
  const beamScatter = (ro: d.v3f, rd: d.v3f, tEnd: number, pxSeed: number) => {
    'use gpu';
    const u = frame.$;
    let acc = d.f32(0);
    const steps = 28;
    const dt = tEnd / steps;
    for (let i = 0; i < 28; i++) {
      const t = (d.f32(i) + pxSeed) * dt;
      const q = ro + rd * t;
      const dens = 0.55 + 0.45 * std.exp(-q.y * 0.35); // dust hangs lower
      acc += spot2Cone(q) * dens;
    }
    return acc * dt * 0.05;
  };

  const studio = (dir: d.v3f, rough: number) => {
    'use gpu';
    const w = 0.03 + rough * 0.45;
    const phi = std.atan2(dir.x, dir.z);
    const e = dir.y;

    let c = 0.7 + 0.4 * std.smoothstep(-0.3, 0.8, e);

    // overhead softbox
    const tb =
      std.smoothstep(0.62 - w, 0.62 + w, e) *
      (1 - std.smoothstep(0.42 - w, 0.42 + w, std.abs(dir.x))) *
      (1 - std.smoothstep(0.5 - w, 0.5 + w, std.abs(dir.z + 0.1)));
    c += 3.2 * tb;

    // front-left vertical strip softbox (also provides the key highlight)
    const strip =
      (1 - std.smoothstep(0.13, 0.13 + 0.07 + w, std.abs(phi + 0.95))) *
      std.smoothstep(-0.12 - w, 0.02, e) *
      (1 - std.smoothstep(0.55, 0.72 + w, e));
    c += 3.4 * strip;

    // front-right slim strip
    const strip2 =
      (1 - std.smoothstep(0.05, 0.05 + 0.05 + w, std.abs(phi - 0.62))) *
      std.smoothstep(-0.05 - w, 0.05, e) *
      (1 - std.smoothstep(0.35, 0.5 + w, e));
    c += 1.6 * strip2;

    // dark flags that give the chrome its contrast
    const flagR =
      std.smoothstep(1.0 - w, 1.0 + w, phi) *
      (1 - std.smoothstep(1.7 - w, 1.7 + w, phi)) *
      std.smoothstep(-0.2, 0.0, e) *
      (1 - std.smoothstep(0.5, 0.65 + w, e));
    const flagL =
      std.smoothstep(-2.0 - w, -2.0 + w, phi) *
      (1 - std.smoothstep(-1.45 - w, -1.45 + w, phi)) *
      std.smoothstep(-0.2, 0.0, e) *
      (1 - std.smoothstep(0.4, 0.55 + w, e));
    const flagB =
      std.smoothstep(2.4 - w, 2.4 + w, std.abs(phi)) *
      std.smoothstep(-0.2, 0.05, e) *
      (1 - std.smoothstep(0.3, 0.42 + w, e));
    const dark = std.max(flagR, std.max(flagL, flagB));
    c = c * (1 - 0.82 * dark);
    return c;
  };

  const reflectedRadiance = (p: d.v3f, r: d.v3f, rough: number) => {
    'use gpu';
    let col = d.vec3f(studio(r, rough));

    // the white floor
    if (r.y < 0.02) {
      const t = -p.y / std.min(r.y, -0.001);
      const h = p + r * t;
      const dist = std.length(h.xz);
      const contact = std.exp(-std.max(dist - BASE_R + 0.1, 0) * 2.2);
      const floorCol = 1.04 * (1 - 0.7 * contact);
      col = std.mix(col, d.vec3f(floorCol), std.smoothstep(0.02, -0.12, r.y));
    }

    // the counter, as a mid-grey wall far behind
    if (r.z < -0.02) {
      const t = (CTR.z - p.z) / r.z;
      const h = p + r * t;
      const inX = 1 - std.smoothstep(HALF_W - 0.4, HALF_W + 0.1, std.abs(h.x));
      const inY = 1 - std.smoothstep(CTR.cardH * 0.5 - 0.15, CTR.cardH * 0.5 + 0.05, std.abs(h.y - CTR.y));
      col = std.mix(col, d.vec3f(0.5) * 1.0, inX * inY * 0.9);
    }
    return col;
  };

  const glyph = (digit: number, uv: d.v2f, lod: number) => {
    'use gpu';
    const row = std.floor(digit / 6);
    const colI = digit - 6 * row;
    const cell = (d.vec2f(colI, row) + std.clamp(uv, d.vec2f(0.001), d.vec2f(0.999))) / d.vec2f(6, 2);
    const inside = std.step(0, uv.x) * std.step(uv.x, 1) * std.step(0, uv.y) * std.step(uv.y, 1);
    return std.textureSampleLevel(glyphView.$, glyphSampler.$, cell, lod).x * inside;
  };

  // --------------------------------------------------------------------------
  // shading

  /** Triplanar bump: perturb the surface normal with the baked brass micro-surface. */
  const bumpNormal = (p: d.v3f, n: d.v3f, strength: number, fp: number) => {
    'use gpu';
    const lod = std.max(std.log2(std.max(fp * (bumpMap.width / BUMP_TILE), 1)) - 0.25, 0);
    const w = std.pow(std.abs(n), d.vec3f(4));
    const ws = w / (w.x + w.y + w.z);
    const sy = std.textureSampleLevel(bumpView.$, bumpSampler.$, p.xz / BUMP_TILE, lod);
    const sx = std.textureSampleLevel(bumpView.$, bumpSampler.$, d.vec2f(p.z, p.y) / BUMP_TILE, lod);
    const sz = std.textureSampleLevel(bumpView.$, bumpSampler.$, p.xy / BUMP_TILE, lod);
    const ty = (sy.xy - 0.5) * 2;
    const tx = (sx.xy - 0.5) * 2;
    const tz = (sz.xy - 0.5) * 2;
    const pert = d.vec3f(ty.x, 0, ty.y) * ws.y + d.vec3f(0, tx.y, tx.x) * ws.x + d.vec3f(tz.x, tz.y, 0) * ws.z;
    return std.normalize(n + pert * strength);
  };

  const shadeBell = (p: d.v3f, rd: d.v3f, mat: number, t: number) => {
    'use gpu';
    const u = frame.$;
    const eps = 0.0005 + 0.0004 * t;
    let n = calcNormalBell(p, eps);
    const v = std.neg(rd);
    let rough = d.f32(0.06);
    const f0 = d.vec3f(0.92, 0.66, 0.28); // aged brass
    let tint = d.f32(1);
    const ao = aoBell(p, n);

    // slow patina mottling across all the brass
    const patina = vnoise(d.vec2f(p.x * 4.0 + p.y * 7.0, p.z * 4.0 - p.y * 5.0));
    tint = 0.9 + 0.1 * patina;
    const fpx = (t * 2 * u.tanHalf) / u.res.y;
    const bumpK = std.select(std.select(d.f32(0.03), d.f32(0.08), mat < 2.5), d.f32(0.105), mat < 1.5);
    n = bumpNormal(p, n, bumpK, fpx);

    if (mat < 1.5) {
      // fluted dome: faint ringing shimmer while it vibrates
      const ph = u.phase;
      n = std.normalize(
        n +
          u.vib *
            d.vec3f(
              std.sin(p.x * 21 + ph) + std.sin(p.y * 33 - ph * 1.3),
              std.sin(p.y * 27 + ph * 0.8) + std.sin(p.z * 19 + ph),
              std.sin(p.z * 23 - ph * 1.1) + std.sin(p.x * 31 + ph * 0.6),
            ),
      );
    } else if (mat < 2.5) {
      // engraved base: a scrolling frieze round the tier, fine turning marks on top
      rough = 0.2;
      const rr = std.length(p.xz);
      const radial = std.normalize(d.vec3f(p.x, 0, p.z) + d.vec3f(0.0001));
      const a = std.atan2(p.z, p.x);
      const v01 = (p.y - 0.135) / 0.13;
      const wall = std.select(d.f32(0), d.f32(1), rr > 0.95 && rr < 1.06 && std.abs(n.y) < 0.6);
      const band = wall * std.smoothstep(0.0, 0.14, v01) * std.smoothstep(1.0, 0.86, v01);
      const s1 = a * (22 / 6.2831853);
      const m1 = 0.5 + 0.5 * std.sin(6.2831853 * (s1 + 0.4 * std.sin(6.2831853 * v01 * 1.5)));
      const m2 = 0.5 + 0.5 * std.cos(6.2831853 * (s1 * 2 - 0.6 * v01));
      const m = m1 * 0.6 + m2 * 0.4;
      const groove = std.smoothstep(0.52, 0.78, m) * band;
      n = std.normalize(n + radial * (m - 0.5) * 0.35 * band);
      tint *= 1 - 0.55 * groove;
      // concentric turning marks on flat faces
      const turn = hash11(std.floor(rr * 380)) - 0.5;
      n = std.normalize(n + radial * turn * 0.06 * std.step(0.5, n.y));
    } else {
      rough = 0.03;
    }

    // crevices tarnish, raised edges stay bright
    const crev = std.clamp((1 - ao) * 1.7 + 0.12 * patina, 0, 0.85);
    const tarn = d.vec3f(1) + (d.vec3f(0.42, 0.36, 0.22) - d.vec3f(1)) * crev;
    const wear = 1 + 0.1 * std.smoothstep(0.82, 1.0, ao);

    const r = std.reflect(rd, n);
    const nv = std.clamp(std.dot(n, v), 0, 1);
    const fres = f0 + (d.vec3f(1, 0.9, 0.7) - f0) * std.pow(1 - nv, 6) * 0.6;
    const env = reflectedRadiance(p, r, rough);
    const occl = 0.35 + 0.65 * ao;
    let col = env * fres * tint * occl * tarn * wear;
    // warm bounce from the brass itself keeps shadowed flutes from going black
    col += d.vec3f(0.16, 0.09, 0.03) * (0.5 + 0.5 * n.y) * ao * tint;
    const ab = u.bgAmb;
    return col * (d.vec3f(ab) + BULB * ((1 - ab) * spotLight(p)));
  };

  const shadeCounter = (p: d.v3f, rd: d.v3f, mat: number, t: number) => {
    'use gpu';
    const u = frame.$;
    const fp = (t * 2 * u.tanHalf) / u.res.y; // world size of one pixel here
    let n = d.vec3f(0, 0, 1);
    const v = std.neg(rd);
    const pf = foldCounter(p, u.stack, u.cshift);
    const s = slotAt(pf.x);
    const slot = u.slots[d.u32(s)];
    const kk = s - 4 * std.floor(s / 4);
    const w = std.select(CTR.cardW, CTR.cardWComma, kk > 2.5);
    const l = pf - d.vec3f(slotCenterX(s), CTR.y, CTR.z);
    const zHi = CTR.flap - 0.004;
    const zc = (zHi - CTR.depth) * 0.5;
    const zh = (zHi + CTR.depth) * 0.5;
    const hh = CTR.cardH * 0.25;

    let digit = slot.y;
    let uv = d.vec2f(l.x / CTR.cardW + 0.5, 0.5 - l.y / CTR.cardH);
    let yl = l.y; // height above/below the hinge line, in the piece's own frame
    let faceAmt = d.f32(0);

    if (mat < 5.5) {
      // static halves are plain boxes: the normal is the dominant face
      let q = l - d.vec3f(0, hh, zc);
      if (mat < 4.5) {
        digit = slot.y; // static top shows the incoming number
      } else {
        digit = slot.x; // static bottom still shows the outgoing number
        q = l - d.vec3f(0, -hh, zc);
      }
      const a = std.abs(q) / d.vec3f(w * 0.5, hh, zh);
      if (a.z >= a.x && a.z >= a.y) {
        n = d.vec3f(0, 0, std.select(d.f32(-1), d.f32(1), q.z > 0));
        faceAmt = 1;
      } else if (a.x >= a.y) {
        n = d.vec3f(std.select(d.f32(-1), d.f32(1), q.x > 0), 0, 0);
      } else {
        n = d.vec3f(0, std.select(d.f32(-1), d.f32(1), q.y > 0), 0);
      }
    } else {
      // the flap: work in its own rotating frame
      const c = std.cos(slot.z);
      const sn = std.sin(slot.z);
      const fl = d.vec3f(l.x, l.y * c + l.z * sn, -l.y * sn + l.z * c);
      yl = fl.y;
      const q = fl - d.vec3f(0, hh, 0);
      const a = std.abs(q) / d.vec3f(w * 0.5 - 0.003, hh, CTR.flap);
      let nl = d.vec3f(0, 0, 1);
      if (a.z >= a.x && a.z >= a.y) {
        const sgn = std.select(d.f32(-1), d.f32(1), q.z > 0);
        nl = d.vec3f(0, 0, sgn);
        faceAmt = 1;
        if (sgn > 0) {
          digit = slot.x;
          uv = d.vec2f(fl.x / CTR.cardW + 0.5, 0.5 - fl.y / CTR.cardH);
        } else {
          digit = slot.y;
          uv = d.vec2f(fl.x / CTR.cardW + 0.5, 0.5 + fl.y / CTR.cardH);
        }
      } else if (a.x >= a.y) {
        nl = d.vec3f(std.select(d.f32(-1), d.f32(1), q.x > 0), 0, 0);
      } else {
        nl = d.vec3f(0, std.select(d.f32(-1), d.f32(1), q.y > 0), 0);
      }
      n = d.vec3f(nl.x, nl.y * c - nl.z * sn, nl.y * sn + nl.z * c);
    }

    // printed numeral, filtered to this pixel's footprint
    const texPerPx = fp * (GLYPH_CELL_W / CTR.cardW);
    const lod = std.max(std.log2(std.max(texPerPx, 1)) - 0.2, 0);
    const nCoat = d.vec3f(n); // the acrylic surface itself stays perfectly flat
    let g = d.f32(0);
    if (faceAmt > 0.5) {
      const dx = 0.0022;
      const dy = 0.0016;
      const g0 = glyph(digit, uv, lod);
      const gx = glyph(digit, uv + d.vec2f(dx, 0), lod) - glyph(digit, uv - d.vec2f(dx, 0), lod);
      const gy = glyph(digit, uv + d.vec2f(0, dy), lod) - glyph(digit, uv - d.vec2f(0, dy), lod);
      g = g0;
      // ink sits under the acrylic: only a whisper of relief reaches the diffuse shading
      n = std.normalize(n + d.vec3f(-gx * 0.35, gy * 0.35, 0) * (1 - std.smoothstep(0.0008, 0.002, fp)));
    }
    const inkAmt = std.smoothstep(0.28, 0.72, g);

    // card stock texture: fine grain, brushed streaks, slow mottling per card
    const grainFade = 1 - std.smoothstep(0.0006, 0.0016, fp);
    const grain =
      ((vnoise(uv * 700) - 0.5) * 0.03 + (vnoise(d.vec2f(uv.x * 1100, uv.y * 60)) - 0.5) * 0.025) * grainFade;
    const mottle = (vnoise(uv * 5 + d.vec2f(s * 13.1, s * 7.3)) - 0.5) * 0.03;

    const paper = d.vec3f(0.026, 0.026, 0.03) * (1 + grain + mottle); // black acrylic
    const ink = d.vec3f(0.92, 0.92, 0.94) * (1 + grain * 1.6 + mottle); // white print
    let albedo = std.mix(paper, ink, inkAmt);
    albedo = std.mix(d.vec3f(0.07, 0.07, 0.08), albedo, faceAmt);
    // years of use: the black rubs through to grey along the card edges, dust settles on the faces
    const edgeD = std.min(std.min(uv.x, 1 - uv.x) * CTR.cardW, std.min(uv.y, 1 - uv.y) * CTR.cardH);
    const rub = (1 - std.smoothstep(0.0, 0.06, edgeD)) * (0.4 + 0.6 * vnoise(uv * d.vec2f(60, 90) + d.vec2f(s * 3.0, 1.0)));
    const dustT = 0.7 * vnoise(uv * d.vec2f(25, 40) + d.vec2f(s * 9.0, 2.0)) + 0.3 * vnoise(uv * 140.0);
    albedo = albedo + d.vec3f(0.05, 0.05, 0.052) * rub * (1 - inkAmt) * faceAmt;
    albedo = albedo + d.vec3f(0.012) * std.max(dustT - 0.3, 0) * (1 - inkAmt) * faceAmt;

    // the hinge seam, antialiased against the pixel footprint
    const aa = std.max(fp, 0.0005);
    const seam = 1 - std.smoothstep(0.0035 - aa, 0.0035 + aa, std.abs(yl));
    const seamSoft = std.exp(-std.abs(yl) * 55);
    albedo = albedo * (1 - 0.8 * seam) * (1 - 0.1 * seamSoft);

    let sh = d.f32(1);
    if (u.flipping > 0.5) {
      sh = shadowCounter(p + n * 0.012, KEY_DIR, 7);
    }
    // analytic occlusion: card sides, the floor, and nothing else needs a trace
    const sideGap = std.exp(-std.max(w * 0.5 - std.abs(l.x), 0) * 38);
    const floorOcc = std.exp(-p.y * 4.5);
    const ao = std.clamp(1 - 0.3 * sideGap * faceAmt - 0.32 * floorOcc - 0.35 * (1 - faceAmt), 0, 1);
    const wrap = std.clamp((std.dot(n, KEY_DIR) + 0.35) / 1.35, 0, 1);
    const fill = std.max(std.dot(n, std.normalize(d.vec3f(0.25, 0.2, 1))), 0);
    const vgrad = 0.9 + 0.2 * std.clamp(0.5 + l.y / CTR.cardH, 0, 1);
    const light = ((0.5 + 0.14 * n.y) * ao + 0.34 * wrap * sh + 0.34 * fill * ao) * vgrad;
    let col = albedo * light;

    // matt tiles: no coat, no mirror, no glint. Just diffuse light on a flat black face.
    const nv = std.clamp(std.dot(nCoat, v), 0, 1);
    // card edges stay a touch lighter so the slab still reads
    col += d.vec3f(0.05, 0.052, 0.058) * (1 - faceAmt) * (0.4 + 0.6 * std.pow(1 - nv, 2));

    const l2 = u.spot2Pos - p;
    const l2n = l2 / std.length(l2);
    const diff2 = std.max(std.dot(n, l2n), 0) * spot2Cone(p);
    const litMain = (1 - AMB_COUNTER) * std.min(spotLight(p), 1);
    const litBulb = diff2 * 1.2;
    // backlight: the white numerals glow dimly from behind, with a soft halo bleeding onto the black
    const halo = glyph(digit, uv, d.f32(4));
    const backlight = d.vec3f(1.0, 0.94, 0.84) * (inkAmt * 0.13 + halo * 0.05) * u.glow * faceAmt;
    return col * (d.vec3f(AMB_COUNTER) + BULB * (litMain + litBulb)) + backlight;
  };

  /** A soft, glossy reflection of the bell in the varnished desk: rgb plus coverage. */
  const deskReflection = (p: d.v3f, r0: d.v3f) => {
    'use gpu';
    const u = frame.$;
    // while the bell rings, the mirror image shivers: a fine, fast ripple in the reflected ray
    const ph = u.phase;
    const r = std.normalize(
      r0 +
        u.vib *
          18.0 *
          d.vec3f(
            std.sin(p.x * 23.0 + ph) + std.sin(p.z * 31.0 - ph * 1.3),
            0.0,
            std.sin(p.z * 27.0 + ph * 0.8) + 0.5 * std.sin(p.x * 19.0 + ph * 0.6),
          ),
    );
    let best = d.f32(1);
    let tBest = d.f32(0.04);
    const bc = p - d.vec3f(0, 0.72, 0);
    const bq = std.dot(bc, r);
    const bdisc = bq * bq - (std.dot(bc, bc) - 1.7 * 1.7);
    if (bdisc > 0 && bq < 0) {
      const sq = std.sqrt(bdisc);
      let t = std.max(-bq - sq, 0.04);
      const tEnd = -bq + sq;
      for (let i = 0; i < 30; i++) {
        if (t > tEnd) {
          break;
        }
        const h = bellMap(p + r * t, u.press, u.tilt, u.lift, d.f32(0)).x;
        const ratio = h / (t * 0.8);
        if (ratio < best) {
          best = ratio;
          tBest = t;
        }
        if (h < 0.004) {
          best = 0;
          break;
        }
        t += std.max(h * 0.8, 0.01);
      }
    }
    const cov = 1 - std.smoothstep(0.0, 0.28, best);
    let rgb = d.vec3f(0);
    if (cov > 0.004) {
      const pc = p + r * tBest;
      const n = calcNormalBell(pc, 0.01);
      const lit = std.min(spotLight(pc), 1);
      const up = 0.5 + 0.5 * n.y;
      const rim = std.pow(1 - std.clamp(std.dot(n, std.neg(r)), 0, 1), 2);
      const base = d.vec3f(0.62, 0.42, 0.18); // brass
      rgb = base * BULB * (0.05 + lit * (0.25 + 0.75 * up) + 0.5 * rim * lit);
    }
    return d.vec4f(rgb, cov);
  };

  const FLOOR_ALBEDO = 0.733; // #bbb: the desk is light grey, not white

  const floorShade = (p: d.v3f) => {
    'use gpu';
    const dr = std.length(p.xz);
    let res = d.f32(1.04);
    if (dr < 3.8) {
      // The dome's soft shadow and the contact darkening hugging its base, in closed form:
      // the lamp is nearly overhead, so the shadow is a soft blob nudged away from the light.
      // traced soft shadow toward the lamp: a penumbra that widens away from the bell
      let sh = d.f32(1);
      if (dr < 2.6) {
        const toLamp = std.normalize(d.vec3f(0, LAMP_H, 0) - p);
        // a big soft lamp: wide penumbra, so the shadow reads as a gentle pool of darkness
        sh = shadowBellSoft(p + d.vec3f(0, 0.004, 0), toLamp);
      }
      const ao = 1 - 0.75 * std.exp(-std.max(dr - BASE_R, 0) * 4.5);
      const contact = 1 - 0.38 * std.exp(-std.max(dr - BASE_R, 0) * 4.0);
      res = 0.66 * ao * contact + 0.38 * sh;
    }
    // the counter board stands on the floor: contact darkening + a soft cast shadow behind it
    const stk = frame.$.stack > 0.5;
    const halfW = std.select(HALF_W, ROW_HALF, stk);
    const dxo = std.max(std.abs(p.x + frame.$.cshift) - halfW, 0);
    const dzo = std.max(std.abs(p.z - (CTR.z - 0.09)) - 0.12, 0);
    const edge = std.length(d.vec2f(dxo, dzo));
    let occl = 1 - 0.4 * std.exp(-edge * 5.0);
    const tl = (CTR.z - p.z) / KEY_DIR.z;
    const h = KEY_DIR.y * tl;
    const x = p.x + KEY_DIR.x * tl + frame.$.cshift;
    const pen = 0.15 + 0.25 * std.max(h, 0);
    const top = std.select(CTR.cardH, 3 * CTR.cardH + 2 * (ROWP - CTR.cardH), stk);
    const sH = std.smoothstep(-0.3, 0.3, h) * (1 - std.smoothstep(top - pen, top + pen, h));
    const sX = 1 - std.smoothstep(halfW - pen, halfW + pen, std.abs(x));
    occl = occl * (1 - 0.26 * sH * sX);
    const ab = frame.$.bgAmb;
    const litMain = (1 - ab) * std.min(spotLight(p), 1);
    const litBulb = spot2Cone(p) * 0.3;
    // the warm light the polished brass throws onto the floor (a static, baked texture)
    const cuv = p.xz / (2 * CAU_R) + 0.5;
    const cs = std.textureSampleLevel(causticSampled.$, causticSampler.$, cuv, 0).x;
    const edgeDist = std.min(std.min(cuv.x, 1 - cuv.x), std.min(cuv.y, 1 - cuv.y));
    const inGrid = std.smoothstep(0, 0.12, edgeDist); // fade out toward the grid border: no visible square
    // ambient is the same everywhere, exactly the backdrop's level, so the floor melts into the dark
    const u = frame.$;
    const vv = p - u.camPos;
    const view = vv / std.length(vv);
    // melamine: a smooth laminate with a very fine speckle, and a bloom of settled dust
    const vdist = std.length(vv);
    const fpz = (vdist * 2 * u.tanHalf) / u.res.y / std.max(std.abs(view.y), 0.03);
    const speckFade = 1 - std.smoothstep(0.004, 0.02, fpz);
    const speck = vnoise(p.xz * 70.0) - 0.5 + 0.5 * (vnoise(p.xz * 160.0 + d.vec2f(7.3, 1.9)) - 0.5);
    const dust = 0.6 * vnoise(p.xz * 2.3) + 0.4 * vnoise(p.xz * 9.0 + d.vec2f(3.1, 8.7)) - 0.5;
    const wearMul = 1 + 0.045 * speck * speckFade + 0.06 * dust;
    let col =
      d.vec3f(ab * 1.04 * 0.82) + BULB * (litMain + litBulb) * (res * 0.82 * occl) * FLOOR_ALBEDO * wearMul + BULB * cs * inGrid;

    // a glossy, blurred reflection of the bell, strongest at grazing angles
    if (dr < 4.5 && litMain > 0.002) {
      const rr = d.vec3f(view.x, -view.y, view.z);
      const fres = 0.05 + 0.95 * std.pow(1 - rr.y, 5);
      const refl = deskReflection(p, rr);
      const wRef = std.min(fres * 3.2, 0.7) * refl.w * std.min(litMain, 1);
      col = col * (1 - wRef) + refl.xyz * 2.2 * wRef; // a mirror replaces part of what is under it
    }
    return col;
  };

  // --------------------------------------------------------------------------
  // caustics: light the polished brass throws onto the floor.
  // 1. clear, 2. splat photons (lamp -> bell -> floor, atomically), 3. blur into a texture.

  const photonGrid = root.createMutable(d.arrayOf(d.atomic(d.u32), CAU_N * CAU_N));
  const causticTexture = root
    .createTexture({ size: [CAU_N, CAU_N], format: 'rgba16float' })
    .$usage('sampled', 'storage');
  const causticSampled = causticTexture.createView(d.texture2d(d.f32));
  const causticSampler = root.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  });
  const causticLayout = tgpu.bindGroupLayout({
    out: { storageTexture: d.textureStorage2d('rgba16float', 'write-only') },
  });
  const causticGroup = root.createBindGroup(causticLayout, { out: causticTexture });

  const clearPhotons = tgpu.computeFn({
    workgroupSize: [64],
    in: { gid: d.builtin.globalInvocationId },
  })(({ gid }) => {
    'use gpu';
    if (gid.x >= CAU_N * CAU_N) {
      return;
    }
    std.atomicStore(photonGrid.$[gid.x], 0);
  });

  const splatPhotons = tgpu.computeFn({
    workgroupSize: [8, 8],
    in: { gid: d.builtin.globalInvocationId },
  })(({ gid }) => {
    'use gpu';
    const jit = d.vec2f(hash21(d.vec2f(gid.xy)), hash21(d.vec2f(gid.yx) + d.vec2f(17.3, 5.1)));
    const f = (d.vec2f(gid.xy) + jit) / CAU_PH;
    const o = d.vec3f((f.x * 2 - 1) * CAU_EMIT, CAU_PLANE_Y, (f.y * 2 - 1) * CAU_EMIT);
    const rd = std.normalize(o - d.vec3f(0, LAMP_H, 0));

    // bounding sphere of the bell
    const bc = o - d.vec3f(0, 0.72, 0);
    const bq = std.dot(bc, rd);
    const bdisc = bq * bq - (std.dot(bc, bc) - 1.58 * 1.58);
    if (bdisc <= 0) {
      return;
    }
    const sq = std.sqrt(bdisc);
    let t = std.max(-bq - sq, 0);
    const tEnd = -bq + sq;
    let hit = false;
    let mat = d.f32(0);
    for (let i = 0; i < 56; i++) {
      const m = bellMap(o + rd * t, 0, d.vec2f(0, 0), 0, 1); // the bell at rest
      if (m.x < 0.002) {
        hit = true;
        mat = m.y;
        break;
      }
      t += m.x * 0.95;
      if (t > tEnd) {
        break;
      }
    }
    if (!hit || mat > 2.5 || (mat > 1.5 && mat < 2.5)) {
      return;
    }
    const p = o + rd * t;
    const n = calcNormalBell(p, 0.003);
    const r = std.reflect(rd, n);
    if (r.y > -0.03) {
      return;
    }
    const tf = -p.y / r.y;
    const h = p + r * tf;
    const cu = (h.xz / (2 * CAU_R) + 0.5) * CAU_N;
    if (cu.x < 0 || cu.y < 0 || cu.x >= CAU_N || cu.y >= CAU_N) {
      return;
    }
    const nv = std.clamp(std.dot(n, std.neg(rd)), 0, 1);
    const fres = 0.62 + 0.38 * std.pow(1 - nv, 5);
    const tanT = std.length(o.xz) / (LAMP_H - CAU_PLANE_Y);
    const lampI = 1 - std.smoothstep(0.27, 0.33, tanT); // the resting spot cone
    const w = fres * lampI * std.sqrt(lampI);
    const idx = d.u32(cu.y) * d.u32(CAU_N) + d.u32(cu.x);
    std.atomicAdd(photonGrid.$[idx], d.u32(w * CAU_FIX));
  });

  const resolvePhotons = tgpu.computeFn({
    workgroupSize: [8, 8],
    in: { gid: d.builtin.globalInvocationId },
  })(({ gid }) => {
    'use gpu';
    // density probe: dense areas (the bright fan near the bell) get a tight kernel,
    // sparse areas get a wide one so photon noise melts away
    let dens = d.f32(0);
    for (let j = -1; j <= 1; j++) {
      for (let i = -1; i <= 1; i++) {
        const x = std.clamp(d.i32(gid.x) + i, 0, CAU_N - 1);
        const y = std.clamp(d.i32(gid.y) + j, 0, CAU_N - 1);
        dens += d.f32(std.atomicLoad(photonGrid.$[d.u32(y) * d.u32(CAU_N) + d.u32(x)])) / CAU_FIX;
      }
    }
    const sig2 = std.select(d.f32(60), d.f32(8), dens > 60);
    let sum = d.f32(0);
    let wsum = d.f32(0);
    for (let j = -12; j <= 12; j++) {
      for (let i = -12; i <= 12; i++) {
        const x = d.i32(gid.x) + i;
        const y = d.i32(gid.y) + j;
        if (x >= 0 && y >= 0 && x < CAU_N && y < CAU_N) {
          const wgt = std.exp(-d.f32(i * i + j * j) / sig2);
          sum += d.f32(std.atomicLoad(photonGrid.$[d.u32(y) * d.u32(CAU_N) + d.u32(x)])) * wgt;
          wsum += wgt;
        }
      }
    }
    // photons -> radiance: (photon area / cell area) * lamp strength
    const radiance = (sum / std.max(wsum, 1) / CAU_FIX) * (((2 * CAU_EMIT) / CAU_PH / ((2 * CAU_R) / CAU_N)) ** 2) * 9.5;
    std.textureStore(causticLayout.$.out, d.vec2u(gid.x, gid.y), d.vec4f(radiance, 0, 0, 1));
  });

  const clearPipeline = root.createComputePipeline({ compute: clearPhotons });
  const splatPipeline = root.createComputePipeline({ compute: splatPhotons });
  const resolveCausticPipeline = root.createComputePipeline({ compute: resolvePhotons });

  /** Bake once: this is a static texture, never recomputed. */
  let baked = false;
  function bakeCaustics() {
    if (baked) return;
    baked = true;
    const encoder = root.createCommandEncoder();
    clearPipeline.with(encoder).dispatchWorkgroups(Math.ceil((CAU_N * CAU_N) / 64));
    splatPipeline.with(encoder).dispatchWorkgroups(CAU_PH / 8, CAU_PH / 8);
    resolveCausticPipeline.with(encoder).with(causticGroup).dispatchWorkgroups(CAU_N / 8, CAU_N / 8);
    encoder.submit();
  }

  // --------------------------------------------------------------------------
  // pass 1: the studio. `trace` shades one ray through screen position `uv`; the
  // resolve pass calls it again with sub-pixel offsets wherever an edge needs it.

  const trace = (uv: d.v2f) => {
    'use gpu';
    const u = frame.$;
    const aspect = u.res.x / u.res.y;
    const ndc = d.vec2f(uv.x * 2 - 1, 1 - uv.y * 2);
    const ro = u.camPos;
    const rd = std.normalize(
      u.camFwd + u.camRight * (ndc.x * aspect * u.tanHalf) + u.camUp * (ndc.y * u.tanHalf),
    );

    let tFloor = d.f32(120);
    if (rd.y < -0.00005) {
      tFloor = std.min(-ro.y / rd.y, 120);
    }

    let tHit = d.f32(1e9);
    let mat = d.f32(0);

    // --- bell: ray vs bounding sphere, then sphere-trace inside it
    const bc = ro - d.vec3f(0, 0.72, 0);
    const bq = std.dot(bc, rd);
    const bdisc = bq * bq - (std.dot(bc, bc) - 1.58 * 1.58);
    if (bdisc > 0) {
      const sq = std.sqrt(bdisc);
      let tb = std.max(-bq - sq, 0);
      const tbEnd = std.min(-bq + sq, tFloor + 0.2);
      for (let i = 0; i < 90; i++) {
        if (tb > tbEnd) {
          break;
        }
        const r = bellMap(ro + rd * tb, u.press, u.tilt, u.lift, 1);
        if (r.x < 0.0004 + 0.00025 * tb) {
          tHit = tb;
          mat = r.y;
          break;
        }
        tb += r.x * 0.95;
      }
    }

    // --- counter: slab test, then sphere-trace between the faces
    const inv = d.vec3f(1) / (rd + d.vec3f(1e-6));
    const stk = u.stack > 0.5;
    const cyc = std.select(CTR.y, CTR.cardH * 0.5 + ROWP, stk);
    const chy = std.select(CTR.cardH * 0.5 + 0.05, ROWP + CTR.cardH * 0.5 + 0.05, stk);
    const chx = std.select(HALF_W + 0.1, ROW_HALF + 0.2, stk);
    const cmin = d.vec3f(-chx - u.cshift, cyc - chy, CTR.z - 0.4);
    const cmax = d.vec3f(chx - u.cshift, cyc + chy, CTR.z + 0.4);
    const t1 = (cmin - ro) * inv;
    const t2 = (cmax - ro) * inv;
    const tn = std.min(t1, t2);
    const tf = std.max(t1, t2);
    const tcNear = std.max(tn.x, std.max(tn.y, tn.z));
    const tcFar = std.min(tf.x, std.min(tf.y, tf.z));
    if (tcNear < tcFar && tcFar > 0 && tcNear < tHit) {
      let tc = std.max(tcNear, 0);
      const tcEnd = std.min(tcFar, tHit);
      for (let i = 0; i < 52; i++) {
        if (tc > tcEnd) {
          break;
        }
        const r = mapCounter(ro + rd * tc);
        if (r.x < 0.0004 + 0.00025 * tc) {
          tHit = tc;
          mat = r.y;
          break;
        }
        tc += r.x * 0.95;
      }
    }

    let col = d.vec3f(1.04 * 0.82 * u.bgAmb);
    let depth = d.f32(tFloor);
    if (tHit < tFloor) {
      const p = ro + rd * tHit;
      depth = tHit;
      if (mat < 3.5) {
        col = shadeBell(p, rd, mat, tHit);
      } else {
        col = shadeCounter(p, rd, mat, tHit);
      }
    } else if (tFloor < 119) {
      col = floorShade(ro + rd * tFloor);
    }
    return d.vec4f(col, depth);
  };

  const scenePipeline = root.createRenderPipeline({
    vertex: common.fullScreenTriangle,
    fragment: tgpu.fragmentFn({ in: { uv: d.vec2f }, out: d.vec4f })(({ uv }) => {
      'use gpu';
      return trace(uv);
    }),
    targets: { format: 'rgba16float' },
  });

  // --------------------------------------------------------------------------
  // pass 2: adaptive edge supersampling

  // size typed as [number, number] so resize() can swap in targets of any size
  const makeTarget = (width: number, height: number) =>
    root.createTexture({ size: [width, height], format: 'rgba16float' }).$usage('sampled', 'render');
  const postLayout = tgpu.bindGroupLayout({ scene: { texture: d.texture2d(d.f32) } });
  let sceneTexture = makeTarget(4, 4);
  let resolvedTexture = makeTarget(4, 4);
  let sceneGroup = root.createBindGroup(postLayout, { scene: sceneTexture });
  let resolvedGroup = root.createBindGroup(postLayout, { scene: resolvedTexture });
  let sceneRender = sceneTexture.createView('render');
  let resolvedRender = resolvedTexture.createView('render');
  const linearSampler = root.createSampler({ magFilter: 'linear', minFilter: 'linear' });

  const luma = (c: d.v3f) => {
    'use gpu';
    return std.dot(c, d.vec3f(0.299, 0.587, 0.114));
  };

  const resolvePipeline = root.createRenderPipeline({
    vertex: common.fullScreenTriangle,
    fragment: tgpu.fragmentFn({ in: { uv: d.vec2f }, out: d.vec4f })(({ uv }) => {
      'use gpu';
      const u = frame.$;
      const texel = d.vec2f(1) / u.res;
      const c = std.textureSampleLevel(postLayout.$.scene, linearSampler.$, uv, 0);
      const n1 = std.textureSampleLevel(postLayout.$.scene, linearSampler.$, uv + d.vec2f(texel.x, 0), 0);
      const n2 = std.textureSampleLevel(postLayout.$.scene, linearSampler.$, uv - d.vec2f(texel.x, 0), 0);
      const n3 = std.textureSampleLevel(postLayout.$.scene, linearSampler.$, uv + d.vec2f(0, texel.y), 0);
      const n4 = std.textureSampleLevel(postLayout.$.scene, linearSampler.$, uv - d.vec2f(0, texel.y), 0);
      // second differences: a sloping plane (the floor) has none, a silhouette has a lot
      const dd = std.max(std.abs(n1.w + n2.w - 2 * c.w), std.abs(n3.w + n4.w - 2 * c.w));
      const lc = luma(c.xyz);
      const dl = std.max(
        std.max(std.abs(luma(n1.xyz) - lc), std.abs(luma(n2.xyz) - lc)),
        std.max(std.abs(luma(n3.xyz) - lc), std.abs(luma(n4.xyz) - lc)),
      );

      let acc = c.xyz * 1.0;
      let dacc = c.w * 1.0;
      let cnt = d.f32(1);
      // how strong is this edge? weak ones get half the samples
      const strength = std.max(dd / (0.004 * c.w + 0.002), std.select(d.f32(0), dl / 0.09, c.w < 10));
      const nSamples = std.select(u.aaSamples * 0.5, u.aaSamples, strength > 3);
      if (strength > 1) {
        const px = uv * u.res;
        const shift = hash21(px);
        for (let i = 0; i < 40; i++) {
          if (d.f32(i) >= nSamples) {
            break;
          }
          const fi = d.f32(i) + 1;
          const off = std.fract(d.vec2f(0.5) + d.vec2f(0.7548776662, 0.569840291) * fi + shift) - 0.5;
          const s = trace(uv + off * texel);
          acc += s.xyz;
          dacc += s.w;
          cnt += 1;
        }
      }
      return d.vec4f(acc / cnt, dacc / cnt);
    }),
    targets: { format: 'rgba16float' },
  });

  // --------------------------------------------------------------------------
  // pass 3: depth of field (the rack focus), tone mapping

  const cocOf = (depth: number, focus: number, scale: number) => {
    'use gpu';
    const u = frame.$;
    const far = (u.cocFar * (depth - focus)) / depth;
    const near = (u.cocNear * (focus - depth)) / depth;
    return std.clamp(std.select(near, far, depth > focus), 0, 14) * scale;
  };

  const compositeLayout = tgpu.bindGroupLayout({
    scene: { texture: d.texture2d(d.f32) },
    dof: { texture: d.texture2d(d.f32) },
    down: { texture: d.texture2d(d.f32) },
  });

  // Pre-filter to half resolution (a 4x4 tent), so the gather averages smooth pixels, not sparkle.
  const downPipeline = root.createRenderPipeline({
    vertex: common.fullScreenTriangle,
    fragment: tgpu.fragmentFn({ in: { uv: d.vec2f }, out: d.vec4f })(({ uv }) => {
      'use gpu';
      const o = d.vec2f(1) / frame.$.res;
      return (
        (std.textureSampleLevel(postLayout.$.scene, linearSampler.$, uv + d.vec2f(o.x, o.y), 0) +
          std.textureSampleLevel(postLayout.$.scene, linearSampler.$, uv + d.vec2f(-o.x, o.y), 0) +
          std.textureSampleLevel(postLayout.$.scene, linearSampler.$, uv + d.vec2f(o.x, -o.y), 0) +
          std.textureSampleLevel(postLayout.$.scene, linearSampler.$, uv + d.vec2f(-o.x, -o.y), 0)) *
        0.25
      );
    }),
    targets: { format: 'rgba16float' },
  });

  // The heavy part of the blur: a gather run at HALF resolution (a quarter of the pixels),
  // which the composite below blends back in wherever a pixel is out of focus.
  const dofPipeline = root.createRenderPipeline({
    vertex: common.fullScreenTriangle,
    fragment: tgpu.fragmentFn({ in: { uv: d.vec2f }, out: d.vec4f })(({ uv }) => {
      'use gpu';
      const u = frame.$;
      const texel = d.vec2f(1) / u.res; // offsets are in full-resolution pixels
      const centre = std.textureSampleLevel(postLayout.$.scene, linearSampler.$, uv, 0);
      const cocC = cocOf(centre.w, u.focus, u.cocScale);
      const maxR = 12 * u.cocScale;

      // interleaved gradient noise rotates the spiral per pixel
      const px = uv * u.res;
      const ign = std.fract(52.9829189 * std.fract(0.06711056 * px.x + 0.00583715 * px.y));
      const rot = ign * 6.2831853;

      // cheap probe: skip the gather where the neighbourhood is flat colour or all in focus
      let probeDiff = d.f32(0);
      let probeCoc = cocC;
      for (let j = 0; j < 8; j++) {
        const pa = d.f32(j) * 0.7853982 + 0.3;
        const pr = std.select(d.f32(1), d.f32(0.5), j % 2 === 1) * maxR;
        const ps = std.textureSampleLevel(
          postLayout.$.scene,
          linearSampler.$,
          uv + d.vec2f(std.cos(pa), std.sin(pa)) * pr * texel,
          0,
        );
        const pd = std.abs(ps.xyz - centre.xyz);
        probeDiff = std.max(probeDiff, std.max(pd.x, std.max(pd.y, pd.z)));
        probeCoc = std.max(probeCoc, cocOf(ps.w, u.focus, u.cocScale));
      }

      let acc = centre.xyz * 1.0;
      let wsum = d.f32(1);
      if (probeDiff > 0.006 && probeCoc > 0.5) {
        for (let i = 0; i < 44; i++) {
          const fi = d.f32(i) + 0.5;
          const rr = std.sqrt(fi / 44) * maxR;
          const a = fi * 2.3999632 + rot;
          const off = d.vec2f(std.cos(a), std.sin(a)) * rr;
          const s = std.textureSampleLevel(postLayout.$.scene, linearSampler.$, uv + off * texel, 0);
          let cocS = cocOf(s.w, u.focus, u.cocScale);
          // background samples may not bleed over sharper foreground pixels
          if (s.w > centre.w + 0.15) {
            cocS = std.min(cocS, cocC + 0.5);
          }
          const w = std.smoothstep(rr - 0.7, rr + 0.7, cocS);
          acc += s.xyz * w;
          wsum += w;
        }
      }
      return d.vec4f(acc / wsum, 1);
    }),
    targets: { format: 'rgba16float' },
  });

  // full-resolution composite: sharp where in focus, the half-res blur where not; tone map, vignette
  const postPipeline = root.createRenderPipeline({
    vertex: common.fullScreenTriangle,
    fragment: tgpu.fragmentFn({ in: { uv: d.vec2f }, out: d.vec4f })(({ uv }) => {
      'use gpu';
      const u = frame.$;
      const px = uv * u.res;
      const centre = std.textureSampleLevel(compositeLayout.$.scene, linearSampler.$, uv, 0);
      // four taps across the half-res blur melt away its per-pixel gather grain
      const o = d.vec2f(1.5) / u.res;
      const blurred =
        (std.textureSampleLevel(compositeLayout.$.dof, linearSampler.$, uv + d.vec2f(o.x, o.y), 0) +
          std.textureSampleLevel(compositeLayout.$.dof, linearSampler.$, uv + d.vec2f(-o.x, o.y), 0) +
          std.textureSampleLevel(compositeLayout.$.dof, linearSampler.$, uv + d.vec2f(o.x, -o.y), 0) +
          std.textureSampleLevel(compositeLayout.$.dof, linearSampler.$, uv + d.vec2f(-o.x, -o.y), 0)) *
        0.25;
      const cocC = cocOf(centre.w, u.focus, u.cocScale);
      const wB = std.smoothstep(0.3, 1.6, cocC);
      let c = centre.xyz + (blurred.xyz - centre.xyz) * wB;

      // film: bloom round the brightest highlights, and a faint warm halation round the pool of light.
      // Both read the half-res frame, and only from things nearer than the counter (it is left alone).
      {
        const h = d.vec2f(2) / u.res; // one half-res texel
        const limit = std.length(u.camPos - d.vec3f(0, CTR.y, CTR.z)) - 2.0;
        let bloom = d.vec3f(0);
        let halo = d.vec3f(0);
        for (let j = 0; j < 6; j++) {
          const a = d.f32(j) * 1.0471976 + 0.3;
          const dir = d.vec2f(std.cos(a), std.sin(a));
          const s1 = std.textureSampleLevel(compositeLayout.$.down, linearSampler.$, uv + dir * h * 5.0, 0);
          const s2 = std.textureSampleLevel(compositeLayout.$.down, linearSampler.$, uv + dir * h * 13.0, 0);
          bloom += std.max(s1.xyz - 0.8, d.vec3f(0)) * std.select(d.f32(0), d.f32(1), s1.w < limit);
          bloom += std.max(s2.xyz - 0.8, d.vec3f(0)) * std.select(d.f32(0), d.f32(1), s2.w < limit);
        }
        for (let j = 0; j < 8; j++) {
          const a = d.f32(j) * 0.7853982 + 0.1;
          const dir = d.vec2f(std.cos(a), std.sin(a));
          const s3 = std.textureSampleLevel(compositeLayout.$.down, linearSampler.$, uv + dir * h * 26.0, 0);
          halo += std.max(s3.xyz - 0.25, d.vec3f(0)) * std.select(d.f32(0), d.f32(1), s3.w < limit);
        }
        c = c + bloom * (0.5 / 12.0) + halo * d.vec3f(1.0, 0.62, 0.32) * (0.12 / 8.0);
      }

      // soft shoulder so the whites land exactly on paper-white, not clipped
      const over = std.max(c - 0.82, d.vec3f(0));
      c = std.min(c, d.vec3f(0.82)) + 0.18 * std.tanh(over / 0.18);

      // fade in from white
      c = c * u.fade;

      // static, very light dither (stops banding without shimmering)
      // dither only where there is light, so true black stays true black
      const g = (hash21(px) - 0.5) * 0.006 * std.clamp(std.max(c.x, std.max(c.y, c.z)) * 60, 0, 1);
      c += d.vec3f(g);

      let srgb = std.pow(std.clamp(c, d.vec3f(0), d.vec3f(1)), d.vec3f(1 / 2.2));

      // studio light fall-off: the white relaxes to a soft cool grey toward the corners
      const pp = (uv - d.vec2f(0.5, 0.47)) * 2;
      const rr = std.length(d.vec2f(pp.x * 0.85, pp.y)) / 1.35;
      const vig = std.smoothstep(0.18, 1.0, rr);
      srgb = srgb * d.vec3f(1 - 0.18 * vig, 1 - 0.175 * vig, 1 - 0.16 * vig);
      return d.vec4f(srgb, 1);
    }),
    targets: { format: presentationFormat },
  });

  // The finished frame is kept; idle frames only copy it to the screen and redraw the motes.
  // The camera's film look lives here so it stays alive on idle frames: lateral colour fringing
  // toward the edges, a live grain, and the lamp's slow breathing.
  const presentPipeline = root.createRenderPipeline({
    vertex: common.fullScreenTriangle,
    fragment: tgpu.fragmentFn({ in: { uv: d.vec2f }, out: d.vec4f })(({ uv }) => {
      'use gpu';
      const u = frame.$;
      let c = std.textureSampleLevel(postLayout.$.scene, linearSampler.$, uv, 0).xyz;
      {
        const dir = uv - d.vec2f(0.5);
        const off = dir * (0.0034 * std.length(dir));
        c.x = std.textureSampleLevel(postLayout.$.scene, linearSampler.$, uv + off, 0).x;
        c.z = std.textureSampleLevel(postLayout.$.scene, linearSampler.$, uv - off, 0).z;
        // grain: new every 1/24 s, two uniform samples summed so it is soft-edged
        const px = uv * u.res;
        const f = std.floor(u.time * 24.0);
        const n = hash21(px + d.vec2f(f * 37.1, f * 17.3)) + hash21(px * 1.7 + d.vec2f(f * 11.9, f * 53.7)) - 1.0;
        const lum0 = std.dot(c, d.vec3f(0.299, 0.587, 0.114));
        c = c + d.vec3f(n * 0.045 * std.smoothstep(0.004, 0.09, lum0));
      }
      {
        // the lamp breathes a hair: only where there is light to breathe
        const lum = std.dot(c, d.vec3f(0.299, 0.587, 0.114));
        c = c * (1 + u.breath * std.smoothstep(0.05, 0.45, lum));
      }
      return d.vec4f(c, 1);
    }),
    targets: { format: presentationFormat },
  });

  // --------------------------------------------------------------------------
  // dust motes: drifting specks that only show where the lamps reach. Drawn additively
  // over the resolved frame (depth-tested against the scene), then blurred by the DOF.

  const MOTES = 260;
  const PUFFS = 36; // dust shaken off the desk (28) and specks lifted off the brass (8) when it is struck
  // hdrTexture: the resolved frame plus light shafts. dofTexture: its half-res blur.
  // finalTexture: the finished, tone-mapped frame (screen format), kept for idle frames.
  let hdrTexture = makeTarget(4, 4);
  let hdrRender = hdrTexture.createView('render');
  let downTexture = makeTarget(4, 4);
  let downRender = downTexture.createView('render');
  let downGroup = root.createBindGroup(postLayout, { scene: downTexture });
  let dofTexture = makeTarget(4, 4);
  let dofRender = dofTexture.createView('render');
  let compositeGroup = root.createBindGroup(compositeLayout, { scene: hdrTexture, dof: dofTexture, down: downTexture });
  let hdrGroup = root.createBindGroup(postLayout, { scene: hdrTexture });
  const makeFinal = (width: number, height: number) =>
    root.createTexture({ size: [width, height], format: presentationFormat as 'rgba8unorm' }).$usage('sampled', 'render');
  let finalTexture = makeFinal(4, 4);
  let finalRender = finalTexture.createView('render');
  let finalGroup = root.createBindGroup(postLayout, { scene: finalTexture });

  // The light shafts are smooth, so they are marched at half resolution against the
  // scene depth, then added back in the blit with a bilinear upsample.
  let beamTexture = makeTarget(4, 4);
  let beamRender = beamTexture.createView('render');
  const blitLayout = tgpu.bindGroupLayout({
    scene: { texture: d.texture2d(d.f32) },
    beam: { texture: d.texture2d(d.f32) },
  });
  let blitGroup = root.createBindGroup(blitLayout, { scene: resolvedTexture, beam: beamTexture });

  const beamPipeline = root.createRenderPipeline({
    vertex: common.fullScreenTriangle,
    fragment: tgpu.fragmentFn({ in: { uv: d.vec2f }, out: d.vec4f })(({ uv }) => {
      'use gpu';
      const u = frame.$;
      const aspect = u.res.x / u.res.y;
      const ndc = d.vec2f(uv.x * 2 - 1, 1 - uv.y * 2);
      const ro = u.camPos;
      const rd = std.normalize(
        u.camFwd + u.camRight * (ndc.x * aspect * u.tanHalf) + u.camUp * (ndc.y * u.tanHalf),
      );
      const depth = std.min(std.textureSampleLevel(postLayout.$.scene, linearSampler.$, uv, 0).w, 48);
      const px = uv * u.res;
      const seed = std.fract(52.9829189 * std.fract(0.06711056 * px.x + 0.00583715 * px.y));
      let light = BULB * beamMain(ro, rd, depth, seed);
      if (u.spot2Int > 0.002) {
        light += BULB * beamScatter(ro, rd, depth, seed);
      }
      return d.vec4f(light, 0);
    }),
    targets: { format: 'rgba16float' },
  });

  const blitPipeline = root.createRenderPipeline({
    vertex: common.fullScreenTriangle,
    fragment: tgpu.fragmentFn({ in: { uv: d.vec2f }, out: d.vec4f })(({ uv }) => {
      'use gpu';
      const base = std.textureSampleLevel(blitLayout.$.scene, linearSampler.$, uv, 0);
      const beam = std.textureSampleLevel(blitLayout.$.beam, linearSampler.$, uv, 0);
      return d.vec4f(base.xyz + beam.xyz, base.w);
    }),
    targets: { format: 'rgba16float' },
  });

  const motePipeline = root.createRenderPipeline({
    vertex: ({ $vertexIndex: vi, $instanceIndex: ii }) => {
      'use gpu';
      const u = frame.$;
      const id = d.f32(ii);
      const h1 = hash11(id * 1.37 + 1.0);
      const h2 = hash11(id * 2.11 + 7.0);
      const h3 = hash11(id * 3.73 + 13.0);
      const h4 = hash11(id * 5.19 + 3.0);
      const t = u.time;
      let p = d.vec3f(
        -9 + 18 * h1 + std.sin(t * 0.11 * (0.6 + h4) + id) * 0.9,
        0.2 + 6.2 * h2 + std.sin(t * 0.08 * (0.5 + h1) + id * 1.7) * 0.55,
        -9 + 16 * h3 + std.cos(t * 0.09 * (0.6 + h2) + id * 2.3) * 0.9,
      );
      let rad = 0.006 + 0.009 * h4 * h4;
      let life = d.f32(1);
      let puff = d.f32(0);
      if (id >= MOTES) {
        // a strike: dust jumps off the desk round the base, and a few specks lift off the brass
        puff = 1;
        const kk = id - MOTES;
        const g1 = hash11(kk * 1.91 + 3.0);
        const g2 = hash11(kk * 4.7 + 1.0);
        const g3 = hash11(kk * 7.3 + 5.0);
        const age = std.max(u.strike - 0.02 - g3 * 0.05, 0);
        const ang = g1 * 6.2831853;
        if (kk < 28) {
          const out = 1.22 + 0.12 * g2 + (0.5 + 1.1 * g3) * (1 - std.exp(-age * 2.4));
          const up = 0.03 + (0.15 + 0.45 * g2) * (1 - std.exp(-age * 1.4));
          p = d.vec3f(std.cos(ang) * out, up, std.sin(ang) * out);
          rad = 0.05 + 0.07 * (1 - std.exp(-age * 1.2)); // puffs swell as they thin out
          life = std.smoothstep(0.0, 0.06, age) * (1 - std.smoothstep(0.3, 1.5 + g3, age));
        } else {
          const out = 0.62 + 0.18 * g2 + 0.12 * (1 - std.exp(-age * 0.8));
          const up = 0.75 + 0.7 * g3 + 0.55 * (1 - std.exp(-age * 0.9));
          p = d.vec3f(std.cos(ang) * out, up, std.sin(ang) * out);
          rad = 0.012;
          life = std.smoothstep(0.0, 0.05, age) * (1 - std.smoothstep(0.8, 2.6, age));
        }
      }
      const v = p - u.camPos;
      const z = std.dot(v, u.camFwd);
      const aspect = u.res.x / u.res.y;
      const x = std.dot(v, u.camRight);
      const y = std.dot(v, u.camUp);
      const zc = std.max(z, 0.5);
      const ndc = d.vec2f(x / (zc * u.tanHalf * aspect), y / (zc * u.tanHalf));

      // size: never below ~0.9px so tiny far motes don't flicker; dim them by the lost area.
      // They are drawn after the depth-of-field pass, so each carries its own defocus: out of
      // focus it grows and spreads its light over the larger disc.
      const radPx = (rad / (zc * u.tanHalf)) * 0.5 * u.res.y;
      const baseR = std.max(radPx, 0.9);
      const blurPx = cocOf(std.length(v), u.focus, u.cocScale) * 0.7;
      const sizePx = std.sqrt(baseR * baseR + blurPx * blurPx);
      let dim = (baseR / sizePx) * (baseR / sizePx);
      if (radPx < 0.9) {
        dim = dim * (radPx / 0.9) * (radPx / 0.9);
      }
      const ry = sizePx / (0.5 * u.res.y);
      const rx = ry / aspect;

      const k = d.f32(vi);
      const corner = d.vec2f(
        std.select(d.f32(-1), d.f32(1), k === 1 || k === 4 || k === 5),
        std.select(d.f32(-1), d.f32(1), k === 2 || k === 3 || k === 5),
      );

      const main = spotLight(p);
      const beam = spot2Cone(p);
      const twinkle = 0.55 + 0.45 * std.sin(t * (0.7 + 1.6 * h3) + id * 5.0);
      const gain = std.select(d.f32(1), d.f32(1.3), puff > 0.5);
      const bright = (main * 0.55 + beam * 1.3) * std.select(twinkle, d.f32(1), puff > 0.5) * dim * life * gain;
      const warmAmt = beam / std.max(main * 0.55 + beam, 0.0001);
      const tint = BULB;
      const visible = std.select(d.f32(0), d.f32(1), z > 0.6);
      return {
        $position: d.vec4f(ndc + corner * d.vec2f(rx, ry), 0.5, 1),
        quad: corner,
        glow: tint * bright * visible,
        dist: std.length(v),
      };
    },
    fragment: ({ quad, glow, dist, $position }) => {
      'use gpu';
      const u = frame.$;
      const scene = std.textureSampleLevel(postLayout.$.scene, linearSampler.$, $position.xy / u.res, 0);
      const r2 = std.dot(quad, quad);
      const fall = std.exp(-r2 * 4.0) * std.step(r2, 1.0) * std.select(d.f32(0), d.f32(1), dist < scene.w);
      // the frame is already tone-mapped: encode the speck for the screen and screen-blend it on
      const lin = std.clamp(glow * fall * u.fade, d.vec3f(0), d.vec3f(1));
      return d.vec4f(std.pow(lin, d.vec3f(1 / 2.2)), 0);
    },
    targets: {
      format: presentationFormat,
      blend: {
        color: { srcFactor: 'one', dstFactor: 'one-minus-src', operation: 'add' },
        alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
      },
    },
  });

  // --------------------------------------------------------------------------

  function resize(width: number, height: number) {
    sceneTexture.destroy();
    resolvedTexture.destroy();
    sceneTexture = makeTarget(width, height);
    resolvedTexture = makeTarget(width, height);
    beamTexture.destroy();
    beamTexture = makeTarget(Math.max(2, Math.ceil(width / 2)), Math.max(2, Math.ceil(height / 2)));
    beamRender = beamTexture.createView('render');
    hdrTexture.destroy();
    hdrTexture = makeTarget(width, height);
    hdrRender = hdrTexture.createView('render');
    hdrGroup = root.createBindGroup(postLayout, { scene: hdrTexture });
    downTexture.destroy();
    downTexture = makeTarget(Math.max(2, Math.ceil(width / 2)), Math.max(2, Math.ceil(height / 2)));
    downRender = downTexture.createView('render');
    downGroup = root.createBindGroup(postLayout, { scene: downTexture });
    dofTexture.destroy();
    dofTexture = makeTarget(Math.max(2, Math.ceil(width / 2)), Math.max(2, Math.ceil(height / 2)));
    dofRender = dofTexture.createView('render');
    compositeGroup = root.createBindGroup(compositeLayout, { scene: hdrTexture, dof: dofTexture, down: downTexture });
    finalTexture.destroy();
    finalTexture = makeFinal(width, height);
    finalRender = finalTexture.createView('render');
    finalGroup = root.createBindGroup(postLayout, { scene: finalTexture });
    sceneGroup = root.createBindGroup(postLayout, { scene: sceneTexture });
    resolvedGroup = root.createBindGroup(postLayout, { scene: resolvedTexture });
    blitGroup = root.createBindGroup(blitLayout, { scene: resolvedTexture, beam: beamTexture });
    sceneRender = sceneTexture.createView('render');
    resolvedRender = resolvedTexture.createView('render');
  }

  // dev-only GPU timing: one shared timestamp query set, a begin/end pair per pass
  const PASS_NAMES = ['scene', 'resolve', 'beam', 'blit', 'down', 'dof', 'post', 'present', 'mote'] as const;
  const querySet =
    import.meta.env.DEV && root.enabledFeatures.has('timestamp-query')
      ? root.createQuerySet('timestamp', 2 * PASS_NAMES.length)
      : null;
  const timed = <P extends { withTimestampWrites: (o: { querySet: NonNullable<typeof querySet>; beginningOfPassWriteIndex: number; endOfPassWriteIndex: number }) => P }>(p: P, i: number): P =>
    querySet ? p.withTimestampWrites({ querySet, beginningOfPassWriteIndex: 2 * i, endOfPassWriteIndex: 2 * i + 1 }) : p;

  return {
    frame,
    resize,
    /** dev: per-pass GPU ms of the last submitted frame(s) */
    async timings(scene = true) {
      if (!querySet || !querySet.available) return null;
      querySet.resolve();
      const ts = (await querySet.read()) as bigint[];
      const first = scene ? 0 : 7; // idle frames start at the present copy
      // Apple GPUs report begin-of-pass stamps loosely, so attribute each pass as the gap
      // between consecutive end stamps (passes run in order); `total` = first begin -> last end
      const out: Record<string, number> = {};
      const t0 = ts[2 * first];
      let prev = t0;
      PASS_NAMES.forEach((n, i) => {
        if (i < first) return;
        const e = ts[2 * i + 1];
        out[n] = e > prev ? Number(e - prev) / 1e6 : 0;
        if (e > prev) prev = e;
      });
      out.total = Number(prev - t0) / 1e6;
      return out;
    },
    async compile() {
      await Promise.all([
        clearPipeline.initAsync?.(),
        splatPipeline.initAsync?.(),
        resolveCausticPipeline.initAsync?.(),
        scenePipeline.initAsync(),
        resolvePipeline.initAsync(),
        downPipeline.initAsync?.(),
        dofPipeline.initAsync?.(),
        postPipeline.initAsync(),
        presentPipeline.initAsync?.(),
        blitPipeline.initAsync?.(),
        beamPipeline.initAsync?.(),
        motePipeline.initAsync?.(),
      ]);
    },
    /** `scene` false = idle frame: reuse the last resolved image and only redraw the motes */
    bakeCaustics,
    render(encoder: ReturnType<typeof root.createCommandEncoder>, scene = true, motes = true) {
      if (scene) {
        timed(scenePipeline, 0).with(encoder).withColorAttachment({ view: sceneRender }).draw(3);
        timed(resolvePipeline, 1).with(encoder).with(sceneGroup).withColorAttachment({ view: resolvedRender }).draw(3);
        timed(beamPipeline, 2).with(encoder).with(sceneGroup).withColorAttachment({ view: beamRender }).draw(3);
        timed(blitPipeline, 3).with(encoder).with(blitGroup).withColorAttachment({ view: hdrRender }).draw(3);
        timed(downPipeline, 4).with(encoder).with(hdrGroup).withColorAttachment({ view: downRender }).draw(3);
        timed(dofPipeline, 5).with(encoder).with(downGroup).withColorAttachment({ view: dofRender }).draw(3);
        timed(postPipeline, 6).with(encoder).with(compositeGroup).withColorAttachment({ view: finalRender }).draw(3);
      }
      // every frame: show the finished image, then drift the dust over it
      timed(presentPipeline, 7).with(encoder).with(finalGroup).withColorAttachment({ view: context }).draw(3);
      timed(motePipeline, 8)
        .with(encoder)
        .with(sceneGroup)
        .withColorAttachment({ view: context, loadOp: 'load' })
        .draw(6, motes ? MOTES + PUFFS : 0);
    },
  };
}
