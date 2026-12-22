import { SolverUnavailableError } from '../errors';
import { type SolverFile, parseSolverFile } from './format';

/*
 * Precomputed solver answers: the index of solved flops and the per-flop files, loaded on demand
 * and kept in memory. In the app the files are served under <base>/solver/ (src/data/solver-loader.ts);
 * tests install a loader that reads them from disk.
 */

export interface SolverIndex {
  version: 1;
  /** Folder of the current data set: file paths change with the data. */
  dataVersion: string;
  depth: number;
  /** Opener -> canonical flop (e.g. "AsJh4d") -> turn cards stored for every flop line. */
  flops: Record<string, Record<string, string[]>>;
}

/** Returns the bytes at `path` (gunzipped when it ends in .gz), or null when there is no such file. */
export type SolverLoader = (path: string) => Promise<ArrayBuffer | null>;

/** Flop lines with stored turns: checked through, and the small and large bet called. */
const FLOP_LINES = ['x', 's', 'l'] as const;

const MAX_FILES = 48;
const files = new Map<string, Promise<SolverFile>>();
let loader: SolverLoader = async () => null;
let index: Promise<SolverIndex> | null = null;

/** Replace the loader. Clears everything loaded so far. */
export function setSolverLoader(next: SolverLoader): void {
  loader = next;
  index = null;
  files.clear();
}

async function load(path: string): Promise<ArrayBuffer> {
  let bytes: ArrayBuffer | null;
  try {
    bytes = await loader(path);
  } catch {
    throw new SolverUnavailableError();
  }
  if (!bytes) throw new SolverUnavailableError('The solver data is missing on this server.');
  return bytes;
}

async function loadIndex(): Promise<SolverIndex> {
  const text = new TextDecoder().decode(await load('index.json'));
  try {
    const parsed = JSON.parse(text) as SolverIndex;
    if (parsed.flops && parsed.dataVersion) return parsed;
  } catch {
    // A development server answers a missing file with the app's HTML page.
  }
  throw new SolverUnavailableError('The solver data is missing on this server.');
}

/** The index of solved flops. A failed load is tried again on the next call. */
export function solverIndex(): Promise<SolverIndex> {
  if (!index) {
    const request = loadIndex();
    index = request;
    request.catch(() => {
      if (index === request) index = null;
    });
  }
  return index;
}

const flopFolder = (idx: SolverIndex, opener: string, canon: string): string => `${idx.dataVersion}/${idx.depth}/${opener}/${canon}`;

/** Every file of one solved flop: its flop decisions, and each stored turn after each flop line. */
export function boardFiles(idx: SolverIndex, opener: string, canon: string): string[] {
  const folder = flopFolder(idx, opener, canon);
  return [`${folder}/flop.bin.gz`, ...FLOP_LINES.flatMap((line) => idx.flops[opener][canon].map((turn) => `${folder}/${line}-${turn}.bin.gz`))];
}

/** Keeps the most recently used files. A failed load is forgotten, so the next call tries again. */
function cached(path: string, read: () => Promise<SolverFile>): Promise<SolverFile> {
  const file = files.get(path) ?? read();
  files.delete(path);
  files.set(path, file);
  file.catch(() => {
    if (files.get(path) === file) files.delete(path);
  });
  if (files.size > MAX_FILES) files.delete(files.keys().next().value!);
  return file;
}

export async function flopFile(opener: string, canon: string): Promise<SolverFile> {
  const path = `${flopFolder(await solverIndex(), opener, canon)}/flop.bin.gz`;
  return cached(path, async () => parseSolverFile(await load(path)));
}

/** Turn decisions after a flop line: 'x' checked through, 's' or 'l' that bet size called. */
export async function turnFile(opener: string, canon: string, line: string, turn: string): Promise<SolverFile> {
  const path = `${flopFolder(await solverIndex(), opener, canon)}/${line}-${turn}.bin.gz`;
  return cached(path, async () => {
    const [flop, bytes] = await Promise.all([flopFile(opener, canon), load(path)]);
    return parseSolverFile(bytes, flop.hands);
  });
}
