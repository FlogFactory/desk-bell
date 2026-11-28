import tgpu, { common, d } from 'typegpu';
import { BellAudio } from './audio';
import { DIGITS, FlipCounter } from './counter';
import { Net } from './net';
import { makeBrassBump } from './bump';
import { COUNTER_WIDTH, CTR, GLYPH_CELL_W, GLYPH_COLS, GLYPH_ROWS, SLOT_COUNT, createRenderer } from './scene';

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

  const root = await tgpu.init();
  const context = root.configureContext({ canvas, alphaMode: 'opaque' });
  const format = navigator.gpu.getPreferredCanvasFormat();
  const [atlas, bump] = await Promise.all([makeGlyphAtlas(), makeBrassBump()]);
  const r = createRenderer(root, context, format, atlas, bump);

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
  let beamA = 0; // 0..1: how far the game-show lamp has swung in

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
    const budget = 4.6e6;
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
  const PTS = [
    [-HX, CTR.y + CTR.cardH / 2, CTR.z],
    [HX, CTR.y + CTR.cardH / 2, CTR.z],
    [-HX, CTR.y - CTR.cardH / 2, CTR.z],
    [HX, CTR.y - CTR.cardH / 2, CTR.z],
    [-1.3, 0, 1.3],
    [1.3, 0, 1.3],
    [-1.3, 0, -1.3],
    [1.3, 0, -1.3],
    [0, 1.6, 0],
  ];
  const fitCache = new Map<number, { pos: number[]; aim: number[]; tanHalf: number }>();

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

  function fit(aspect: number) {
    const key = Math.round(aspect * 200);
    const hit = fitCache.get(key);
    if (hit) return hit;
    const tanHalf = Math.min(0.85, Math.max(0.34, 0.34 * Math.sqrt(1.78 / aspect)));
    let oy = 1.8;
    let D = 5;
    const aimZ = -1.5;
    for (let i = 0; i < 600; i++) {
      const aim = [0, oy, aimZ];
      const pos = [0, oy + DIR[1] * D, aimZ + DIR[2] * D];
      const { f, rgt, up } = basis(pos, aim);
      let maxX = 0;
      let minY = 1e9;
      let maxY = -1e9;
      let zsum = 0;
      for (const P of PTS) {
        const v = [P[0] - pos[0], P[1] - pos[1], P[2] - pos[2]];
        const z = v[0] * f[0] + v[1] * f[1] + v[2] * f[2];
        const x = v[0] * rgt[0] + v[1] * rgt[1] + v[2] * rgt[2];
        const y = v[0] * up[0] + v[1] * up[1] + v[2] * up[2];
        maxX = Math.max(maxX, Math.abs(x / z));
        minY = Math.min(minY, y / z);
        maxY = Math.max(maxY, y / z);
        zsum += z;
      }
      const centre = (minY + maxY) / 2;
      const fitsX = maxX <= tanHalf * aspect * 0.97;
      const fitsY = (maxY - minY) / 2 <= tanHalf * 0.9;
      oy += centre * (zsum / PTS.length) * 0.8;
      if (fitsX && fitsY && Math.abs(centre) < 0.01) break;
      if (!(fitsX && fitsY)) D *= 1.012;
    }
    const out = {
      pos: [0, oy + DIR[1] * D, aimZ + DIR[2] * D],
      aim: [0, oy, aimZ],
      tanHalf,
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
    const pos = orbit(base.pos);
    const aim = orbit(base.aim);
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
    const s = [1.25, 0.95, 1.25];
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
    releasePending = false;
    audio.press();
    dirty = true;
  }
  function pressUp() {
    if (!held) return;
    releasePending = true;
    dirty = true;
  }

  function ring() {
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
    canvas.setPointerCapture(e.pointerId);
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
  fadeStart = performance.now() / 1000;

  let last = performance.now() / 1000;
  let causticKey = '';
  let aimX = 5;
  let aimR = 1.6;
  const GROUP = 3 * CTR.pitch + CTR.commaPitch;
  const digitX = (i: number) => {
    const g = Math.floor(i / 3);
    const k = i % 3;
    return -COUNTER_WIDTH / 2 + g * GROUP + (k + 0.5) * CTR.pitch;
  };
  let hqPending = false;
  let framesRun = 0;
  let slowFrames = 0;
  let fastFrames = 0;
  let timeAcc = 0;

  function frame() {
    requestAnimationFrame(frame);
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
    }

    // --- button spring ---
    if (held && releasePending && now - heldSince > 0.11) {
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
    if (press > 0.75 && !rung) {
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
    if (busy) focusHold = 1.7;
    else focusHold = Math.max(0, focusHold - dt);
    const focusTarget = busy || focusHold > 0 ? 1 : 0;
    const rate = focusTarget > focusT ? 12 : 0.75;
    focusT += (focusTarget - focusT) * (1 - Math.exp(-rate * dt));
    {
      const br = focusTarget > beamA ? 1.5 : 0.7;
      beamA += (focusTarget - beamA) * (1 - Math.exp(-br * dt));
      if (focusTarget > beamA) beamA = Math.min(focusTarget, beamA + 0.4 * dt); // finish the swing in
    }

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
        r.render(idle, false, false);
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
    if (settling || framesRun < 90) {
      // compile stalls and the one-off high-quality frame must not lower the resolution
    } else if (rawDt > 0.028 && rawDt < 0.25) {
      slowFrames++;
      fastFrames = 0;
    } else if (rawDt < 0.0185) {
      fastFrames++;
      slowFrames = Math.max(0, slowFrames - 1);
    }
    if (slowFrames > 12 && renderScale > 0.7) {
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
    // Game-show lamp. It frames the digit being changed, the next major digit (so a
    // carry never lands in the dark) and every lesser digit to its right.
    {
      let minChanged = -1;
      for (let i = 0; i < DIGITS; i++) {
        const [o, nn] = counter.state(i);
        if (o !== nn) {
          minChanged = minChanged < 0 ? i : Math.min(minChanged, i);
        }
      }
      if (minChanged >= 0) {
        const first = Math.max(minChanged - 1, 0);
        const x0 = digitX(first) - CTR.pitch * 0.5;
        const x1 = digitX(DIGITS - 1) + CTR.pitch * 0.5;
        const k = 1 - Math.exp(-5 * dt);
        aimX += ((x0 + x1) / 2 - aimX) * k;
        aimR += (Math.max((x1 - x0) / 2 + 0.45, 1.45) - aimR) * k;
      }
    }
    const beamE = beamA * beamA * (3 - 2 * beamA);
    const fb = fit(canvasW / canvasH);
    const bf = basis(fb.pos, fb.aim);
    const behind = [
      fb.pos[0] + bf.rgt[0] * 3.4 - bf.f[0] * 3.5 + bf.up[0] * 0.9,
      fb.pos[1] + bf.rgt[1] * 3.4 - bf.f[1] * 3.5 + bf.up[1] * 0.9,
      fb.pos[2] + bf.rgt[2] * 3.4 - bf.f[2] * 3.5 + bf.up[2] * 0.9,
    ];
    // it arrives from straight above as a pinpoint, then swings out to its final place and size
    const above = [aimX, 9.5, CTR.z + 1.2];
    const lamp = [0, 1, 2].map((i) => above[i] + (behind[i] - above[i]) * beamE);
    const tgt = [aimX, CTR.y, CTR.z];
    let ldir = [tgt[0] - lamp[0], tgt[1] - lamp[1], tgt[2] - lamp[2]];
    const ll = Math.hypot(...ldir);
    ldir = ldir.map((v) => v / ll);
    const spotRadius = 0.3 + (aimR - 0.3) * beamE;
    const spotTan = spotRadius / ll;
    const spotInt = Math.min(1, beamA * 3.2);
    const bellDist = Math.hypot(cam.pos[0], cam.pos[1] - 0.75, cam.pos[2]);
    const counterDist = Math.hypot(cam.pos[0], cam.pos[1] - CTR.y, cam.pos[2] - CTR.z);
    const ease = focusT * focusT * (3 - 2 * focusT);
    const focus = bellDist + (counterDist - bellDist) * ease;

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
      cocScale: sceneH / 1080,
      hover,
      flipping: busy ? 1 : 0,
      aaSamples: settling ? 36 : 8,
      spotIn: 0.04,
      spotOut: 0.5,
      spot2Pos: d.vec3f(lamp[0], lamp[1], lamp[2]),
      spot2Int: spotInt * spotInt * (3 - 2 * spotInt),
      spot2Dir: d.vec3f(ldir[0], ldir[1], ldir[2]),
      spot2Tan: spotTan,
      slots,
    });

    // the caustic only changes when the bell moves or the spot breathes
    const key = [press, tiltX, tiltZ, lift].map((v) => Math.round(v * 5000)).join(',');
    const recompute = key !== causticKey || settling;
    causticKey = key;
    const encoder = root.createCommandEncoder();
    r.render(encoder, recompute);
    encoder.submit();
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
          r.render(encoder, true);
          encoder.submit();
        }
        await root.device.queue.onSubmittedWorkDone();
        return (performance.now() - t0) / n;
      },
      digits: () => [7, 8].map((i) => counter.state(i)),
      info: () => ({ sceneW, sceneH, canvasW, canvasH, renderScale }),
    };
  }
}

boot().catch((err) => {
  console.error(err);
  document.getElementById('nogpu')!.style.display = 'flex';
  document.getElementById('nogpu')!.textContent = 'Something went wrong starting the bell.';
});
