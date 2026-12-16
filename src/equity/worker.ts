/// <reference lib="webworker" />
import type { EquityRequest, EquityResponse } from './protocol';
import { equityRangeVsRange, handVsRange } from './sweep';

/** Equity worker: runs the exact sweep off the main thread. */
const ctx = self as unknown as DedicatedWorkerGlobalScope;

ctx.onmessage = (e: MessageEvent<EquityRequest>) => {
  const req = e.data;
  let res: EquityResponse;
  let transfer: Transferable[] = [];
  try {
    if (req.fn === 'rangeVsRange') {
      const result = equityRangeVsRange(req.board, req.hero, req.villain);
      res = { id: req.id, ok: true, result };
      transfer = [result.heroCombo.buffer, result.villainCombo.buffer];
    } else {
      res = { id: req.id, ok: true, result: handVsRange(req.board, req.heroCards, req.villain) };
    }
  } catch (err) {
    res = { id: req.id, ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  ctx.postMessage(res, transfer);
};
