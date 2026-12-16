import type { Spot, StrategyResult } from './types';

/**
 * The single entry point for answers. Preflop answers come from the range charts, postflop answers
 * from the model. A future solver adapter can replace either behind this function.
 */
export async function getStrategy(spot: Spot): Promise<StrategyResult> {
  if (spot.node === 'pf_rfi' || spot.node === 'pf_bb_vs_open') {
    const { preflopStrategy } = await import('./preflop');
    return preflopStrategy(spot);
  }
  const { postflopStrategy } = await import('./postflop');
  return postflopStrategy(spot);
}
