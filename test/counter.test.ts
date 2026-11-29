import { describe, expect, it } from 'vitest';
import { DIGITS, FlipCounter } from '../src/counter';

/** run the machine until it settles, collecting every number it lands on */
function landings(counter: FlipCounter) {
  const read = () => Number(Array.from({ length: DIGITS }, (_, i) => counter.state(i)[0]).join(''));
  const seen: number[] = [];
  while (counter.busy) {
    counter.update(0.05);
    if (seen.at(-1) !== read()) seen.push(read());
  }
  return seen;
}

describe('FlipCounter', () => {
  it('does not climb through queued numbers it has since been told to take back', () => {
    const counter = new FlipCounter();
    counter.set(10);
    for (let n = 11; n <= 20; n++) counter.to(n);
    counter.to(14);
    const seen = landings(counter);
    expect(Math.max(...seen)).toBe(14);
    expect(seen.at(-1)).toBe(14);
  });

  it('still flips down from a number already on show', () => {
    const counter = new FlipCounter();
    counter.set(11);
    counter.to(10);
    expect(landings(counter).at(-1)).toBe(10);
  });
});
