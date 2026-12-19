// Run after npm run build. Exercise the generated worker outside Vite's configuration scope.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
  let precached, match;
  const workbox = {
    precacheAndRoute(entries) { precached = entries.map(e => e.url); },
    registerRoute(route) { if (typeof route === 'function') match = route; },
    cleanupOutdatedCaches() {},
    createHandlerBoundToURL() {},
    NavigationRoute: class {},
    CacheFirst: class {},
    ExpirationPlugin: class {},
  };
  runInNewContext(worker, { URL, self, define: self.define, location }, { timeout: 1000 });
  assert(precached.includes(entry));
  assert(!precached.some(path => path.includes('mockController')));
  for (const icon of ['icon.svg', 'icon-192.png', 'icon-512.png', 'apple-touch-icon.png']) {
    assert.equal(precached.filter(url => url === icon).length, 1, icon);
  }
  for (const [path, expected] of [
    ['solver/v1/a.bin.gz', true], ['solver/a.gz?v=1', true], ['solver/index.json', false],
    ['other/solver/a.gz', false], ['https://other.example' + base + 'solver/a.gz', false],
  ]) {
    assert.equal(match({ url: new URL(path, location) }), expected, base + ' ' + path);
  }
}
console.log('Service worker cache checks passed.');
