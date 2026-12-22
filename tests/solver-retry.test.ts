import { gzipSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import { fetchLoader } from '../src/data/solver-loader';
import { solvedDeck } from '../src/spots/solved';
import { SolverUnavailableError } from '../src/strategy/errors';
import { flopFile, setSolverLoader } from '../src/strategy/solver/store';
import { FIXTURE, fileLoader } from './helpers/solver-data';

afterEach(() => vi.unstubAllGlobals());

it('retries the deck and individual files after temporary failures', async () => {
  const seen = new Set<string>();
  const read = fileLoader(FIXTURE);
  setSolverLoader(async (path) => {
    if (seen.has(path)) return read(path);
    seen.add(path);
    throw new Error('offline');
  });
  await expect(solvedDeck(30, 'BTN')).rejects.toThrow(SolverUnavailableError);
  expect(await solvedDeck(30, 'BTN')).toBeTruthy();
  await expect(flopFile('BTN', 'AsJh4d')).rejects.toThrow(SolverUnavailableError);
  expect(await flopFile('BTN', 'AsJh4d')).toBeTruthy();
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
