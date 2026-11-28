/**
 * Procedural service-bell, built by modal synthesis: a struck metal dome is a
 * handful of inharmonic partials (many of them split into slightly detuned
 * pairs, which is what makes real bells shimmer), each with its own decay,
 * plus a bright hammer transient. Tweak MODES to re-voice it.
 */

interface Mode {
  f: number; // Hz
  a: number; // amplitude
  t: number; // decay time constant (s)
}

const MODES: Mode[] = [
  { f: 1186, a: 0.16, t: 0.85 },
  { f: 2312, a: 1.0, t: 2.0 },
  { f: 2316.6, a: 0.8, t: 1.75 }, // ~4.6 Hz beat
  { f: 3297, a: 0.27, t: 1.1 },
  { f: 5471, a: 0.36, t: 1.05 },
  { f: 5478, a: 0.28, t: 0.95 }, // ~7 Hz beat
  { f: 7655, a: 0.15, t: 0.55 },
  { f: 9982, a: 0.1, t: 0.34 },
  { f: 13210, a: 0.05, t: 0.2 },
];

const SECONDS = 4.6;

function rand(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return ((s >>> 0) / 4294967296) * 2 - 1;
  };
}

const SR = 44100; // buffers are built context-free at this rate; the context resamples on playback

function newBuffer(channels: number, length: number, sampleRate = SR): AudioBuffer {
  if (typeof AudioBuffer === 'function') {
    return new AudioBuffer({ numberOfChannels: channels, length, sampleRate });
  }
  // very old WebKit: borrow an offline context just to mint the buffer
  const Off = window.OfflineAudioContext ?? (window as unknown as { webkitOfflineAudioContext: typeof OfflineAudioContext }).webkitOfflineAudioContext;
  return new Off(channels, length, sampleRate).createBuffer(channels, length, sampleRate);
}

function synthBell(seed: number): AudioBuffer {
  const sr = SR;
  const n = Math.floor(sr * SECONDS);
  const buf = newBuffer(2, n);
  const rnd = rand(seed * 7919 + 13);
  const detune = 1 + rnd() * 0.004;
  const phases = MODES.map(() => Math.abs(rnd()) * Math.PI * 2);
  const L = buf.getChannelData(0);
  const R = buf.getChannelData(1);

  // two-pole band-passed noise for the hammer "tick"
  let lp1 = 0;
  let lp2 = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    let s = 0;
    for (let m = 0; m < MODES.length; m++) {
      const { f, a, t: tau } = MODES[m];
      const env = Math.exp(-t / tau) * Math.min(1, t / 0.0004);
      s += a * env * Math.sin(2 * Math.PI * f * detune * t + phases[m]);
    }
    // hammer strike: very short, bright, filtered noise
    const nz = rnd();
    lp1 += 0.55 * (nz - lp1);
    lp2 += 0.08 * (lp1 - lp2);
    const hammer = (lp1 - lp2) * Math.exp(-t / 0.0022) * 1.6;
    const v = (s * 0.22 + hammer * 0.5) * 0.85;
    // slight stereo decorrelation for width
    const pan = 0.5 + 0.5 * Math.sin(2 * Math.PI * 3.1 * t + seed);
    L[i] = v * (0.9 + 0.1 * pan);
    R[i] = v * (1 - 0.1 * pan);
  }
  return buf;
}

function synthClunk(kind: 'press' | 'release' | 'flap'): AudioBuffer {
  const sr = SR;
  const len = kind === 'press' ? 0.09 : kind === 'release' ? 0.05 : 0.06;
  const n = Math.floor(sr * len);
  const buf = newBuffer(1, n);
  const d = buf.getChannelData(0);
  const rnd = rand(kind === 'press' ? 11 : kind === 'release' ? 29 : 47);
  let lp = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const nz = rnd();
    if (kind === 'press') {
      // plunger bottoming out: low thud + soft plastic/metal knock
      lp += 0.12 * (nz - lp);
      d[i] = (lp * 3 * Math.exp(-t / 0.014) + Math.sin(2 * Math.PI * 140 * t) * Math.exp(-t / 0.018)) * 0.55;
    } else if (kind === 'release') {
      lp += 0.5 * (nz - lp);
      d[i] = (nz - lp) * Math.exp(-t / 0.004) * 0.35 + Math.sin(2 * Math.PI * 900 * t) * Math.exp(-t / 0.006) * 0.12;
    } else {
      // split-flap landing: papery clack
      lp += 0.3 * (nz - lp);
      d[i] =
        (lp * Math.exp(-t / 0.005) * 1.1 + Math.sin(2 * Math.PI * 210 * t) * Math.exp(-t / 0.012) * 0.5) * 0.5;
    }
  }
  return buf;
}

// A ConvolverNode rejects an impulse response whose rate differs from its context's, so unlike
// the one-shot buffers above this one is built at the live context rate.
function makeRoom(sr: number): AudioBuffer {
  const n = Math.floor(sr * 1.1);
  const buf = newBuffer(2, n, sr);
  for (let c = 0; c < 2; c++) {
    const rnd = rand(1000 + c * 77);
    const d = buf.getChannelData(c);
    let lp = 0;
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      lp += 0.35 * (rnd() - lp); // darker tail
      d[i] = lp * Math.exp(-t / 0.22) * Math.min(1, t / 0.004);
    }
  }
  return buf;
}

