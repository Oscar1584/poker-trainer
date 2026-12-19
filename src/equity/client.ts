import type { Card } from '../core/cards';
import type { Range } from '../core/range';
import type { EquityRequest, EquityResponse } from './protocol';
import type { HandEquity, RangeEquity } from './sweep';

/**
 * Promise-based access to the equity sweep. In the browser the work runs in one shared module
 * worker; where Worker does not exist (Node, tests) the sweep is loaded and run in-process.
 * The sweep is imported lazily either way, so it stays out of the main bundle.
 */

type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;
type Pending = { resolve: (v: RangeEquity | HandEquity) => void; reject: (e: Error) => void };

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, Pending>();

function failAll(err: Error): void {
  for (const p of pending.values()) p.reject(err);
  pending.clear();
}

function getWorker(): Worker | null {
  if (typeof Worker === 'undefined') return null;
  if (!worker) {
    const w = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (e: MessageEvent<EquityResponse>) => {
      const res = e.data;
      const p = pending.get(res.id);
      if (!p) return;
      pending.delete(res.id);
      if (res.ok) p.resolve(res.result);
      else p.reject(new Error(res.error));
    };
    w.onerror = (e) => {
      failAll(new Error(e.message || 'Equity worker failed'));
      w.terminate();
      worker = null;
    };
    worker = w;
  }
  return worker;
}

function call(req: DistributiveOmit<EquityRequest, 'id'>, transfer: Transferable[]): Promise<RangeEquity | HandEquity> {
  const w = getWorker()!;
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    try {
      w.postMessage({ ...req, id }, transfer);
    } catch (error) {
      pending.delete(id);
      reject(error);
    }
  });
}

/** Exact range-vs-range equity (see sweep.ts). The input ranges are copied, never transferred. */
export async function equityRangeVsRange(board: readonly Card[], hero: Range, villain: Range): Promise<RangeEquity> {
  if (!getWorker()) return (await import('./sweep')).equityRangeVsRange(board, hero, villain);
  const h = hero.slice();
  const v = villain.slice();
  return (await call({ fn: 'rangeVsRange', board: [...board], hero: h, villain: v }, [h.buffer, v.buffer])) as RangeEquity;
}

/** Exact equity of one holding against a range (see sweep.ts). */
export async function handVsRange(
  board: readonly Card[],
  heroCards: readonly [Card, Card],
  villain: Range,
): Promise<HandEquity> {
  if (!getWorker()) return (await import('./sweep')).handVsRange(board, heroCards, villain);
  const v = villain.slice();
  return (await call({ fn: 'handVsRange', board: [...board], heroCards: [heroCards[0], heroCards[1]], villain: v }, [
    v.buffer,
  ])) as HandEquity;
}

/** Stop the worker (it restarts on the next call). */
export function terminateEquityWorker(): void {
  failAll(new Error('Equity worker terminated'));
  worker?.terminate();
  worker = null;
}
