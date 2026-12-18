import type { Card } from '../../core/cards';
import { cardToString } from '../../core/cards';
import { SUIT_PERMS, applyPerm, canonicalFlop } from '../../core/board';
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

async function gunzip(buf: ArrayBuffer): Promise<ArrayBuffer> {
  const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).arrayBuffer();
}

const fetchLoader: SolverLoader = async (path) => {
  const base = (import.meta.env?.BASE_URL as string | undefined) ?? '/';
  let res: Response;
  try {
    res = await fetch(`${base}solver/${path}`);
  } catch {
    return null;
  }
  if (!res.ok) return null;
  const buf = await res.arrayBuffer();
  // Some servers send .gz files with Content-Encoding: gzip, so the browser has already unpacked
  // them: unpack only when the bytes still start with the gzip magic number.
  const head = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
  return head[0] === 0x1f && head[1] === 0x8b ? gunzip(buf) : buf;
};

let loader: SolverLoader = fetchLoader;
let indexP: Promise<SolverIndex | null> | null = null;
const files = new Map<string, Promise<SolverFile | null>>();
const MAX_FILES = 48;

/** Replace the loader (tests, tools). Clears every cache. */
export function setSolverLoader(l: SolverLoader | null): void {
  loader = l ?? fetchLoader;
  indexP = null;
  files.clear();
}

/** The index of solved flops, or null when no solver data is installed. */
export function solverIndex(): Promise<SolverIndex | null> {
  if (!indexP) {
    indexP = loader('index.json').then(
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
      () => null,
    );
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

// ---------------------------------------------------------------------------------------------
// Suit mapping

/** Suit permutations (SUIT_PERMS indices) that turn this flop into its canonical form. */
export function canonicalPerms(flop: readonly Card[]): { canon: string; perms: number[] } {
  const c = canonicalFlop(flop);
  const want = [...c].sort((a, b) => a - b).join(',');
  const perms: number[] = [];
  SUIT_PERMS.forEach((p, i) => {
    const got = flop.map((x) => applyPerm(x, p)).sort((a, b) => a - b).join(',');
    if (got === want) perms.push(i);
  });
  return { canon: c.map(cardToString).join(''), perms };
}

export const permCard = (c: Card, p: number): Card => applyPerm(c, SUIT_PERMS[p]);

/** The inverse of permutation p, as a SUIT_PERMS index. */
export function inversePerm(p: number): number {
  const perm = SUIT_PERMS[p];
  const inv = [0, 0, 0, 0];
  perm.forEach((to, from) => (inv[to] = from));
  return SUIT_PERMS.findIndex((q) => q.every((v, i) => v === inv[i]));
}
