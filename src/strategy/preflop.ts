import type { Spot, StrategyResult } from './types';

export function preflopStrategy(spot: Spot): StrategyResult {
  throw new Error(`Preflop strategy not built yet (${spot.node})`);
}
