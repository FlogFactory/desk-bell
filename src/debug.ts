/**
 * Debug panel: switch rendering features on and off, replay the intro and watch the frame rate.
 * Hidden by default. Open it with `?debug` on the URL, or press ` (backtick) on the page.
 */

export interface DebugState {
  shadow: boolean; // traced soft shadow of the bell on the floor
  reflect: boolean; // glossy reflection of the bell in the floor
  caustic: boolean; // baked caustic light on the floor
  beam: boolean; // volumetric light shafts
  motes: boolean; // dust motes
  dof: boolean; // depth-of-field blur
  edge: number; // supersamples per edge pixel while things move (1 = off)
  cap: number; // pixel budget in millions: the scene is drawn at most this large
  force: boolean; // render every frame, even when nothing moves (so the fps is the real cost)
  adaptive: boolean; // let the renderer lower its resolution when frames run slow
  scale: number; // render scale, 0.4 – 1
}

export const defaultDebug = (mobile: boolean): DebugState => ({
  shadow: true,
  reflect: true,
  caustic: true,
  beam: true,
  motes: true,
  dof: true,
  edge: 3,
  cap: mobile ? 1.5 : 4.6,
  force: false,
  adaptive: true,
  scale: 1,
});

interface Options {
  state: DebugState;
  /** called after any switch changes */
  onChange: () => void;
  replayIntro: () => void;
  /** current size the scene is drawn at, for the readout */
  size: () => string;
  /** the renderer lowered/raised its own resolution */
  scale: () => number;
}

const FEATURES: [keyof DebugState, string][] = [
  ['shadow', 'floor shadow (traced)'],
  ['reflect', 'floor reflection'],
  ['caustic', 'caustics'],
  ['beam', 'light shafts'],
  ['motes', 'dust motes'],
  ['dof', 'depth of field'],
];

// (the Workers typings shadow Element.append, so go through appendChild)
const add = (parent: Node, ...kids: (Node | string)[]) => {
  for (const k of kids) parent.appendChild(typeof k === 'string' ? document.createTextNode(k) : k);
};

