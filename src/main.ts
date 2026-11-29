import tgpu, { common, d } from 'typegpu';
import { BellAudio } from './audio';
import { DIGITS, FlipCounter } from './counter';
import { Net } from './net';
import { createDebugPanel, defaultDebug } from './debug';
import { makeBrassBump } from './bump';
import {
  COUNTER_WIDTH,
  CTR,
  GLYPH_CELL_W,
  GLYPH_COLS,
  GLYPH_ROWS,
  ROWP,
  SLOT_COUNT,
  createRenderer,
} from './scene';

const canvas = document.getElementById('stage') as HTMLCanvasElement;
const countLabel = document.getElementById('count')!;

/* ------------------------------------------------------------------------ */
/*  Glyph atlas: grey numerals for the flip cards                             */
/* ------------------------------------------------------------------------ */

async function makeGlyphAtlas(): Promise<ImageBitmap> {
  const cw = GLYPH_CELL_W;
  const ch = GLYPH_CELL_W * 1.5;
  const c = document.createElement('canvas');
  c.width = cw * GLYPH_COLS;
  c.height = ch * GLYPH_ROWS;
  const g = c.getContext('2d')!;
  g.fillStyle = '#000';
  g.fillRect(0, 0, c.width, c.height);
  g.fillStyle = '#fff';
  g.textAlign = 'center';
  g.textBaseline = 'alphabetic';
  const stack = '"SF Pro Display", "Helvetica Neue", "Inter", "Segoe UI", Arial, sans-serif';
  g.font = `800 ${ch * 0.885}px ${stack}`;
  try {
    await document.fonts.load(`800 ${ch * 0.885}px ${stack}`);
  } catch {
    /* use whatever is there */
  }
  const glyphs = '0123456789,';
  for (let i = 0; i < glyphs.length; i++) {
    const col = i % GLYPH_COLS;
    const row = Math.floor(i / GLYPH_COLS);
    g.fillText(glyphs[i], col * cw + cw / 2, row * ch + ch * 0.8125);
  }
  return createImageBitmap(c);
}

/* ------------------------------------------------------------------------ */
/*  Boot                                                                      */
/* ------------------------------------------------------------------------ */

