import { defineConfig } from 'vite';
import { cloudflare } from '@cloudflare/vite-plugin';
import typegpu from 'unplugin-typegpu/vite';

export default defineConfig({
  plugins: [typegpu(), cloudflare()],
  build: {
    // every WebGPU browser supports modulepreload, so the hint polyfill is dead weight
    modulePreload: { polyfill: false },
    rolldownOptions: {
      output: {
        codeSplitting: {
          // the runtime dwarfs the app: split it so a redeploy keeps the cached copy
          groups: [
            {
              name: 'typegpu',
              test: /node_modules[\\/](typegpu|tinyest|typed-binary|tsover-runtime)[\\/]/,
            },
          ],
        },
      },
    },
  },
});
