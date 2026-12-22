import type { Spot, StrategyResult } from './types';

/**
 * The single entry point for answers: the range charts preflop, the solver on the flop and turn.
 * Rejects with UnsolvedSpotError or SolverUnavailableError (errors.ts) when there is no answer.
 */
export async function getStrategy(spot: Spot): Promise<StrategyResult> {
  if (spot.board.length === 0) return (await import('./preflop')).preflopStrategy(spot);
  return (await import('./client')).postflopStrategy(spot);
}
