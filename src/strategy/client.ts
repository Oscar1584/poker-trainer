import { strategyError } from './errors';
import type { NodeContext, NodeContextRequest } from './node-context';
import type { Spot, SpotActions, StrategyResult } from './types';

/*
 * Postflop answers for the main thread. In the browser they come from one shared worker, which keeps
 * the opened solver files in memory. Where Worker does not exist (Node, tests) the same code runs
 * in-process.
 */

/** What the worker can do: request type -> answer type. */
interface Calls {
  strategy: [Spot, StrategyResult];
  actions: [Spot, SpotActions];
  nodeContext: [NodeContextRequest, NodeContext];
}
export type StrategyRequest = { [K in keyof Calls]: { id: number; fn: K; input: Calls[K][0] } }[keyof Calls];
export type StrategyResponse =
  | { id: number; ok: true; result: Calls[keyof Calls][1] }
  | { id: number; ok: false; name: string; message: string };

interface Pending {
  resolve(result: unknown): void;
  reject(error: unknown): void;
}

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, Pending>();

function getWorker(): Worker {
  if (worker) return worker;
  const w = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
  w.onmessage = ({ data }: MessageEvent<StrategyResponse>) => {
    const call = pending.get(data.id);
    pending.delete(data.id);
    if (data.ok) call?.resolve(data.result);
    else call?.reject(strategyError(data.name, data.message));
  };
  w.onerror = (e) => {
    const error = new Error(e.message || 'The strategy worker failed');
    for (const call of pending.values()) call.reject(error);
    pending.clear();
    w.terminate();
    worker = null;
  };
  worker = w;
  return w;
}

async function ask<K extends keyof Calls>(fn: K, input: Calls[K][0]): Promise<Calls[K][1]> {
  if (typeof Worker === 'undefined') return (await import('./answers')).answers[fn](input as never);
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve: resolve as Pending['resolve'], reject });
    try {
      getWorker().postMessage({ id, fn, input });
    } catch (error) {
      pending.delete(id);
      reject(error);
    }
  });
}

/** The full answer for a flop or turn spot, from the acting player's side. */
export const postflopStrategy = (spot: Spot): Promise<StrategyResult> => ask('strategy', spot);

/** Only the acting player's options, for playing a hand on: the same numbers, without facts or range grids. */
export const postflopActions = (spot: Spot): Promise<SpotActions> => ask('actions', spot);

/** Ranges and frequencies at a decision point (for the spot generator). */
export const nodeContext = (req: NodeContextRequest): Promise<NodeContext> => ask('nodeContext', req);

/** Starts the worker early, so the first spot is quicker. */
export function warmStrategyWorker(): void {
  if (typeof Worker !== 'undefined') getWorker();
}
