import tgpu, { common, d } from 'typegpu';
import { BellAudio } from './audio';
import { DIGITS, FlipCounter } from './counter';
import { RingMotion } from './motion';
import { Room } from './room';
import { makeBrassBump } from './bump';
import { basis, cameraAt, framing, hitsBell } from './camera';
import { BELL, CTR, GLYPHS, GLYPH_CELL_W, GLYPH_COLS, GLYPH_ROWS, digitX, flippingXs, slotStates } from './layout';
import { createRenderer, renderOptions } from './scene';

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
  for (let i = 0; i < GLYPHS.length; i++) {
    const col = i % GLYPH_COLS;
    const row = Math.floor(i / GLYPH_COLS);
    g.fillText(GLYPHS[i], col * cw + cw / 2, row * ch + ch * 0.8125);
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
  const [atlas, bump] = await Promise.all([makeGlyphAtlas(), makeBrassBump(mobile ? 512 : 1024)]);
  const r = createRenderer(root, context, format, atlas, bump, renderOptions(mobile));

  const audio = new BellAudio();
  const counter = new FlipCounter();
  const room = new Room();
  counter.onLand = () => audio.flap();

  /* -------------------------------- state -------------------------------- */
  let haveCount = false;
  let fade = 0;
  let fadeStart = -1;

  room.onCount = (n, known) => {
    if (known && !haveCount) {
      haveCount = true;
      counter.set(n); // the first word from the Room: jump there, don't count up from zero
    } else {
      counter.to(n);
    }
    countLabel.textContent = String(n);
  };
  // someone else rang: a distant ding from their direction
  room.onRemoteRing = (from) => audio.remote(from);
  void room.start();

  let hovering = false;
  const motion = new RingMotion({
    strike: () => {
      audio.ring();
      room.ring();
      dirty = true;
    },
    release: () => audio.release(),
  });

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
    const budget = mobile ? 1.5e6 : 4.6e6;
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
  const camera = () => cameraAt(canvasW / canvasH, introT / INTRO, { x: spx, y: spy });

  function overBell(clientX: number, clientY: number) {
    const rect = canvas.getBoundingClientRect();
    const nx = ((clientX - rect.left) / rect.width) * 2 - 1;
    const ny = 1 - ((clientY - rect.top) / rect.height) * 2;
    return hitsBell(camera(), nx, ny, rect.height);
  }

  /* ------------------------------- input --------------------------------- */
  let dirty = true;
  let now = performance.now() / 1000;

  function pressDown() {
    audio.unlock();
    if (!motion.pressDown()) return;
    audio.press();
    navigator.vibrate?.(8); // a small tap on phones that support it
    dirty = true;
  }
  function pressUp() {
    if (motion.letGo()) dirty = true;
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
    canvas.style.cursor = hovering || motion.held ? 'pointer' : 'default';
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
  let hqPending = false;
  let framesRun = 0;
  let slowFrames = 0;
  let fastFrames = 0;
  let timeAcc = 0;

  let paused = false; // dev: freeze the loop while benchmarking
  function frame() {
    requestAnimationFrame(frame);
    if (paused) return;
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

    motion.step(dt, (t) => {
      counter.update(t);
      return counter.busy;
    });
    if (fade > 0 && introT < INTRO) {
      introT = Math.min(INTRO, introT + Math.min(rawDt, 0.1));
      dirty = true;
    }

    // --- camera parallax ---
    const sp = 1 - Math.exp(-4 * dt);
    spx += (px - spx) * sp;
    spy += (py - spy) * sp;

    const active =
      dirty ||
      motion.moving ||
      introT < INTRO ||
      Math.abs(spx - px) > 0.0005 ||
      Math.abs(spy - py) > 0.0005 ||
      fade < 1;
    // the lamp breathes: two slow, incommensurate swells, about +-1% in all
    const breath = 0.0075 * Math.sin(timeAcc * 0.31) + 0.0045 * Math.sin(timeAcc * 0.83 + 1.3);
    let settling = false;
    if (!active) {
      if (!hqPending) {
        // nothing moving: reuse the last image; the dust drifts and the lamp keeps breathing
        r.frame.patch({ time: timeAcc, breath });
        const idle = root.createCommandEncoder();
        r.render(idle, false);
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
    const pose = motion.pose;
    const fb = framing(canvasW / canvasH);
    // second lamp: behind and just right of the viewer, following the digits that are flipping
    const flipping = flippingXs((i) => counter.state(i)).map((x) => x - fb.shift);
    const aimX = motion.aimLamp(dt, flipping, digitX(DIGITS - 1) - fb.shift);
    const bf = basis(fb.pos, fb.aim);
    const lamp = [
      fb.pos[0] + bf.rgt[0] * 3.4 - bf.f[0] * 3.5 + bf.up[0] * 0.9,
      fb.pos[1] + bf.rgt[1] * 3.4 - bf.f[1] * 3.5 + bf.up[1] * 0.9,
      fb.pos[2] + bf.rgt[2] * 3.4 - bf.f[2] * 3.5 + bf.up[2] * 0.9,
    ];
    const tgt = [aimX, CTR.y, CTR.z];
    let ldir = [tgt[0] - lamp[0], tgt[1] - lamp[1], tgt[2] - lamp[2]];
    const ll = Math.hypot(...ldir);
    ldir = ldir.map((v) => v / ll);
    const bellDist = Math.hypot(cam.pos[0], cam.pos[1] - BELL.midY, cam.pos[2]);
    const counterDist = Math.hypot(cam.pos[0], cam.pos[1] - CTR.y, cam.pos[2] - CTR.z);
    const ease = pose.focus;
    const focus = bellDist + (counterDist - bellDist) * ease;
    // Equal blur at both ends of the rack: the counter softens by exactly as much when the
    // bell is sharp as the bell softens when the counter is sharp.
    const BLUR = 8; // px at 1080p
    const span = Math.max(counterDist - bellDist, 0.5);
    const cocFar = (BLUR * counterDist) / span;
    const cocNear = (BLUR * bellDist) / span;

    const slots = slotStates((i) => counter.state(i)).map(([o, n, th]) => d.vec4f(o, n, th, 0));

    r.frame.write({
      res: d.vec2f(sceneW, sceneH),
      time: timeAcc,
      focus,
      camPos: d.vec3f(cam.pos[0], cam.pos[1], cam.pos[2]),
      tanHalf: cam.tanHalf,
      camRight: d.vec3f(cam.rgt[0], cam.rgt[1], cam.rgt[2]),
      press: pose.press,
      camUp: d.vec3f(cam.up[0], cam.up[1], cam.up[2]),
      vib: pose.vib,
      camFwd: d.vec3f(cam.f[0], cam.f[1], cam.f[2]),
      fade: fade * fade * (3 - 2 * fade),
      tilt: d.vec2f(pose.tilt[0], pose.tilt[1]),
      lift: pose.lift,
      phase: pose.phase,
      cocScale: sceneH / 1080,
      flipping: motion.busy ? 1 : 0,
      cshift: fb.shift,
      glow: pose.glow,
      cocFar,
      cocNear,
      bgAmb: 0.0002 + (0.0063 - 0.0002) * ease, // ~2% grey at rest, ~10% while the bell rings
      aaSamples: settling ? (mobile ? 12 : 24) : 3,
      spotIn: 0.27, // ~90% sharp: a hair of feather at the rim
      spotOut: 0.33,
      spot2Pos: d.vec3f(lamp[0], lamp[1], lamp[2]),
      spot2Int: pose.beam,
      spot2Dir: d.vec3f(ldir[0], ldir[1], ldir[2]),
      spot2Tan: 0.15,
      breath,
      slots,
    });

    const encoder = root.createCommandEncoder();
    r.render(encoder);
    encoder.submit();
  }
  requestAnimationFrame(frame);

  if (import.meta.env.DEV) {
    (window as unknown as Record<string, unknown>).__bell = {
      ring: () => motion.strike(),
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