export function createDebugPanel(o: Options) {
  const root = document.createElement('div');
  root.style.cssText = [
    'position:fixed',
    'top:8px',
    'left:8px',
    'z-index:10',
    'padding:8px 10px',
    'min-width:210px',
    'font:11px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace',
    'color:#d8d8dc',
    'background:rgba(12,12,14,0.78)',
    'border:1px solid rgba(255,255,255,0.12)',
    'border-radius:6px',
    'user-select:none',
    'display:none',
  ].join(';');
  // clicks on the panel must never ring the bell or move the camera
  for (const ev of ['pointerdown', 'pointerup', 'pointermove', 'click', 'keydown', 'keyup']) {
    root.addEventListener(ev, (e) => e.stopPropagation());
  }

  const readout = document.createElement('div');
  readout.style.cssText = 'font-size:13px;margin-bottom:6px;color:#fff;white-space:pre';
  add(root, readout);

  const boxes = new Map<string, HTMLInputElement>();
  const row = (key: keyof DebugState, label: string) => {
    const l = document.createElement('label');
    l.style.cssText = 'display:flex;gap:6px;align-items:center;cursor:pointer';
    const c = document.createElement('input');
    c.type = 'checkbox';
    c.checked = o.state[key] as boolean;
    c.addEventListener('change', () => {
      (o.state[key] as boolean) = c.checked;
      o.onChange();
    });
    boxes.set(key, c);
    add(l, c, label);
    add(root, l);
  };
  for (const [k, label] of FEATURES) row(k, label);

  const sep = document.createElement('div');
  sep.style.cssText = 'height:1px;background:rgba(255,255,255,0.12);margin:6px 0';
  add(root, sep);
  row('force', 'render every frame');
  row('adaptive', 'adaptive resolution');

  const numberRow = (key: 'edge' | 'cap', label: string, min: number, max: number, step: number, hint: string) => {
    const l = document.createElement('label');
    l.style.cssText = 'display:flex;gap:6px;align-items:center;margin-top:2px';
    const text = document.createElement('span');
    text.style.cssText = 'min-width:2.6em;text-align:right';
    const r = document.createElement('input');
    r.type = 'range';
    r.min = String(min);
    r.max = String(max);
    r.step = String(step);
    r.value = String(o.state[key]);
    r.style.cssText = 'flex:1;min-width:0';
    r.title = hint;
    const show = () => (text.textContent = Number(r.value).toFixed(step < 1 ? 1 : 0));
    show();
    r.addEventListener('input', () => {
      o.state[key] = Number(r.value);
      show();
      o.onChange();
    });
    add(l, label, r, text);
    add(root, l);
  };
  numberRow('edge', 'edge samples', 1, 8, 1, 'supersamples on edges while moving (the old default was 5)');
  numberRow('cap', 'pixel cap MP', 1, 6, 0.2, 'largest scene size in megapixels (the old default was 4.6)');

  const scaleRow = document.createElement('label');
  scaleRow.style.cssText = 'display:flex;gap:6px;align-items:center;margin-top:2px';
  const scaleText = document.createElement('span');
  const slider = document.createElement('input');
  slider.type = 'range';
  slider.min = '0.4';
  slider.max = '1';
  slider.step = '0.05';
  slider.value = String(o.state.scale);
  slider.style.cssText = 'flex:1;min-width:0';
  slider.addEventListener('input', () => {
    o.state.scale = Number(slider.value);
    o.onChange();
  });
  add(scaleRow, 'scale', slider, scaleText);
  add(root, scaleRow);

  const replay = document.createElement('button');
  replay.textContent = 'replay intro';
  replay.style.cssText =
    'margin-top:8px;width:100%;padding:4px 0;font:inherit;color:#fff;background:#2a2a30;border:1px solid rgba(255,255,255,0.2);border-radius:4px;cursor:pointer';
  replay.addEventListener('click', () => {
    o.replayIntro();
    // a replay is what you measure: render every frame while it plays
    o.state.force = true;
    boxes.get('force')!.checked = true;
    o.onChange();
  });
  add(root, replay);

  const hint = document.createElement('div');
  hint.style.cssText = 'margin-top:6px;color:#8a8a90';
  hint.textContent = '` hides this panel';
  add(root, hint);

  add(document.body, root);

  const toggle = () => {
    root.style.display = root.style.display === 'none' ? 'block' : 'none';
  };
  window.addEventListener('keydown', (e) => {
    if (e.key === '`') toggle();
  });
  if (new URLSearchParams(location.search).has('debug')) toggle();

  // --- frame rate: scene frames drawn per second, and the average frame time between them
  let windowStart = performance.now();
  let frames = 0;
  let msSum = 0;
  let fps = 0;
  let ms = 0;
  let lastFrameAt = 0;

  return {
    /** call once for every frame that redraws the whole scene */
    sceneFrame() {
      const t = performance.now();
      if (lastFrameAt) msSum += t - lastFrameAt;
      lastFrameAt = t;
      frames++;
    },
    /** call every animation frame */
    tick() {
      const t = performance.now();
      if (root.style.display === 'none') return;
      if (t - windowStart >= 500) {
        fps = (frames * 1000) / (t - windowStart);
        ms = frames > 1 ? msSum / (frames - 1) : 0;
        windowStart = t;
        frames = 0;
        msSum = 0;
        const idle = t - lastFrameAt > 400;
        readout.textContent = idle
          ? `idle (nothing moving)\n${o.size()}`
          : `${fps.toFixed(1)} fps  ${ms.toFixed(1)} ms\n${o.size()}`;
        scaleText.textContent = o.scale().toFixed(2);
        if (!o.state.adaptive) return;
        slider.value = String(o.scale());
      }
    },
  };
}
