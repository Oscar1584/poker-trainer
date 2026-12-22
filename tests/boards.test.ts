import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { offlineBoards, removeSavedBoards, saveBoards, savedBoards, savingOrder } from '../src/data/boards';
import { cacheName, fetchLoader } from '../src/data/solver-loader';
import { setSolverLoader, type SolverIndex } from '../src/strategy/solver/store';
import { FIXTURE } from './helpers/solver-data';

/** The browser's cache storage, in memory. */
class FakeCaches {
  readonly stores = new Map<string, Map<string, Response>>();
  full = false;
  open = async (name: string) => {
    if (!this.stores.has(name)) this.stores.set(name, new Map());
    const store = this.stores.get(name)!;
    return {
      match: async (path: string) => store.get(path)?.clone(),
      put: async (path: string, res: Response) => {
        if (this.full) throw new DOMException('no space', 'QuotaExceededError');
        store.set(path, res);
      },
    };
  };
  keys = async () => [...this.stores.keys()];
  delete = async (name: string) => this.stores.delete(name);
}

const BOARD = 'BTN/AsJh4d';
const signal = (): AbortSignal => new AbortController().signal;
let storage: FakeCaches;
let online: boolean;

beforeEach(() => {
  storage = new FakeCaches();
  online = true;
  vi.stubGlobal('caches', storage);
  vi.stubGlobal('navigator', { get onLine() { return online; } });
  vi.stubGlobal('fetch', async (url: string) => {
    if (!online) throw new TypeError('Failed to fetch');
    try {
      return new Response(new Uint8Array(readFileSync(`${FIXTURE}/${url.split('/solver/')[1]}`)));
    } catch {
      return new Response(null, { status: 404 });
    }
  });
  setSolverLoader(fetchLoader);
});
afterEach(() => vi.unstubAllGlobals());

describe('boards saved for offline use', () => {
  it('counts a board once all its files are saved, and forgets removed ones', async () => {
    expect(await savedBoards()).toEqual({ saved: new Set(), total: 1 });
    await fetchLoader('fixture/30/BTN/AsJh4d/flop.bin.gz'); // training keeps files, but one is not a whole board
    expect((await savedBoards()).saved.size).toBe(0);
    const progress: number[] = [];
    await saveBoards(100, (n) => progress.push(n), signal());
    expect(progress).toEqual([1]);
    expect(await savedBoards()).toEqual({ saved: new Set([BOARD]), total: 1 });
    await removeSavedBoards();
    expect((await savedBoards()).saved.size).toBe(0);
  });

  it('opens saved boards without a connection', async () => {
    await saveBoards(1, () => undefined, signal());
    online = false;
    expect((await fetchLoader('fixture/30/BTN/AsJh4d/x-7d.bin.gz'))!.byteLength).toBeGreaterThan(1000);
    await expect(fetchLoader('fixture/30/BTN/KsQh4d/flop.bin.gz')).rejects.toThrow();
  });

  it('removes files of an older data set', async () => {
    const old = cacheName('2026-01-01');
    await (await storage.open(old)).put('/solver/2026-01-01/30/BTN/AsJh4d/flop.bin.gz', new Response('old'));
    await storage.open('app-files');
    await savedBoards();
    expect(await storage.keys()).not.toContain(old);
    expect(await storage.keys()).toContain('app-files');
  });

  it('says so when the device has no space left', async () => {
    storage.full = true;
    await expect(saveBoards(1, () => undefined, signal())).rejects.toThrow('no space');
    expect((await fetchLoader('fixture/30/BTN/AsJh4d/flop.bin.gz'))!.byteLength).toBeGreaterThan(1000); // training still works
  });

  it('stops when asked to', async () => {
    const stop = new AbortController();
    stop.abort();
    await saveBoards(1, () => expect.unreachable(), stop.signal);
    expect((await savedBoards()).saved.size).toBe(0);
  });

  it('keeps training to the saved boards only while there is no connection', async () => {
    await saveBoards(1, () => undefined, signal());
    const boards = offlineBoards();
    expect(await boards(false)).toBeNull();
    expect(await boards(true)).toEqual(new Set([BOARD])); // a download failed
    expect(await boards(false)).toEqual(new Set([BOARD])); // and it isn't tried again for each spot
    const other = offlineBoards();
    online = false;
    expect(await other(false)).toEqual(new Set([BOARD]));
    online = true;
    expect(await other(false)).toBeNull();
  });

  it('saves a varied set first, shared between the openers', () => {
    const flops = { AsJh4d: ['7d'], AsKh4d: ['7d'], AsAh4d: ['7d'], '7s7h7d': ['2s'], Ks8s3s: ['2h'] };
    const order = savingOrder({ version: 1, dataVersion: 'x', depth: 30, flops: { BTN: flops, UTG: flops } } as SolverIndex);
    expect(order.length).toBe(10);
    for (let i = 0; i < 10; i += 2) expect(new Set([order[i].opener, order[i + 1].opener])).toEqual(new Set(['BTN', 'UTG']));
    // Two ace-high dry flops: the second of them comes last.
    expect(order.slice(8).every((b) => ['AsJh4d', 'AsKh4d'].includes(b.flop))).toBe(true);
  });
});
