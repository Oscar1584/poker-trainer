import { type SolverFile, parseSolverFile } from './format';

/*
 * Precomputed solver answers: the index of solved flops and the per-flop files, loaded on demand
 * and cached. In the app the files are served under <base>/solver/; tests install a loader that
 * reads them from disk (setSolverLoader).
 */

export interface SolverIndex {
  version: 1;
  /** Folder of the current data set (e.g. "2026-12-18"): file paths change with the data. */
  dataVersion?: string;
  depth: number;
  /** Opener -> canonical flop (e.g. "AsJh4d") -> turn cards stored for every flop line. */
  flops: Record<string, Record<string, string[]>>;
}

/** Returns the bytes at `path` (gunzipped when it ends in .gz), or null when there is no such file. */
export type SolverLoader = (path: string) => Promise<ArrayBuffer | null>;

const unavailable: SolverLoader = async () => null;
let loader: SolverLoader = unavailable;
let indexP: Promise<SolverIndex | null> | null = null;
const files = new Map<string, Promise<SolverFile | null>>();
const MAX_FILES = 48;

/** Replace the loader (tests, tools). Clears every cache. */
export function setSolverLoader(l: SolverLoader | null): void {
  loader = l ?? unavailable;
  indexP = null;
  files.clear();
}

/** The index of solved flops, or null when no solver data is installed. */
export function solverIndex(): Promise<SolverIndex | null> {
  if (!indexP) {
    const request = loader('index.json').then(
      (b) => {
        if (!b) return null;
        // A development server answers a missing file with the app's HTML page: treat anything that
        // isn't a solver index as "no solver data".
        try {
          const idx = JSON.parse(new TextDecoder().decode(b)) as SolverIndex;
          return idx && typeof idx === 'object' && idx.flops ? idx : null;
        } catch {
          return null;
        }
      },
      () => {
        if (indexP === request) indexP = null;
        return null;
      },
    );
    indexP = request;
  }
  return indexP;
}

function cached(key: string, make: () => Promise<SolverFile | null>): Promise<SolverFile | null> {
  const hit = files.get(key);
  if (hit) {
    files.delete(key);
    files.set(key, hit);
    return hit;
  }
  const p = make().catch(() => null);
  files.set(key, p);
  void p.then(file => {
    if (!file && files.get(key) === p) files.delete(key);
  });
  while (files.size > MAX_FILES) files.delete(files.keys().next().value as string);
  return p;
}

async function dataPath(rest: string): Promise<string> {
  const v = (await solverIndex())?.dataVersion;
  return v ? `${v}/${rest}` : rest;
}

export async function flopFile(depth: number, opener: string, canon: string): Promise<SolverFile | null> {
  const path = await dataPath(`${depth}/${opener}/${canon}/flop.bin.gz`);
  return cached(path, async () => {
    const b = await loader(path);
    return b ? parseSolverFile(b) : null;
  });
}

/** Turn decisions after flop line `lineKey` ('x' checked through, 's' / 'm' / 'l' = that c-bet size called). */
export async function turnFile(depth: number, opener: string, canon: string, lineKey: string, turn: string): Promise<SolverFile | null> {
  const path = await dataPath(`${depth}/${opener}/${canon}/${lineKey}-${turn}.bin.gz`);
  return cached(path, async () => {
    const flop = await flopFile(depth, opener, canon);
    if (!flop?.hands) return null;
    const b = await loader(path);
    return b ? parseSolverFile(b, flop.hands) : null;
  });
}
