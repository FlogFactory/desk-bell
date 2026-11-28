import { defineConfig } from 'vite';
import { cloudflare } from '@cloudflare/vite-plugin';
import typegpu from 'unplugin-typegpu/vite';

export default defineConfig({
  plugins: [typegpu(), cloudflare()],
});
