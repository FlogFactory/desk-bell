import { expect, it } from 'vitest';
import { renderOptions } from '../src/scene';

it('phones render lighter: fewer photons and no halation', () => {
  expect(renderOptions(true)).toEqual({ photons: 1536, halation: false, stillSamples: 12 });
});

it('desktops keep the halation pass', () => {
  expect(renderOptions(false)).toEqual({ photons: 3072, halation: true, stillSamples: 24 });
});
