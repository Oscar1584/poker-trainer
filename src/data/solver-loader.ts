import type { SolverLoader } from '../strategy/solver/store';

/*
 * Downloads solver files and keeps every flop and turn file in the browser's storage, one cache per
 * data set, so no file is downloaded twice. The index is part of the app's own offline copy.
 */

const CACHE_PREFIX = 'solver-';
export const cacheName = (dataVersion: string): string => CACHE_PREFIX + dataVersion;

const base = (): string => `${import.meta.env?.BASE_URL ?? '/'}solver/`;

/** Removes the saved files of every data set but `current` (all of them without one). */
export async function dropSolverCaches(current?: string): Promise<void> {
  const stale = (await caches.keys()).filter((name) => name.startsWith(CACHE_PREFIX) && !(current && name === cacheName(current)));
  await Promise.all(stale.map((name) => caches.delete(name)));
}

async function download(path: string): Promise<Response> {
  const res = await fetch(base() + path, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok && res.status !== 404) throw new Error(`Solver download failed (${res.status})`);
  return res;
}

/**
 * Opens a solver file from the cache, or downloads and keeps it. Null when the server has no such
 * file. Training goes on when a file can't be kept (no space left, some private windows); saving
 * boards for offline use passes `mustKeep` to hear about it.
 */
export async function solverFile(path: string, mustKeep = false): Promise<Response | null> {
  const cache = path.endsWith('.gz') && typeof caches !== 'undefined' ? await caches.open(cacheName(path.split('/')[0])).catch(() => null) : null;
  const saved = await cache?.match(base() + path);
  if (saved) return saved;
  const res = await download(path);
  if (res.status === 404) return null;
  try {
    if (!cache) throw new Error('This browser has no storage for boards');
    await cache.put(base() + path, res.clone());
  } catch (err) {
    if (mustKeep) throw err;
  }
  return res;
}

export const fetchLoader: SolverLoader = async (path) => {
  const res = await solverFile(path);
  if (!res) return null;
  const bytes = await res.arrayBuffer();
  // Some servers send .gz files with Content-Encoding: gzip, so the browser has already unpacked
  // them: unpack only when the bytes still start with the gzip magic number.
  const [first, second] = new Uint8Array(bytes, 0, Math.min(2, bytes.byteLength));
  if (first !== 0x1f || second !== 0x8b) return bytes;
  return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
};
