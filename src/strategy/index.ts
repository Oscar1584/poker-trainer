import type { Spot, StrategyResult } from './types';

/**
 * The single entry point for answers. Preflop answers come from the range charts, postflop answers
 * from the model, which runs in the strategy worker (src/strategy/client.ts). A future solver
 * adapter can replace either behind this function.
 */
export async function getStrategy(spot: Spot): Promise<StrategyResult> {
  if (spot.node === 'pf_rfi' || spot.node === 'pf_bb_vs_open') {
    const { preflopStrategy } = await import('./preflop');
    return preflopStrategy(spot);
  }
  const { postflopStrategy } = await import('./client');
  return postflopStrategy(spot);
}
