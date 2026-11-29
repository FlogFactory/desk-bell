/** Where things stand in the world. Plain numbers, read by the shaders, the camera and the frame loop. */
import { DIGITS } from './counter';

/** The counter board (world units: the bell base has a radius of ~1.1). */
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
/** width of three digits and the comma after them */
export const GROUP = 3 * CTR.pitch + CTR.commaPitch;
export const COUNTER_WIDTH = 9 * CTR.pitch + 2 * CTR.commaPitch;
/** nine digits and two commas: every fourth slot is a comma */
export const SLOT_COUNT = 11;

/** the glyph atlas: one cell per character, in a grid */
export const GLYPHS = '0123456789,';
export const GLYPH_CELL_W = 512;
export const GLYPH_COLS = 6;
export const GLYPH_ROWS = 2;

/** centre of digit `i` (0 is the most significant) along the board */
export function digitX(i: number) {
  const g = Math.floor(i / 3);
  const k = i % 3;
  return -COUNTER_WIDTH / 2 + g * GROUP + (k + 0.5) * CTR.pitch;
}

/** (old glyph, new glyph, flap angle) */
export type SlotState = [number, number, number];

/** what each slot of the board shows, given each digit's state */
export function slotStates(digit: (i: number) => SlotState): SlotState[] {
  const comma = GLYPHS.indexOf(',');
  return Array.from({ length: SLOT_COUNT }, (_, s) => {
    const g = Math.floor(s / 4);
    const k = s - g * 4;
    return k === 3 ? [comma, comma, 0] : digit(g * 3 + k);
  });
}

/** the digits that are mid-flip, as their positions along the board */
export function flippingXs(digit: (i: number) => SlotState): number[] {
  const xs: number[] = [];
  for (let i = 0; i < DIGITS; i++) {
    const [from, to] = digit(i);
    if (from !== to) xs.push(digitX(i));
  }
  return xs;
}

/** The bell as the camera and the pointer see it; keep in step with its geometry in scene.ts. */
export const BELL = {
  silhouetteR: 1.32, // half width of the silhouette
  top: 1.6,
  front: 0.85, // how far its front edge comes towards the viewer
  phoneHalfW: 1.17, // half width that fills its share of a phone screen
  midY: 0.75, // what the camera orbits and focuses on
  hitY: 0.72, // centre of the ellipsoid a tap must land in
};
