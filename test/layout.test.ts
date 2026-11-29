import { describe, expect, it } from 'vitest';
import { COUNTER_WIDTH, CTR, GLYPHS, digitX, flippingXs, slotStates, type SlotState } from '../src/layout';

const settled = (i: number): SlotState => [i, i, 0];

describe('counter board layout', () => {
  it('puts a comma after every third digit', () => {
    expect(slotStates(settled).map(([glyph]) => GLYPHS[glyph]).join('')).toBe('012,345,678');
  });

  it('places the digits symmetrically inside the board', () => {
    expect(digitX(0)).toBeCloseTo(-COUNTER_WIDTH / 2 + CTR.pitch / 2);
    expect(digitX(8)).toBeCloseTo(COUNTER_WIDTH / 2 - CTR.pitch / 2);
    expect(digitX(4)).toBeCloseTo(0);
  });

  it('reports only the digits that are flipping', () => {
    expect(flippingXs((i) => (i === 8 ? [1, 2, 0.5] : settled(i)))).toEqual([digitX(8)]);
  });
});
