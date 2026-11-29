/**
 * Everything the bell and its lights do over time after a press: the button's spring, the dome's
 * vibration, the focus rack, the digits' backlight and the lamp that follows them.
 */

/** exponential approach that rises and falls at different rates */
const toward = (value: number, target: number, up: number, down: number, dt: number) =>
  value + (target - value) * (1 - Math.exp(-(target > value ? up : down) * dt));

const smooth = (v: number) => v * v * (3 - 2 * v);

export class RingMotion {
  // button spring
  private pressPos = 0;
  private pressVel = 0;
  private isHeld = false;
  private heldSim = 0; // simulated seconds held: a long frame can't make a tap miss
  private releasePending = false;
  private rung = false;

  // dome vibration
  private vibT = 99;
  private vibDirX = 1;
  private vibDirZ = 0;
  private impact = 0;

  // lights and focus
  private focusT = 0;
  private focusHold = 0;
  private beamT = 0; // the digit lamp: comes up fast, goes out quickly
  private beamHold = 0;
  private localRing = false; // the focus only racks for rings made here, not for other visitors'
  private glowT = 0; // the digits' backlight: up with the ding, gone quickly
  private glowHold = 0;
  private aimX = 5; // where along the counter the digit lamp points

  /** true while the counter is still flipping */
  busy = false;

  constructor(
    private on: {
      /** the button bottomed out, or `strike` was called: the bell rings now */
      strike: () => void;
      release: () => void;
    },
  ) {}

  get held() {
    return this.isHeld;
  }

  /** Push the button down. False if it already is. */
  pressDown() {
    if (this.isHeld) return false;
    this.isHeld = true;
    this.heldSim = 0;
    this.releasePending = false;
    return true;
  }

  /** Let go; the button comes up once it has had time to bottom out. False if it wasn't down. */
  letGo() {
    if (!this.isHeld) return false;
    this.releasePending = true;
    return true;
  }

  strike() {
    this.localRing = true;
    this.on.strike();
    this.vibT = 0;
    const a = Math.random() * Math.PI * 2;
    this.vibDirX = Math.cos(a);
    this.vibDirZ = Math.sin(a);
    this.impact = 1;
  }

  /** Advance by `dt` seconds. `countOn` advances the counter and says whether it is still flipping. */
  step(dt: number, countOn: (dt: number) => boolean) {
    this.stepButton(dt);
    this.vibT += dt;
    this.impact *= Math.exp(-dt / 0.05);
    this.stepLights(dt, (this.busy = countOn(dt)));
  }

  private stepButton(dt: number) {
    if (this.isHeld) this.heldSim += dt;
    if (this.isHeld && this.releasePending && this.heldSim > 0.11) {
      this.isHeld = false;
      this.releasePending = false;
      this.on.release();
    }
    const target = this.isHeld ? 1 : 0;
    const k = 2600;
    const c = 2 * Math.sqrt(k) * 0.78;
    const steps = Math.max(1, Math.ceil(dt / 0.004));
    const h = dt / steps;
    for (let i = 0; i < steps; i++) {
      this.pressVel += (k * (target - this.pressPos) - c * this.pressVel) * h;
      this.pressPos += this.pressVel * h;
      if (this.pressPos > 1) {
        this.pressPos = 1;
        this.pressVel *= -0.15;
      }
      if (this.pressPos < 0) {
        this.pressPos = 0;
        this.pressVel *= -0.1;
      }
    }
    // ring when the button bottoms out; a stalled frame must never swallow a tap
    if ((this.pressPos > 0.75 || (this.isHeld && this.heldSim > 0.07)) && !this.rung) {
      this.rung = true;
      this.strike();
    }
    if (this.pressPos < 0.3) this.rung = false;
  }

  private stepLights(dt: number, busy: boolean) {
    if (!busy) this.localRing = false;
    if (this.localRing && busy) this.focusHold = 1.7;
    else this.focusHold = Math.max(0, this.focusHold - dt);
    const focusTarget = (this.localRing && busy) || this.focusHold > 0 ? 1 : 0;
    this.focusT = toward(this.focusT, focusTarget, 12, 0.75, dt);

    this.glowHold = busy ? 0.25 : Math.max(0, this.glowHold - dt);
    const glowTarget = busy || this.glowHold > 0 ? 1 : 0;
    this.glowT = toward(this.glowT, glowTarget, 16, 6, dt);
    if (glowTarget === 0 && this.glowT < 0.003) this.glowT = 0;

    this.beamHold = busy ? 0.4 : Math.max(0, this.beamHold - dt);
    const beamTarget = busy || this.beamHold > 0 ? 1 : 0;
    this.beamT = toward(this.beamT, beamTarget, 14, 4.5, dt);
    if (beamTarget === 0 && this.beamT < 0.003) this.beamT = 0;
  }

  /** Swing the digit lamp towards the digits that are flipping; at rest it settles on `restX`. */
  aimLamp(dt: number, flipping: number[], restX: number) {
    if (flipping.length) {
      const mean = flipping.reduce((sum, x) => sum + x, 0) / flipping.length;
      this.aimX += (mean - this.aimX) * (1 - Math.exp(-6 * dt));
    } else if (!this.busy) {
      // the window may have changed (rotation): settle onto the ones digit
      this.aimX += (restX - this.aimX) * (1 - Math.exp(-3 * dt));
    }
    return this.aimX;
  }

  /** false once nothing here would change the picture */
  get moving() {
    return (
      this.isHeld ||
      this.pressPos > 0.002 ||
      Math.abs(this.pressVel) > 0.01 ||
      this.vibT < 4 ||
      this.busy ||
      this.focusHold > 0 ||
      this.beamT > 0 ||
      this.glowT > 0 ||
      Math.abs(this.focusT) > 0.002
    );
  }

  /** what to draw: the button, the dome and the lights as they are now */
  get pose() {
    const { vibT, vibDirX, vibDirZ, impact, pressPos } = this;
    const A = Math.exp(-vibT / 0.7);
    const osc = Math.sin(2 * Math.PI * 31 * vibT);
    const osc2 = Math.sin(2 * Math.PI * 47 * vibT + 1.3);
    const swing = 0.0075 * A * osc + 0.002 * A * osc2;
    return {
      press: pressPos,
      tilt: [swing * vibDirZ + 0.004 * impact * vibDirZ, swing * -vibDirX - 0.004 * impact * vibDirX],
      lift: 0.012 * pressPos + 0.004 * A * Math.sin(2 * Math.PI * 58 * vibT),
      vib: vibT < 4 ? 0.0045 * A : 0,
      phase: vibT * 240,
      /** 0..1: focus on the bell .. on the counter */
      focus: smooth(this.focusT),
      glow: smooth(this.glowT),
      beam: smooth(this.beamT),
    };
  }
}
