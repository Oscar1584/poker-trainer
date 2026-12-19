/// <reference lib="webworker" />
import { actionsAny, nodeContextAny, strategyAny } from './postflop/router';
import type { StrategyRequest, StrategyResponse } from './client';

import { fetchLoader } from '../data/solver-loader';
import { setSolverLoader } from './solver/store';

setSolverLoader(fetchLoader);

/** Strategy worker: answers spots off the main thread (solver data when solved, the model otherwise). */
const ctx = self as unknown as DedicatedWorkerGlobalScope;

ctx.onmessage = async (e: MessageEvent<StrategyRequest>) => {
  const req = e.data;
  let res: StrategyResponse;
  let transfer: Transferable[] = [];
  try {
    if (req.fn === 'strategy') {
      res = { id: req.id, ok: true, result: await strategyAny(req.spot) };
    } else if (req.fn === 'actions') {
      res = { id: req.id, ok: true, result: await actionsAny(req.spot) };
    } else {
      const result = await nodeContextAny(req.req);
      res = { id: req.id, ok: true, result };
      transfer = [result.heroRange.buffer, result.villainRange.buffer];
    }
  } catch (err) {
    res = { id: req.id, ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  ctx.postMessage(res, transfer);
};
