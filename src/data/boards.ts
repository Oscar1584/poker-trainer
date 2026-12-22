import { classifyFlop } from '../core/board';
import { parseCards } from '../core/cards';
import { rngFromString, shuffle } from '../core/rng';
import { boardId } from '../spots/solved';
import { boardFiles, solverIndex, type SolverIndex } from '../strategy/solver/store';
import { cacheName, dropSolverCaches, solverFile } from './solver-loader';

/*
 * Boards saved on this device, for training without a connection. A board counts as saved once all
 * its files are in the browser's storage: its flop decisions and every stored turn after each line.
 */

/** Average download per board, for the size shown before saving. */
export const MB_PER_BOARD = 0.24;
const PARALLEL = 6;

export interface SavedBoards {
  saved: ReadonlySet<string>;
  /** Every solved board. */
  total: number;
}

/** The list of saved boards, kept next to their files: counting the files themselves takes seconds. */
const LIST = '/saved-boards.json';

async function savedList(dataVersion: string): Promise<string[]> {
  const list = await (await caches.open(cacheName(dataVersion))).match(LIST);
  return list ? list.json() : [];
}

/** Which boards are saved. Files of an older data set are removed on the way. */
export async function savedBoards(): Promise<SavedBoards> {
  const idx = await solverIndex();
  const total = Object.values(idx.flops).reduce((sum, flops) => sum + Object.keys(flops).length, 0);
  if (typeof caches === 'undefined') return { saved: new Set(), total };
  await dropSolverCaches(idx.dataVersion);
  return { saved: new Set(await savedList(idx.dataVersion)), total };
}

/**
 * The order boards are saved in: shared evenly between the openers, one of every board type first,
 * then at random, so even a small set covers all kinds of flops.
 */
export function savingOrder(idx: SolverIndex): { id: string; opener: string; flop: string }[] {
  const rng = rngFromString(`boards|${idx.dataVersion}`);
  const ranked = Object.keys(idx.flops).flatMap((opener) => {
    const types = new Set<string>();
    const first: string[] = [];
    const rest: string[] = [];
    for (const flop of shuffle(rng, Object.keys(idx.flops[opener]))) {
      const type = classifyFlop(parseCards(flop));
      (types.has(type) ? rest : first).push(flop);
      types.add(type);
    }
    return [...first, ...rest].map((flop, rank) => ({ id: boardId(opener, flop), opener, flop, rank }));
  });
  return ranked.sort((a, b) => a.rank - b.rank);
}

/** Saves `count` more boards. Stops early when aborted; finished boards stay saved. */
export async function saveBoards(count: number, onSaved: (done: number) => void, signal: AbortSignal): Promise<void> {
  const [idx, { saved }] = await Promise.all([solverIndex(), savedBoards()]);
  const todo = savingOrder(idx).filter((b) => !saved.has(b.id)).slice(0, count);
  const cache = await caches.open(cacheName(idx.dataVersion));
  let done = 0;
  for (const board of todo) {
    const files = boardFiles(idx, board.opener, board.flop);
    const next = async (): Promise<void> => {
      for (let file = files.pop(); file && !signal.aborted; file = files.pop())
        if (!(await solverFile(file, true))) throw new Error('A board file is missing on the server');
    };
    await Promise.all(Array.from({ length: PARALLEL }, next));
    if (signal.aborted) return;
    await cache.put(LIST, Response.json([...(await savedList(idx.dataVersion)), board.id]));
    onSaved(++done);
  }
}

/** After a failed download, how long to keep to the saved boards before trying the network again. */
const RETRY_AFTER_MS = 60_000;

/** The saved boards while there is no connection, otherwise null. `lost`: a download just failed. */
export function offlineBoards(): (lost: boolean) => Promise<ReadonlySet<string> | null> {
  let boards: Promise<ReadonlySet<string>> | null = null;
  let retryAt = 0;
  return async (lost) => {
    if (lost) retryAt = Date.now() + RETRY_AFTER_MS;
    if (navigator.onLine !== false && Date.now() >= retryAt) {
      boards = null;
      return null;
    }
    boards ??= savedBoards().then((b) => b.saved);
    return boards.catch((err) => {
      boards = null;
      throw err;
    });
  };
}

/** Frees the space the saved boards take. */
export const removeSavedBoards = (): Promise<void> => dropSolverCaches();
