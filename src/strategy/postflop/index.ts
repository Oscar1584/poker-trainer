import type { Spot, StrategyResult } from '../types';

export async function postflopStrategy(spot: Spot): Promise<StrategyResult> {
  throw new Error(`Postflop strategy not built yet (${spot.node})`);
}
