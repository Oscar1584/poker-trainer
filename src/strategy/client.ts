import type { NodeContext, NodeContextRequest } from './postflop/context';
import type { ActionEval, ActionId, Spot, StrategyResult } from './types';

/** The acting player's options at a spot without facts or explanations (see postflopActions). */
export interface SpotActions {
  actions: ActionEval[];
  bestId: ActionId;
}

/** Messages between the strategy client and its worker (postflop model). */
export type StrategyRequest =
  | { id: number; fn: 'strategy'; spot: Spot }
  | { id: number; fn: 'actions'; spot: Spot }
  | { id: number; fn: 'nodeContext'; req: NodeContextRequest };

export type StrategyResponse =
  | { id: number; ok: true; result: StrategyResult | NodeContext | SpotActions }
  | { id: number; ok: false; error: string };

/**
 * Promise-based access to the postflop model. In the browser it runs in one shared module worker
 * (which keeps the solved boards cached); where Worker does not exist (Node, tests) the model is
 * loaded and run in-process. The model is imported lazily either way, so it stays out of the
 * main bundle and never runs on the main thread in the app.
 */

type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;
type Pending = { resolve: (v: StrategyResult | NodeContext | SpotActions) => void; reject: (e: Error) => void };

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
    w.onmessage = (e: MessageEvent<StrategyResponse>) => {
      const res = e.data;
      const p = pending.get(res.id);
      if (!p) return;
      pending.delete(res.id);
      if (res.ok) p.resolve(res.result);
      else p.reject(new Error(res.error));
    };
    w.onerror = (e) => {
      failAll(new Error(e.message || 'Strategy worker failed'));
      w.terminate();
      worker = null;
    };
    worker = w;
  }
  return worker;
}

function call(req: DistributiveOmit<StrategyRequest, 'id'>): Promise<StrategyResult | NodeContext | SpotActions> {
  const w = getWorker()!;
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    try {
      w.postMessage({ ...req, id });
    } catch (error) {
      pending.delete(id);
      reject(error);
    }
  });
}

/**
 * Postflop answer for a flop or turn spot (model v1), from the acting player's point of view: the
 * spot's hero can be either player, at any modelled node (also the untrained follow-ups such as the
 * BB facing an all-in over its check-raise). result.actions[].freq is the model's frequency for
 * the hero's exact combo.
 */
export async function postflopStrategy(spot: Spot): Promise<StrategyResult> {
  if (!getWorker()) return (await import('./postflop/router')).strategyAny(spot);
  return (await call({ fn: 'strategy', spot })) as StrategyResult;
}

/**
 * Only the acting player's options for a spot (EVs and EV-derived frequencies for its exact combo,
 * best first): the same numbers as postflopStrategy(spot).actions, without facts, reasons or range
 * grids. Cheaper; meant for sampling the villain's action in a full hand.
 */
export async function postflopActions(spot: Spot): Promise<SpotActions> {
  if (!getWorker()) return (await import('./postflop/router')).actionsAny(spot);
  return (await call({ fn: 'actions', spot })) as SpotActions;
}

/** Ranges and frequencies reaching a postflop node (for the spot generator). */
export async function nodeContext(req: NodeContextRequest): Promise<NodeContext> {
  if (!getWorker()) return (await import('./postflop/router')).nodeContextAny(req);
  return (await call({ fn: 'nodeContext', req })) as NodeContext;
}

/** Starts the worker early (it loads the model code and tables on start), so the first spot is quicker. */
export function warmStrategyWorker(): void {
  getWorker();
}

/** Stop the worker (it restarts on the next call, with an empty cache). */
export function terminateStrategyWorker(): void {
  failAll(new Error('Strategy worker terminated'));
  worker?.terminate();
  worker = null;
}
