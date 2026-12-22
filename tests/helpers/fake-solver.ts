import { allCanonicalFlops, BOARD_TYPE_IDS } from '../../src/core/board';
import { cardToString } from '../../src/core/cards';
import { classifyHand } from '../../src/core/handclass';
import { COMBO_CARDS, NUM_COMBOS } from '../../src/core/hands';
import { removeDead } from '../../src/core/range';
import { bbCallingRange, openingRange, type RfiSeat } from '../../src/core/rangedata';
import { hashString } from '../../src/core/rng';
import { defenderActs } from '../../src/spots/concepts';
import { makeDeck, type SolvedDeck } from '../../src/spots/solved';
import { legalActions } from '../../src/strategy/actions';
import { configFor, srpPreflopHistory } from '../../src/strategy/game';
import { finalizeActions, solverConfidence } from '../../src/strategy/grade';
import type { NodeContext, NodeContextFn, NodeContextRequest } from '../../src/strategy/node-context';
import { preflopStrategy } from '../../src/strategy/preflop';
import type { ActionId, HandGroup, Seat, Spot, StrategyResult } from '../../src/strategy/types';

/*
 * A stand-in for the solver data, for tests of dealing and of the session flow: preflop ranges are
 * carried on unchanged, the whole range takes every action equally often, and a hash of the spot
 * decides which action is best. None of it is strategy advice.
 */

export type RangeFreqs = (req: NodeContextRequest, legal: ActionId[]) => Record<ActionId, number>;

export function fakeNodeContext(freqs?: RangeFreqs): NodeContextFn {
  return async (req): Promise<NodeContext> => {
    const opener = req.opener as RfiSeat;
    const heroSeat: Seat = defenderActs(req.node) ? 'BB' : req.opener;
    const raiser = removeDead(openingRange(opener), req.board);
    const bb = removeDead(bbCallingRange(opener), req.board);
    const [heroRange, villainRange] = heroSeat === 'BB' ? [bb, raiser] : [raiser, bb];
    const spot: Spot = {
      id: '',
      node: req.node,
      depth: req.depth,
      opener: req.opener,
      defender: 'BB',
      hero: heroSeat,
      heroCards: [0, 1],
      board: req.board,
      history: [...srpPreflopHistory(configFor(req.depth), req.opener), ...req.postflopHistory],
      pot: 0,
      stacks: {},
      toCall: 0,
    };
    const legal = legalActions(spot).map((l) => l.id);
    const heroGroups = Array.from({ length: NUM_COMBOS }, (_, ci): HandGroup | '' => (heroRange[ci] > 0 ? classifyHand(COMBO_CARDS[ci], req.board).defaultGroup : ''));
    return { heroSeat, heroRange, villainRange, heroGroups, heroActionFreqs: freqs ? freqs(req, legal) : Object.fromEntries(legal.map((id) => [id, 1 / legal.length])) };
  };
}

/** An answer with the given EVs (options that are left out lose), always playing the best option. */
export function answerWith(spot: Spot, evs: Record<ActionId, number>, source: StrategyResult['source'] = 'solver'): StrategyResult {
  const { actions, bestId } = finalizeActions(legalActions(spot).map((l) => ({ id: l.id, action: l.action, label: l.label, ev: evs[l.id] ?? -1, freq: 0 })));
  actions[0].freq = 1;
  return { spotId: spot.id, node: spot.node, actions, bestId, confidence: 'clear', facts: {}, source, contentVersion: 'test' };
}

/** An answer for any postflop spot, in the shape of a solver answer. */
export function fakeAnswer(spot: Spot, salt = ''): StrategyResult {
  const number = (key: string): number => (hashString(`${salt}|${spot.id}|${key}`) % 1000) / 1000;
  const evs = legalActions(spot).map((l) => ({ id: l.id, action: l.action, label: l.label, ev: l.id === 'fold' ? 0 : 3 * number(l.id) - 1, freq: 0 }));
  const { actions, bestId } = finalizeActions(evs);
  // Half of the spots are clear, the others mix in the second option.
  const second = number('mix') < 0.5 ? 0 : 0.3;
  actions[0].freq = 1 - second;
  actions[1].freq = second;
  const hand = classifyHand(spot.heroCards, spot.board);
  return {
    spotId: spot.id,
    node: spot.node,
    actions,
    bestId,
    confidence: solverConfidence(actions, bestId),
    facts: {
      heroEquity: 0.5,
      rangeEquity: { hero: 0.55, villain: 0.45 },
      nutShare: { hero: 0.1, villain: 0.05 },
      heroHandGroup: hand.defaultGroup,
      heroHandClass: hand.label,
      coach: { villainRange: [], beatNow: 0.5, actions: {} },
    },
    source: 'solver',
    contentVersion: 'test',
  };
}

export const fakeStrategy = async (spot: Spot): Promise<StrategyResult> => (spot.board.length ? fakeAnswer(spot) : preflopStrategy(spot));

const RANKS = '23456789TJQKA';
const DECK_CARDS = [...RANKS].flatMap((r) => [...'cdhs'].map((s) => r + s));

/** Two flops of every board type, each with every turn card. */
export const FAKE_DECK: SolvedDeck = makeDeck(
  Object.fromEntries(
    BOARD_TYPE_IDS.flatMap((type) => allCanonicalFlops().filter((f) => f.type === type).slice(0, 2)).map((f) => {
      const flop = f.cards.map(cardToString);
      return [flop.join(''), DECK_CARDS.filter((c) => !flop.includes(c))];
    }),
  ),
);

/** The parts of the session's dependencies that come from the solver data. */
export const fakeSolver = () => ({
  getStrategy: fakeStrategy,
  actions: fakeStrategy,
  nodeContext: fakeNodeContext(),
  deck: async (): Promise<SolvedDeck | null> => FAKE_DECK,
});
