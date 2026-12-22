/// <reference lib="webworker" />
import { fetchLoader } from '../data/solver-loader';
import { answers } from './answers';
import type { StrategyRequest, StrategyResponse } from './client';
import { setSolverLoader } from './solver/store';

/** Answers postflop spots off the main thread. */
const scope = self as unknown as DedicatedWorkerGlobalScope;

setSolverLoader(fetchLoader);

scope.onmessage = async ({ data: { id, fn, input } }: MessageEvent<StrategyRequest>) => {
  let response: StrategyResponse;
  try {
    // The client's types already pair each request with its input.
    response = { id, ok: true, result: await answers[fn](input as never) };
  } catch (err) {
    const { name, message } = err instanceof Error ? err : new Error(String(err));
    response = { id, ok: false, name, message };
  }
  scope.postMessage(response);
};