export class BellAudio {
  private ctx: AudioContext | null = null;
  private rings: AudioBuffer[] = [];
  private clunk!: Record<'press' | 'release' | 'flap', AudioBuffer>;
  private dry!: GainNode;
  private out!: AudioNode;
  private roomIn!: AudioNode;
  private lastFlap = 0;
  private n = 0;
  private prepQueue: Array<() => void> = [];

  constructor() {
    // Synthesising the bells takes a few hundred ms. Do it in small slices while the page is
    // idle, so the first click never has to wait for (or stall on) it.
    this.prepQueue = [
      ...[1, 2, 3, 4].map((seed) => () => {
        this.rings.push(synthBell(seed));
      }),
      () => {
        this.clunk = { ...(this.clunk ?? {}), press: synthClunk('press') } as BellAudio['clunk'];
      },
      () => {
        this.clunk = { ...this.clunk, release: synthClunk('release') };
      },
      () => {
        this.clunk = { ...this.clunk, flap: synthClunk('flap') };
      },
    ];
    const tick = () => {
      this.prepQueue.shift()?.();
      if (this.prepQueue.length) setTimeout(tick, 40);
    };
    setTimeout(tick, 1500);
  }

  /** finish any synthesis that has not run yet (only if someone clicks very early) */
  private finishPrep() {
    while (this.prepQueue.length) this.prepQueue.shift()!();
  }

  /**
   * Must be called from a user gesture the first time. Never throws: a press must still ring
   * (and count) even if this browser cannot give us sound.
   */
  unlock() {
    if (this.ctx) {
      if (this.ctx.state !== 'running') void this.ctx.resume();
      return;
    }
    const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return;
    let ctx: AudioContext | null = null;
    try {
      ctx = new Ctor({ latencyHint: 'interactive' });
      this.finishPrep();

      const limiter = ctx.createDynamicsCompressor();
      limiter.threshold.value = -10;
      limiter.knee.value = 8;
      limiter.ratio.value = 6;
      limiter.attack.value = 0.002;
      limiter.release.value = 0.2;
      const master = ctx.createGain();
      master.gain.value = 0.8;
      limiter.connect(master).connect(ctx.destination);

      const dry = ctx.createGain();
      dry.connect(limiter);

      const room = ctx.createConvolver();
      room.buffer = makeRoom(ctx.sampleRate);
      const wet = ctx.createGain();
      wet.gain.value = 0.16;
      dry.connect(room).connect(wet).connect(limiter);

      // only publish the context once the whole graph exists, so play() never sees half of it
      this.out = limiter;
      this.dry = dry;
      this.roomIn = room;
      this.ctx = ctx;
      void ctx.resume();
    } catch (err) {
      console.warn('audio unavailable', err);
      void ctx?.close();
    }
  }

  private play(buf: AudioBuffer, gain: number, rate = 1, when = 0) {
    const ctx = this.ctx;
    if (!ctx) return;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = rate;
    const g = ctx.createGain();
    g.gain.value = gain;
    src.connect(g).connect(this.dry);
    src.start(ctx.currentTime + when);
  }

  press() {
    this.play(this.clunk?.press, 0.55, 0.95 + Math.random() * 0.1);
  }

  ring() {
    if (!this.ctx) return;
    const buf = this.rings[this.n++ % this.rings.length];
    this.play(buf, 0.85, 0.992 + Math.random() * 0.016, 0.004);
  }

  /**
   * Another visitor rang. Place a distant, quieter ding in the 180° field in front of
   * the listener, at an angle fixed by that visitor's session id.
   */
  remote(sessionId: string) {
    const ctx = this.ctx;
    if (!ctx) return;
    // stable hash of the id -> azimuth in [-90°, +90°]
    let h = 2166136261;
    for (let i = 0; i < sessionId.length; i++) h = Math.imul(h ^ sessionId.charCodeAt(i), 16777619) >>> 0;
    const az = ((h / 4294967296) - 0.5) * Math.PI;
    const dist = 22 + ((h >>> 8) % 100) / 100 * 10;

    const src = ctx.createBufferSource();
    src.buffer = this.rings[(h >>> 4) % this.rings.length];
    src.playbackRate.value = 0.94 + (((h >>> 12) % 100) / 100) * 0.12; // each visitor's bell is a touch different

    const air = ctx.createBiquadFilter(); // distance soaks up the highs
    air.type = 'lowpass';
    air.frequency.value = 3800;
    air.Q.value = 0.3;

    const gain = ctx.createGain();
    gain.gain.value = 0.55;

    const pan = ctx.createPanner();
    pan.panningModel = 'HRTF';
    pan.distanceModel = 'inverse';
    pan.refDistance = 8;
    pan.rolloffFactor = 1;
    pan.positionX.value = Math.sin(az) * dist;
    pan.positionY.value = 0.8;
    pan.positionZ.value = -Math.cos(az) * dist;

    src.connect(air).connect(gain).connect(pan);
    pan.connect(this.out);
    // a generous send into the room so it sounds far away
    const send = ctx.createGain();
    send.gain.value = 0.9;
    pan.connect(send).connect(this.roomIn);
    src.start(ctx.currentTime + 0.01);
  }

  release() {
    this.play(this.clunk?.release, 0.4, 0.95 + Math.random() * 0.1);
  }

  flap() {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    if (now - this.lastFlap < 0.035) return;
    this.lastFlap = now;
    this.play(this.clunk.flap, 0.16, 0.85 + Math.random() * 0.3);
  }
}
