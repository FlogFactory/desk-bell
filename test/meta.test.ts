import { describe, expect, it } from 'vitest';
import html from '../index.html?raw';
import card from '../public/og.png?inline';

/** read a `<meta property|name="key" content="…" />` out of the raw index.html */
function meta(key: string): string | undefined {
  return html.match(new RegExp(`<meta\\s+(?:property|name)="${key}"\\s+content="([^"]*)"`))?.[1];
}

describe('social card', () => {
  it('labels the page as the site that gets shared', () => {
    expect(meta('og:title')).toBe('Please ring for service.');
    expect(meta('og:description')).toBe('Please ring for service.');
    expect(meta('og:type')).toBe('website');
    expect(meta('og:url')).toBe('https://pleaseringforservice.burmister.com/');
    expect(meta('twitter:card')).toBe('summary_large_image');
    expect(meta('twitter:title')).toBe('Please ring for service.');
    expect(meta('twitter:description')).toBe('Please ring for service.');
  });

  it('points at the card image with an absolute https url', () => {
    const image = meta('og:image');
    expect(image).toBe('https://pleaseringforservice.burmister.com/og.png');
    expect(meta('twitter:image')).toBe(image);
    expect(meta('og:image:width')).toBe('1200');
    expect(meta('og:image:height')).toBe('630');
    expect(meta('og:image:alt')).toMatch(/\S/);
    expect(meta('twitter:image:alt')).toBe(meta('og:image:alt'));
  });

  it('ships a 1200x630 png at that path', () => {
    expect(card.startsWith('data:image/png;base64,')).toBe(true);
    const bytes = Uint8Array.from(atob(card.slice(card.indexOf(',') + 1)), (c) => c.charCodeAt(0));
    const png = new DataView(bytes.buffer);
    expect([...bytes.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect(png.getUint32(16)).toBe(1200);
    expect(png.getUint32(20)).toBe(630);
  });
});
