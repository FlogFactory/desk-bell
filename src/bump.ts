/**
 * Procedural brass micro-surface, baked once at start-up into a tileable
 * normal map (rg = slope, b = height). It layers what real handled brass has:
 *  - orange-peel grain from the casting and buffing, at several scales
 *  - long polishing scratches in a couple of preferred directions + swirl marks
 *  - a dust of hairline scratches
 *  - tiny pits and dents
 */

export const BUMP_SIZE = 2048;
export const BUMP_TILE = 2.5; // world units covered by one tile

function mulberry32(a: number) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** tileable value noise, 0..1 */
function addNoise(out: Float32Array, size: number, freq: number, amp: number, rnd: () => number) {
  const grid = new Float32Array(freq * freq);
  for (let i = 0; i < grid.length; i++) grid[i] = rnd();
  const scale = freq / size;
  for (let y = 0; y < size; y++) {
    const gy = y * scale;
    const iy = Math.floor(gy);
    const fy = gy - iy;
    const sy = fy * fy * (3 - 2 * fy);
    const r0 = (iy % freq) * freq;
    const r1 = ((iy + 1) % freq) * freq;
    for (let x = 0; x < size; x++) {
      const gx = x * scale;
      const ix = Math.floor(gx);
      const fx = gx - ix;
      const sx = fx * fx * (3 - 2 * fx);
      const x0 = ix % freq;
      const x1 = (ix + 1) % freq;
      const a = grid[r0 + x0];
      const b = grid[r0 + x1];
      const c = grid[r1 + x0];
      const d = grid[r1 + x1];
      const v = a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
      out[y * size + x] += (v - 0.5) * amp;
    }
  }
}

export async function makeBrassBump(size = BUMP_SIZE): Promise<ImageBitmap> {
  const rnd = mulberry32(20261128);
  const h = new Float32Array(size * size);

  // --- casting / buffing grain
  const octaves: [number, number][] = [
    [8, 0.6],
    [24, 0.35],
    [64, 0.2],
    [160, 0.13],
    [400, 0.08],
    [900, 0.05],
  ];
  for (const [f, a] of octaves) addNoise(h, size, f, a, rnd);

  // --- scratches and pits drawn onto a canvas (wrapped so the tile stays seamless)
  const cv = document.createElement('canvas');
  cv.width = cv.height = size;
  const g = cv.getContext('2d')!;
  g.fillStyle = 'rgb(128,128,128)';
  g.fillRect(0, 0, size, size);
  g.lineCap = 'round';

  const wrapStroke = (x: number, y: number, len: number, ang: number, w: number, color: string) => {
    const dx = Math.cos(ang) * len;
    const dy = Math.sin(ang) * len;
    g.strokeStyle = color;
    g.lineWidth = w;
    for (let ox = -1; ox <= 1; ox++) {
      for (let oy = -1; oy <= 1; oy++) {
        const sx = x + ox * size;
        const sy = y + oy * size;
        if (sx + Math.min(0, dx) > size || sx + Math.max(0, dx) < 0) continue;
        if (sy + Math.min(0, dy) > size || sy + Math.max(0, dy) < 0) continue;
        g.beginPath();
        g.moveTo(sx, sy);
        g.lineTo(sx + dx, sy + dy);
        g.stroke();
      }
    }
  };

  const prefer = [0.35, 1.9];
  const pickAngle = () => {
    const r = rnd();
    if (r < 0.4) return prefer[0] + (rnd() - 0.5) * 0.35;
    if (r < 0.7) return prefer[1] + (rnd() - 0.5) * 0.35;
    return rnd() * Math.PI;
  };
  const stroke = (a: number) => {
    // each scratch is a groove with a slightly raised lip beside it
    return rnd() < 0.5 ? `rgba(0,0,0,${a})` : `rgba(255,255,255,${a})`;
  };

  // long polishing scratches
  for (let i = 0; i < 700; i++) {
    wrapStroke(rnd() * size, rnd() * size, 150 + rnd() * 900, pickAngle(), 0.7 + rnd() * 1.1, stroke(0.06 + rnd() * 0.22));
  }
  // buffing swirls: short arcs
  for (let i = 0; i < 900; i++) {
    const x = rnd() * size;
    const y = rnd() * size;
    const ang = rnd() * Math.PI * 2;
    wrapStroke(x, y, 30 + rnd() * 140, ang, 0.8 + rnd() * 0.8, stroke(0.04 + rnd() * 0.12));
  }
  // dust of hairlines
  for (let i = 0; i < 7000; i++) {
    wrapStroke(rnd() * size, rnd() * size, 8 + rnd() * 110, pickAngle() + (rnd() - 0.5) * 0.9, 0.5 + rnd() * 0.5, stroke(0.05 + rnd() * 0.2));
  }
  // pits and dents
  for (let i = 0; i < 650; i++) {
    const x = rnd() * size;
    const y = rnd() * size;
    const r = 0.8 + rnd() * rnd() * 4;
    for (let ox = -1; ox <= 1; ox++) {
      for (let oy = -1; oy <= 1; oy++) {
        const gr = g.createRadialGradient(x + ox * size, y + oy * size, 0, x + ox * size, y + oy * size, r);
        gr.addColorStop(0, 'rgba(0,0,0,0.55)');
        gr.addColorStop(0.7, 'rgba(0,0,0,0.25)');
        gr.addColorStop(1, 'rgba(0,0,0,0)');
        g.fillStyle = gr;
        g.fillRect(x + ox * size - r, y + oy * size - r, r * 2, r * 2);
      }
    }
  }

  const px = g.getImageData(0, 0, size, size).data;
  for (let i = 0; i < size * size; i++) {
    h[i] += ((px[i * 4] - 128) / 128) * 0.1;
  }

  // --- height -> slopes, wrapped
  const K = 24;
  const out = new Uint8ClampedArray(size * size * 4);
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < h.length; i++) {
    lo = Math.min(lo, h[i]);
    hi = Math.max(hi, h[i]);
  }
  for (let y = 0; y < size; y++) {
    const ym = ((y - 1 + size) % size) * size;
    const yp = ((y + 1) % size) * size;
    const yc = y * size;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const dx = (h[yc + xp] - h[yc + xm]) * 0.5;
      const dy = (h[yp + x] - h[ym + x]) * 0.5;
      const o = (yc + x) * 4;
      out[o] = 127.5 + 127.5 * Math.max(-1, Math.min(1, -dx * K));
      out[o + 1] = 127.5 + 127.5 * Math.max(-1, Math.min(1, -dy * K));
      out[o + 2] = (255 * (h[yc + x] - lo)) / (hi - lo);
      out[o + 3] = 255;
    }
  }
  return createImageBitmap(new ImageData(out, size, size), {
    premultiplyAlpha: 'none',
    colorSpaceConversion: 'none',
  });
}
