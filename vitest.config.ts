import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: './wrangler.jsonc' } })],
  test: {
    // worktrees and checkouts kept under .claude/ are gitignored: never run their stale copies
    exclude: [...configDefaults.exclude, '**/.claude/**'],
  },
});
