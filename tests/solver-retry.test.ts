import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fetchLoader } from '../src/data/solver-loader';
import { gunzipSync, gzipSync } from 'node:zlib';
import { flopFile, setSolverLoader } from '../src/strategy/solver/store';
import { solvedDeck } from '../src/spots/solved';

it('retries the deck and individual files after temporary failures', async () => {
  const seen = new Set<string>();
  setSolverLoader(async path => {
    if (!seen.has(path)) {
      seen.add(path);
      throw new Error('offline');
    }
    const bytes = readFileSync('tests/fixtures/solver/' + path);
    return new Uint8Array(path.endsWith('.gz') ? gunzipSync(bytes) : bytes).buffer;
  });
  expect(await solvedDeck(30, 'BTN')).toBeNull();
  expect(await solvedDeck(30, 'BTN')).toBeTruthy();
  expect(await flopFile(30, 'BTN', 'AsJh4d')).toBeNull();
  expect(await flopFile(30, 'BTN', 'AsJh4d')).toBeTruthy();
});

afterEach(() => {
  vi.unstubAllGlobals();
  setSolverLoader(null);
});

it('unpacks gzip once and distinguishes absent data from temporary errors', async () => {
  const bytes = new TextEncoder().encode('solver');
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response(new Uint8Array(gzipSync(bytes))))
    .mockResolvedValueOnce(new Response(bytes))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  vi.stubGlobal('fetch', fetch);
  for (let i = 0; i < 2; i++) expect(new TextDecoder().decode((await fetchLoader('data.gz'))!)).toBe('solver');
  expect(await fetchLoader('missing')).toBeNull();
  await expect(fetchLoader('temporary')).rejects.toThrow('503');
});
