// Run after npm run build. Exercise the generated worker outside Vite's configuration scope.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { gzipSync } from 'node:zlib';

const dist = new URL('../dist/', import.meta.url);
const html = readFileSync(new URL('index.html', dist), 'utf8');
const entry = html.match(/src="[^"]*?(assets\/index-[^"/]+\.js)"/)?.[1];
assert(entry, 'Missing main entry');
const bytes = gzipSync(readFileSync(new URL(entry, dist))).length;
console.log('Main entry (gzip)', bytes, 'bytes');
assert(bytes <= 20 * 1024, 'Main entry exceeds 20 KiB compressed. Check lazy imports.');

const worker = readFileSync(new URL('sw.js', dist), 'utf8');
for (const base of ['/', '/poker-trainer/']) {
  const location = new URL('sw.js', 'https://example.org' + base);
  const self = { location, addEventListener() {}, define: (_, factory) => factory(workbox) };
  let precached;
  const workbox = {
    precacheAndRoute(entries) { precached = entries.map(e => e.url); },
    registerRoute() {},
    clientsClaim() {},
    cleanupOutdatedCaches() {},
    createHandlerBoundToURL() {},
    NavigationRoute: class {},
    CacheFirst: class {},
  };
  runInNewContext(worker, { URL, self, define: self.define, location }, { timeout: 1000 });
  assert(precached.includes(entry));
  // The board list is part of the offline copy. The boards themselves are saved from Settings.
  if (existsSync(new URL('solver/index.json', dist))) assert(precached.includes('solver/index.json'));
  // Solver files and the fonts of the looks load when they are needed.
  assert(!precached.some(path => /\.(gz|woff2)$/.test(path)));
  for (const icon of ['icon.svg', 'icon-192.png']) {
    assert.equal(precached.filter(url => url === icon).length, 1, icon);
  }
}
console.log('Service worker checks passed.');