async function boot() {
  if (!('gpu' in navigator)) {
    document.getElementById('nogpu')!.style.display = 'flex';
    canvas.style.display = 'none';
    return;
  }

  // dev builds ask for GPU timestamps (per-pass profiling via window.__bell.prof)
  const root = await tgpu.init(
    import.meta.env.DEV ? { device: { optionalFeatures: ['timestamp-query'] } } : undefined,
  );
  const context = root.configureContext({ canvas, alphaMode: 'opaque' });
  const format = navigator.gpu.getPreferredCanvasFormat();
  // phones: fewer pixels, a smaller texture and a lighter bake, so it stays smooth
  const mobile =
    matchMedia('(pointer: coarse)').matches || Math.min(screen.width, screen.height) < 700;
  const dbg = defaultDebug(mobile); // debug panel state (also holds the quality knobs it exposes)
  const [atlas, bump] = await Promise.all([makeGlyphAtlas(), makeBrassBump(mobile ? 512 : 1024)]);
  const r = createRenderer(root, context, format, atlas, bump, { photons: mobile ? 1536 : 3072 });

  const audio = new BellAudio();
  const counter = new FlipCounter();
  const net = new Net();
  counter.onLand = () => audio.flap();

  /* -------------------------------- state -------------------------------- */
  let localCount = 0;
  let haveCount = false;
  let fade = 0;
  let fadeStart = -1;

  net.onCount = (c, from) => {
    if (haveCount && from && from !== net.id && c > localCount) {
      audio.remote(from); // someone else rang: a distant ding from their direction
    }
    if (!haveCount) {
      haveCount = true;
      localCount = c;
      counter.set(c);
      countLabel.textContent = String(c);
      return;
    }
    if (c > localCount) {
      localCount = c;
      counter.to(c);
      countLabel.textContent = String(c);
    }
  };
  void net.start();

  // button spring
  let press = 0;
  let pressVel = 0;
  let held = false;
  let heldSince = 0;
  let heldSim = 0; // simulated seconds held: a long frame can't make a tap miss
  let releasePending = false;
  let rung = false;
  let hover = 0;
  let hovering = false;

  // dome vibration
  let vibT = 99;
  let vibDirX = 1;
  let vibDirZ = 0;
  let impact = 0;

  // focus
  let focusT = 0;
  let focusHold = 0;
  let beamT = 0; // the digit lamp: comes up fast, goes out quickly
  let beamHold = 0;
  let localRing = false; // the focus only racks for rings made here, not for other visitors'
  let glowT = 0; // the digits' backlight: up with the ding, gone quickly
  let glowHold = 0;
  let introT = 0; // seconds into the opening fly-in
  const INTRO = 3.2;

  // pointer parallax
  let px = 0;
  let py = 0;
  let spx = 0;
  let spy = 0;

  // render resolution
  let renderScale = 1;
  let ssaa = 1;
  let canvasW = 1;
  let canvasH = 1;
  let sceneW = 0;
  let sceneH = 0;

  function applySceneSize() {
    const pixels = canvasW * canvasH;
    const budget = dbg.cap * 1e6;
    const s = Math.min(1, Math.sqrt(budget / pixels));
    ssaa = s * renderScale;
    const w = Math.max(2, Math.round(canvasW * ssaa));
    const h = Math.max(2, Math.round(canvasH * ssaa));
    if (w !== sceneW || h !== sceneH) {
      sceneW = w;
      sceneH = h;
      r.resize(w, h);
    }
  }

  common.attachAutoResizer({
    root,
    canvas,
    onResize() {
      canvasW = canvas.width;
      canvasH = canvas.height;
      applySceneSize();
      dirty = true;
    },
  });
  canvasW = canvas.width;
  canvasH = canvas.height;
  applySceneSize();

  /* -------------------------------- camera -------------------------------- */
  // The rig is solved so the whole counter and the whole bell are always inside
  // the frame, whatever the window's shape: widen the lens for tall windows, then
  // dolly back until everything fits.
  const PITCH = Math.atan2(0.3, 1);
  const DIR = [0, Math.sin(PITCH), Math.cos(PITCH)];
  const HX = COUNTER_WIDTH / 2 + 0.15;
  // The digits always stay on one line. (The stacked three-row layout still exists in the
  // shader behind `stack`, but nothing turns it on.)
  const stacked = (_aspect: number) => false;
  const isPhone = (aspect: number) => aspect < 0.85;
  const PHONE_BELL_FRACTION = 2 / 3; // share of the screen width the bell fills on a phone
  // the bell's silhouette and front edge (not its near corners, which would over-constrain a close camera)
  const bellPts = [
    [-1.32, 0, 0],
    [1.32, 0, 0],
    [0, 1.6, 0],
    [0, 0, 0.85],
  ];
  const ptsFor = (stack: boolean) => {
    if (!stack) {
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
    const half = 1.17 / PHONE_BELL_FRACTION;
    return [
      [0, 0, CTR.z],
      [0, CTR.cardH, CTR.z],
      [-half, 0, 0],
      [half, 0, 0],
      [0, 1.6, 0],
      [0, 0, 0.85],
    ];
  };
  const fitCache = new Map<number, { pos: number[]; aim: number[]; tanHalf: number; shift: number }>();

  function basis(pos: number[], aim: number[]) {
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

  function fit(aspect: number) {
    if (aspect > WIDE_MAX) return fit(WIDE_MAX);
    const key = Math.round(aspect * 200);
    const hit = fitCache.get(key);
    if (hit) return hit;
    // tall windows: a wider lens and a closer camera, so the bell isn't dwarfed by the counter
    const stack = isPhone(aspect);
    const PTS = ptsFor(stack);
    const tanHalf = stack
      ? Math.min(0.9, Math.max(0.34, 0.34 * Math.pow(1.78 / aspect, 0.75)))
      : Math.min(1.2, Math.max(0.34, 0.34 * Math.pow(1.78 / aspect, 0.9)));
    let oy = stack ? 3 : 1.8;
    let D = stack ? 2.5 : 5;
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
      if (m.maxX <= tanHalf * aspect * 0.97 && (m.maxY - m.minY) / 2 <= tanHalf * (stack ? 0.9 : 0.7)) break;
    }
    const finalPos = [0, oy + DIR[1] * D, aimZ + DIR[2] * D];
    // phone: slide the counter left just enough that its last (changing) digits stay in view
    let shift = 0;
    if (stack) {
      const bf = basis(finalPos, [0, oy, aimZ]);
      const v = [HX - finalPos[0], 0 - finalPos[1], CTR.z - finalPos[2]];
      const zc = v[0] * bf.f[0] + v[1] * bf.f[1] + v[2] * bf.f[2];
      shift = Math.max(0, HX - 0.9 * tanHalf * aspect * zc);
    }
    const out = {
      pos: finalPos,
      aim: [0, oy, aimZ],
      tanHalf,
      shift,
    };
    fitCache.set(key, out);
    return out;
  }

  function camera() {
    const aspect = canvasW / canvasH;
    const base = fit(aspect);
    // Orbit the whole rig a few degrees about the bell, so the bell holds still on
    // screen and only the counter far behind it drifts, a hint of depth.
    const pivot = [0, 0.75, 0];
    const yaw = -spx * 0.03;
    const pitch = spy * 0.014;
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
    const k = Math.min(1, introT / INTRO);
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

  function rayAt(clientX: number, clientY: number) {
    const cam = camera();
    const rect = canvas.getBoundingClientRect();
    const nx = ((clientX - rect.left) / rect.width) * 2 - 1;
    const ny = 1 - ((clientY - rect.top) / rect.height) * 2;
    const dir = [0, 1, 2].map((i) => cam.f[i] + cam.rgt[i] * nx * cam.aspect * cam.tanHalf + cam.up[i] * ny * cam.tanHalf);
    const l = Math.hypot(...dir);
    return { o: cam.pos, d: dir.map((v) => v / l) };
  }

  function overBell(clientX: number, clientY: number) {
    const { o, d: dir } = rayAt(clientX, clientY);
    // generous ellipsoid around the bell body
    const c = [0, 0.72, 0];
    // keep a thumb-sized target even when the bell is small on screen
    const dist = Math.hypot(o[0] - c[0], o[1] - c[1], o[2] - c[2]);
    const camNow = camera();
    const radiusPx = (1.2 / dist / camNow.tanHalf) * (canvas.getBoundingClientRect().height / 2);
    const grow = Math.min(2.2, Math.max(1, 34 / radiusPx));
    const s = [1.25 * grow, 0.95 * grow, 1.25 * grow];
    const oc = [0, 1, 2].map((i) => (o[i] - c[i]) / s[i]);
    const dd = [0, 1, 2].map((i) => dir[i] / s[i]);
    const a = dd[0] ** 2 + dd[1] ** 2 + dd[2] ** 2;
    const b = oc[0] * dd[0] + oc[1] * dd[1] + oc[2] * dd[2];
    const cc = oc[0] ** 2 + oc[1] ** 2 + oc[2] ** 2 - 1;
    return b * b - a * cc > 0 && -b > 0;
  }

  /* ------------------------------- input --------------------------------- */
  let dirty = true;
  let now = performance.now() / 1000;

  function pressDown() {
    audio.unlock();
    if (held) return;
    held = true;
    heldSince = now;
    heldSim = 0;
    releasePending = false;
    audio.press();
    navigator.vibrate?.(8); // a small tap on phones that support it
    dirty = true;
  }
  function pressUp() {
    if (!held) return;
    releasePending = true;
    dirty = true;
  }

  function ring() {
    localRing = true;
    audio.ring();
    localCount += 1;
    counter.to(localCount);
    countLabel.textContent = String(localCount);
    net.ring();
    vibT = 0;
    const a = Math.random() * Math.PI * 2;
    vibDirX = Math.cos(a);
    vibDirZ = Math.sin(a);
    impact = 1;
    dirty = true;
  }

  canvas.addEventListener('pointerdown', (e) => {
    audio.unlock();
    if (!overBell(e.clientX, e.clientY)) return;
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {
      /* synthetic or already-released pointer: carry on */
    }
    pressDown();
    e.preventDefault();
  });
  const up = () => pressUp();
  canvas.addEventListener('pointerup', up);
  canvas.addEventListener('pointercancel', up);
  canvas.addEventListener('pointermove', (e) => {
    const rect = canvas.getBoundingClientRect();
    px = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    py = ((e.clientY - rect.top) / rect.height) * 2 - 1;
    hovering = overBell(e.clientX, e.clientY);
    canvas.style.cursor = hovering || held ? 'pointer' : 'default';
    dirty = true;
  });
  canvas.addEventListener('pointerleave', () => {
    hovering = false;
    px = 0;
    py = 0;
    dirty = true;
  });
  window.addEventListener('keydown', (e) => {
    if ((e.code === 'Space' || e.code === 'Enter') && !e.repeat) {
      e.preventDefault();
      pressDown();
    }
  });
  window.addEventListener('keyup', (e) => {
    if (e.code === 'Space' || e.code === 'Enter') pressUp();
  });
  canvas.focus({ preventScroll: true });

  /* ------------------------------- frame --------------------------------- */
  await r.compile();
  r.bakeCaustics(); // one-off: the caustic texture is static
  fadeStart = performance.now() / 1000;

  let last = performance.now() / 1000;
  let aimX = 5;
  const GROUP = 3 * CTR.pitch + CTR.commaPitch;
  let aimY = CTR.y;
  const digitX = (i: number, stack: boolean) => {
    const g = Math.floor(i / 3);
    const k = i % 3;
    if (stack) return (k - 1) * CTR.pitch;
    return -COUNTER_WIDTH / 2 + g * GROUP + (k + 0.5) * CTR.pitch;
  };
  const digitY = (i: number, stack: boolean) =>
    stack ? CTR.cardH * 0.5 + (2 - Math.floor(i / 3)) * ROWP : CTR.y;
  let hqPending = false;
  let framesRun = 0;
  let slowFrames = 0;
  let fastFrames = 0;
  let timeAcc = 0;

  const panel = createDebugPanel({
    state: dbg,
    onChange: () => {
      if (!dbg.adaptive) renderScale = dbg.scale;
      applySceneSize();
      dirty = true;
    },
    replayIntro: () => {
      introT = 0;
      dirty = true;
    },
    size: () => `${sceneW}×${sceneH}`,
    scale: () => renderScale,
  });

  let paused = false; // dev: freeze the loop while benchmarking
  function frame() {
    requestAnimationFrame(frame);
    if (paused) return;
    panel.tick();
    if (dbg.force) dirty = true;
    now = performance.now() / 1000;
    const rawDt = now - last;
    const dt = Math.min(rawDt, 1 / 20);
    last = now;
    timeAcc += dt;

    if (canvas.width !== canvasW || canvas.height !== canvasH) {
      canvasW = canvas.width;
      canvasH = canvas.height;
      applySceneSize();
      dirty = true;
    }

    // intro fade once the count is known (or after a grace period)
    if (fade < 1 && (haveCount || now - fadeStart > 1.6)) {
      fade = Math.min(1, fade + Math.min(rawDt, 0.25) / 1.1);
      dirty = true;
      dirty = true;
    }

    // --- button spring ---
    if (held) heldSim += dt;
    if (held && releasePending && heldSim > 0.11) {
      held = false;
      releasePending = false;
      audio.release();
    }
    const target = held ? 1 : 0;
    const k = 2600;
    const c = 2 * Math.sqrt(k) * 0.78;
    const steps = Math.max(1, Math.ceil(dt / 0.004));
    const h = dt / steps;
    for (let i = 0; i < steps; i++) {
      pressVel += (k * (target - press) - c * pressVel) * h;
      press += pressVel * h;
      if (press > 1) {
        press = 1;
        pressVel *= -0.15;
      }
      if (press < 0) {
        press = 0;
        pressVel *= -0.1;
      }
    }
    // ring when the button bottoms out; a stalled frame must never swallow a tap
    if ((press > 0.75 || (held && heldSim > 0.07)) && !rung) {
      rung = true;
      ring();
    }
    if (press < 0.3) rung = false;

    // --- dome vibration ---
    vibT += dt;
    impact *= Math.exp(-dt / 0.05);
    const A = Math.exp(-vibT / 0.7);
    const osc = Math.sin(2 * Math.PI * 31 * vibT);
    const osc2 = Math.sin(2 * Math.PI * 47 * vibT + 1.3);
    const tiltX = (0.0075 * A * osc + 0.002 * A * osc2) * vibDirZ + 0.004 * impact * vibDirZ;
    const tiltZ = (0.0075 * A * osc + 0.002 * A * osc2) * -vibDirX - 0.004 * impact * vibDirX;
    const lift = 0.012 * press + 0.004 * A * Math.sin(2 * Math.PI * 58 * vibT);
    const vib = vibT < 4 ? 0.0045 * A : 0;

    // --- counter ---
    counter.update(dt);
    const busy = counter.busy;
    if (!busy) localRing = false;
    if (localRing && busy) focusHold = 1.7;
    else focusHold = Math.max(0, focusHold - dt);
    const focusTarget = (localRing && busy) || focusHold > 0 ? 1 : 0;
    const rate = focusTarget > focusT ? 12 : 0.75;
    focusT += (focusTarget - focusT) * (1 - Math.exp(-rate * dt));
    if (fade > 0 && introT < INTRO) {
      introT = Math.min(INTRO, introT + Math.min(rawDt, 0.1));
      dirty = true;
    }
    glowHold = busy ? 0.25 : Math.max(0, glowHold - dt);
    const glowTarget = busy || glowHold > 0 ? 1 : 0;
    glowT += (glowTarget - glowT) * (1 - Math.exp(-(glowTarget > glowT ? 16 : 6) * dt));
    if (glowTarget === 0 && glowT < 0.003) glowT = 0;
    beamHold = busy ? 0.4 : Math.max(0, beamHold - dt);
    const beamTarget = busy || beamHold > 0 ? 1 : 0;
    beamT += (beamTarget - beamT) * (1 - Math.exp(-(beamTarget > beamT ? 14 : 4.5) * dt));
    if (beamTarget === 0 && beamT < 0.003) beamT = 0;

    // --- camera parallax / hover ---
    const sp = 1 - Math.exp(-4 * dt);
    spx += (px - spx) * sp;
    spy += (py - spy) * sp;
    hover += ((hovering ? 1 : 0) - hover) * (1 - Math.exp(-10 * dt));

    const active =
      dirty ||
      held ||
      press > 0.002 ||
      Math.abs(pressVel) > 0.01 ||
      vibT < 4 ||
      busy ||
      focusHold > 0 ||
      beamT > 0 ||
      glowT > 0 ||
      introT < INTRO ||
      Math.abs(focusT) > 0.002 ||
      Math.abs(spx - px) > 0.0005 ||
      Math.abs(spy - py) > 0.0005 ||
      fade < 1;
    let settling = false;
    if (!active) {
      if (!hqPending) {
        // nothing moving: reuse the last image and let only the dust drift
        r.frame.patch({ time: timeAcc });
        const idle = root.createCommandEncoder();
        r.render(idle, false, dbg.motes);
        idle.submit();
        return;
      }
      settling = true; // one last, fully supersampled frame once everything stops
      hqPending = false;
    } else {
      hqPending = true;
    }
    dirty = false;

    // --- adaptive resolution ---
    framesRun++;
    if (!dbg.adaptive || settling || framesRun < 90) {
      // compile stalls and the one-off high-quality frame must not lower the resolution
    } else if (rawDt > 0.028 && rawDt < 0.25) {
      slowFrames++;
      fastFrames = 0;
    } else if (rawDt < 0.0185) {
      fastFrames++;
      slowFrames = Math.max(0, slowFrames - 1);
    }
    if (slowFrames > 12 && renderScale > (mobile ? 0.5 : 0.7)) {
      renderScale *= 0.85;
      slowFrames = 0;
      applySceneSize();
    } else if (fastFrames > 240 && renderScale < 1) {
      renderScale = Math.min(1, renderScale / 0.9);
      fastFrames = 0;
      applySceneSize();
    }

    // --- upload ---
    const cam = camera();
    // second lamp: behind and just right of the viewer, following the digits that are flipping
    {
      const stk = stacked(canvasW / canvasH);
      const sh = fit(canvasW / canvasH).shift;
      let sum = 0;
      let sumY = 0;
      let cnt = 0;
      for (let i = 0; i < DIGITS; i++) {
        const [o, nn] = counter.state(i);
        if (o !== nn) {
          sum += digitX(i, stk) - sh;
          sumY += digitY(i, stk);
          cnt++;
        }
      }
      if (cnt) {
        const k = 1 - Math.exp(-6 * dt);
        aimX += (sum / cnt - aimX) * k;
        aimY += (sumY / cnt - aimY) * k;
      } else if (!counter.busy) {
        // layout may have changed (rotation): settle onto the ones digit
        aimX += (digitX(DIGITS - 1, stk) - sh - aimX) * (1 - Math.exp(-3 * dt));
        aimY += (digitY(DIGITS - 1, stk) - aimY) * (1 - Math.exp(-3 * dt));
      }
    }
    const fb = fit(canvasW / canvasH);
    const bf = basis(fb.pos, fb.aim);
    const lamp = [
      fb.pos[0] + bf.rgt[0] * 3.4 - bf.f[0] * 3.5 + bf.up[0] * 0.9,
      fb.pos[1] + bf.rgt[1] * 3.4 - bf.f[1] * 3.5 + bf.up[1] * 0.9,
      fb.pos[2] + bf.rgt[2] * 3.4 - bf.f[2] * 3.5 + bf.up[2] * 0.9,
    ];
    const tgt = [aimX, aimY, CTR.z];
    let ldir = [tgt[0] - lamp[0], tgt[1] - lamp[1], tgt[2] - lamp[2]];
    const ll = Math.hypot(...ldir);
    ldir = ldir.map((v) => v / ll);
    const bellDist = Math.hypot(cam.pos[0], cam.pos[1] - 0.75, cam.pos[2]);
    const counterDist = Math.hypot(cam.pos[0], cam.pos[1] - CTR.y, cam.pos[2] - CTR.z);
    const ease = focusT * focusT * (3 - 2 * focusT);
    const focus = bellDist + (counterDist - bellDist) * ease;
    // Equal blur at both ends of the rack: the counter softens by exactly as much when the
    // bell is sharp as the bell softens when the counter is sharp.
    const BLUR = 8; // px at 1080p
    const span = Math.max(counterDist - bellDist, 0.5);
    const cocFar = (BLUR * counterDist) / span;
    const cocNear = (BLUR * bellDist) / span;

    const slots = Array.from({ length: SLOT_COUNT }, (_, s) => {
      const g = Math.floor(s / 4);
      const kk = s - g * 4;
      if (kk === 3) return d.vec4f(10, 10, 0, 0);
      const [o, n, th] = counter.state(g * 3 + kk);
      return d.vec4f(o, n, th, 0);
    });

    r.frame.write({
      res: d.vec2f(sceneW, sceneH),
      time: timeAcc,
      focus,
      camPos: d.vec3f(cam.pos[0], cam.pos[1], cam.pos[2]),
      tanHalf: cam.tanHalf,
      camRight: d.vec3f(cam.rgt[0], cam.rgt[1], cam.rgt[2]),
      press: press,
      camUp: d.vec3f(cam.up[0], cam.up[1], cam.up[2]),
      vib,
      camFwd: d.vec3f(cam.f[0], cam.f[1], cam.f[2]),
      fade: fade * fade * (3 - 2 * fade),
      tilt: d.vec2f(tiltX, tiltZ),
      lift,
      phase: vibT * 240,
      cocScale: dbg.dof ? sceneH / 1080 : 0,
      hover,
      flipping: busy ? 1 : 0,
      stack: stacked(canvasW / canvasH) ? 1 : 0,
      cshift: fb.shift,
      glow: glowT * glowT * (3 - 2 * glowT),
      cocFar,
      cocNear,
      bgAmb: 0.0002 + (0.0063 - 0.0002) * ease, // ~2% grey at rest, ~10% while the bell rings
      aaSamples: settling ? (mobile ? 12 : 24) : dbg.edge,
      spotIn: 0.27, // ~90% sharp: a hair of feather at the rim
      spotOut: 0.33,
      spot2Pos: d.vec3f(lamp[0], lamp[1], lamp[2]),
      spot2Int: beamT * beamT * (3 - 2 * beamT),
      spot2Dir: d.vec3f(ldir[0], ldir[1], ldir[2]),
      spot2Tan: 0.15,
      dbg: d.vec4f(dbg.shadow ? 1 : 0, dbg.reflect ? 1 : 0, dbg.caustic ? 1 : 0, 0),
      dbg2: d.vec4f(dbg.beam ? 1 : 0, 0, 0, 0),
      slots,
    });

    const encoder = root.createCommandEncoder();
    r.render(encoder, true, dbg.motes);
    encoder.submit();
    panel.sceneFrame();
  }
  requestAnimationFrame(frame);
  void DIGITS;

  if (import.meta.env.DEV) {
    (window as unknown as Record<string, unknown>).__bell = {
      ring,
      async bench(n = 10, aa = 8, flipping = 0) {
        r.frame.patch({ aaSamples: aa, flipping });
        await root.device.queue.onSubmittedWorkDone();
        const t0 = performance.now();
        for (let i = 0; i < n; i++) {
          const encoder = root.createCommandEncoder();
          r.render(encoder);
          encoder.submit();
        }
        await root.device.queue.onSubmittedWorkDone();
        return (performance.now() - t0) / n;
      },
      pause(p = true) {
        paused = p;
        if (!p) last = performance.now() / 1000;
      },
      /** per-pass GPU ms, median over n frames (scene = false times an idle frame) */
      async prof(n = 15, aa = 8, flipping = 0, scene = true) {
        r.frame.patch({ aaSamples: aa, flipping });
        const rows: Record<string, number>[] = [];
        for (let i = 0; i < n; i++) {
          const encoder = root.createCommandEncoder();
          r.render(encoder, scene);
          encoder.submit();
          await root.device.queue.onSubmittedWorkDone();
          const t = await r.timings(scene);
          if (t) rows.push(t);
        }
        const med: Record<string, number> = {};
        for (const k of Object.keys(rows[0] ?? {})) {
          const v = rows.map((x) => x[k]).sort((a, b) => a - b);
          med[k] = +v[v.length >> 1].toFixed(3);
        }
        return med;
      },
      replayIntro: () => { introT = 0; dirty = true; },
      digits: () => [7, 8].map((i) => counter.state(i)),
      cam: () => { const c = camera(); return { pos: c.pos, f: c.f, tanHalf: c.tanHalf, aspect: c.aspect }; },
      info: () => ({ sceneW, sceneH, canvasW, canvasH, renderScale }),
    };
  }
}

boot().catch((err) => {
  console.error(err);
  document.getElementById('nogpu')!.style.display = 'flex';
  document.getElementById('nogpu')!.textContent = 'Something went wrong starting the bell.';
});
