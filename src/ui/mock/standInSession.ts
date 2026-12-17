/**
 * Demo full-hand session (dev builds only, with "mock" in the page query): the real session engine
 * dealing whole hands, with preflop answers from the charts and every postflop answer from the
 * stand-in model (src/spots/fakeModel.ts), whose numbers are made up. Nothing is written to the
 * event log. Used to work on the full-hand screens before the turn model ships.
 */
import { createSession } from '../../session/controller';
import type { SessionController, SessionOptions } from '../../session/types';
import { createFakePostflopModel, fakeStrategyFor } from '../../spots/fakeModel';
import { preflopStrategy } from '../../strategy/preflop';
import type { PokerEvent } from '../../data/events';
import type { Spot, StrategyResult } from '../../strategy/types';

export function createStandInHandSession(options: SessionOptions, seed: number): SessionController {
  const events: PokerEvent[] = [];
  const answer = async (spot: Spot): Promise<StrategyResult> => (spot.board.length === 0 ? preflopStrategy(spot) : fakeStrategyFor(spot));
  return createSession(
    { ...options, modules: ['hand'] },
    {
      getStrategy: answer,
      untrainedStrategy: async (spot) => fakeStrategyFor(spot, 'untrained'),
      model: createFakePostflopModel(),
      db: { append: async (e) => void events.push(e), all: async () => [...events] },
      now: Date.now,
      seed,
      device: 'demo',
      modelStreets: ['preflop', 'flop', 'turn'],
    },
  );
}
