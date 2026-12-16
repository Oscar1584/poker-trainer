/// <reference lib="webworker" />
import { nodeContextLocal, postflopStrategyLocal } from './postflop/engine';
import type { StrategyRequest, StrategyResponse } from './client';

/** Strategy worker: solves flops (cached per board) and answers spots off the main thread. */
const ctx = self as unknown as DedicatedWorkerGlobalScope;

ctx.onmessage = (e: MessageEvent<StrategyRequest>) => {
  const req = e.data;
  let res: StrategyResponse;
  let transfer: Transferable[] = [];
  try {
    if (req.fn === 'strategy') {
      res = { id: req.id, ok: true, result: postflopStrategyLocal(req.spot) };
    } else {
      const result = nodeContextLocal(req.req);
      res = { id: req.id, ok: true, result };
      transfer = [result.heroRange.buffer, result.villainRange.buffer];
    }
  } catch (err) {
    res = { id: req.id, ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  ctx.postMessage(res, transfer);
};
