/**
 * Nine-digit split-flap counter state.
 *
 * Counting is a queue of whole-number steps. A step only starts once the
 * previous one has fully landed, and every digit that changes in a step flips
 * together, so a carry (…89 → …90) rolls the tens in the same step the ones go
 * 9 → 0 — never before it. A rapid burst of rings simply makes the machine
 * work through the queue a little faster; it never reorders the digits.
 */

export const DIGITS = 9;

interface Anim {
  from: number;
  to: number;
  t: number; // seconds; negative while waiting for the carry cascade
  dur: number;
  landed: boolean;
}

interface Digit {
  shown: number; // settled value
  anim: Anim | null;
}

const FALL = 0.74; // fraction of the flip spent falling
const CASCADE = 0.1; // seconds between successive orders of a carry

export function digitsOf(n: number): number[] {
  const s = Math.max(0, Math.floor(n)).toString().padStart(DIGITS, '0').slice(-DIGITS);
  return [...s].map(Number);
}

export class FlipCounter {
  private digits: Digit[] = Array.from({ length: DIGITS }, () => ({ shown: 0, anim: null }));
  private steps: number[] = [];
  private value = 0; // latest target (what the display will read when it catches up)
  /** called whenever a flap lands (for the mechanical clack) */
  onLand: (() => void) | null = null;

  get busy() {
    return this.steps.length > 0 || this.digits.some((d) => d.anim);
  }

  /** Jump without animating. */
  set(n: number) {
    this.value = n;
    this.steps.length = 0;
    digitsOf(n).forEach((v, i) => {
      this.digits[i].shown = v;
      this.digits[i].anim = null;
    });
  }

  /** Count up to `n`, one step at a time; going down (a rejected ring) is a single flip. */
  to(n: number) {
    if (n === this.value) return;
    const gap = n - this.value;
    if (gap > 0 && gap <= 40) {
      for (let v = this.value + 1; v <= n; v++) this.steps.push(v);
    } else {
      // never climb through queued numbers that have since been taken back
      if (gap < 0) this.steps = this.steps.filter((v) => v < n);
      this.steps.push(n);
    }
    this.value = n;
  }

  update(dt: number) {
    // start the next step only when every digit has settled
    if (this.steps.length && !this.digits.some((d) => d.anim)) {
      // a long backlog (a very fast burst): skip ahead, keeping the final steps tidy
      while (this.steps.length > 12) this.steps.shift();
      const target = this.steps.shift()!;
      const backlog = this.steps.length;
      const dur = Math.max(0.34, 0.95 / (1 + 0.3 * backlog));
      const next = digitsOf(target);
      let rank = 0;
      for (let i = DIGITS - 1; i >= 0; i--) {
        const d = this.digits[i];
        if (next[i] !== d.shown) {
          d.anim = { from: d.shown, to: next[i], t: -rank * CASCADE, dur, landed: false };
          rank++;
        }
      }
    }

    for (const d of this.digits) {
      const a = d.anim;
      if (!a) continue;
      a.t += dt;
      if (a.t < 0) continue;
      const p = a.t / a.dur;
      if (!a.landed && p >= FALL) {
        a.landed = true;
        this.onLand?.();
      }
      if (p >= 1) {
        d.shown = a.to;
        d.anim = null;
      }
    }
  }

  /** (old, new, flap angle) for digit i */
  state(i: number): [number, number, number] {
    const d = this.digits[i];
    const a = d.anim;
    if (!a) return [d.shown, d.shown, 0];
    if (a.t < 0) return [a.from, a.to, 0];
    const p = Math.min(1, a.t / a.dur);
    let theta: number;
    if (p < FALL) {
      const x = p / FALL;
      theta = Math.PI * Math.pow(x, 2.15); // lazy start, then gravity takes over
    } else {
      const s = (p - FALL) / (1 - FALL);
      theta = Math.PI - 0.3 * Math.exp(-3.6 * s) * Math.abs(Math.sin(3.5 * Math.PI * s));
    }
    return [a.from, a.to, theta];
  }
}
