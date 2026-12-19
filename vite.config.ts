/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import preact from '@preact/preset-vite';
import { VitePWA } from 'vite-plugin-pwa';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

// Shown in Settings and in problem reports: package version plus the commit it was built from.
function appVersion(): string {
  const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };
  let sha = process.env.GITHUB_SHA?.slice(0, 7) ?? '';
  if (!sha) {
    try {
      sha = execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    } catch {
      sha = '';
    }
  }
  return sha ? `${pkg.version} (${sha})` : pkg.version;
}

// Served from https://oscar1584.github.io/poker-trainer/
const base = process.env.BASE_PATH ?? '/poker-trainer/';

export default defineConfig({
  base,
  plugins: [
    preact(),
    VitePWA({
      registerType: 'prompt',
      includeManifestIcons: false, // covered by the PNG and SVG precache glob
      manifest: {
        name: 'Poker Trainer',
        short_name: 'Poker Trainer',
        description: '30bb MTT strategy drills: preflop, flop and turn.',
        theme_color: '#0f1419',
        background_color: '#0f1419',
        display: 'standalone',
        orientation: 'any',
        start_url: base,
        scope: base,
        icons: [
          { src: 'icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg,png,json,woff2}'],
        navigateFallback: `${base}index.html`,
        // Solver answers are too many to precache: each file is cached the first time it is used.
        // File paths carry the data version, so a new data set never serves stale files.
        runtimeCaching: [
          {
            // Workbox serializes this callback without the surrounding Vite config.
            urlPattern: ({ url }) => {
              const solver = new URL('solver/', self.location.href);
              return url.href.startsWith(solver.href) && url.pathname.endsWith('.gz');
            },
            handler: 'CacheFirst',
            options: { cacheName: 'solver-data', expiration: { maxEntries: 4000 } },
          },
        ],
      },
    }),
  ],
  define: { __APP_VERSION__: JSON.stringify(appVersion()) },
  worker: { format: 'es' },
  build: { target: 'es2022', sourcemap: false, reportCompressedSize: true },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    exclude: ['tests/zz-*'],
    testTimeout: 60000,
  },
});
