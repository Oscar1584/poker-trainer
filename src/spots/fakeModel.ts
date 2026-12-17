import { classifyHand } from '../core/handclass';
import { COMBO_CARDS, NUM_COMBOS } from '../core/hands';
import { removeDead } from '../core/range';
import { bbCallingRange, openingRange, type RfiSeat } from '../core/rangedata';
import { hashString } from '../core/rng';
import { legalActions } from '../strategy/actions';
import { configFor, replay, spotId, srpPreflopHistory } from '../strategy/game';
import { confidenceFromGap, freqsFromEvs } from '../strategy/grade';
import type { NodeContext, NodeContextRequest, PostflopModelApi } from '../strategy/postflop/context';
import type { ActionId, HandGroup, Seat, Spot, StrategyResult } from '../strategy/types';
import { defenderActs } from './concepts';

/*
 * A simple stand-in for the postflop model: preflop ranges carried to the flop and turn unchanged,
 * hand groups from the hand classifier and every legal action equally often. It answers any flop or
 * turn node (the acting player is the BB at BB nodes, the raiser otherwise). It only exists so the
 * spot generator and the session flow can be exercised (tests, UI development) without the real
 * model; nothing it returns is strategy advice.
 */

export interface FakeModelOptions {
  /** Aggregate frequencies per node; default = every legal action equally often. */
  freqs?: (req: NodeContextRequest, legal: ActionId[]) => Record<ActionId, number>;
}

export function createFakePostflopModel(opts: FakeModelOptions = {}): PostflopModelApi & { calls: number } {
  const model = {
    calls: 0,
    async nodeContext(req: NodeContextRequest): Promise<NodeContext> {
      model.calls++;
      const opener = req.opener as RfiSeat;
      const heroSeat: Seat = defenderActs(req.node) ? 'BB' : req.opener;
      const raiser = removeDead(openingRange(opener), req.board);
      const bb = removeDead(bbCallingRange(opener), req.board);
      const heroRange = heroSeat === 'BB' ? bb : raiser;
      const villainRange = heroSeat === 'BB' ? raiser : bb;
      const probe: Spot = {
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
      const legal = legalActions(probe).map((l) => l.id);
      const heroActionFreqs = opts.freqs ? opts.freqs(req, legal) : Object.fromEntries(legal.map((id) => [id, 1 / legal.length]));
      const heroGroups: (HandGroup | '')[] = new Array(NUM_COMBOS).fill('');
      for (let ci = 0; ci < NUM_COMBOS; ci++) if (heroRange[ci] > 0) heroGroups[ci] = classifyHand(COMBO_CARDS[ci], req.board).defaultGroup;
      return { heroSeat, heroRange, villainRange, heroActionFreqs, heroGroups };
    },
  };
  return model;
}

/**
 * A stand-in strategy for postflop spots: EVs fall by a fixed step down the legal list. For tests of
 * the session flow only.
 */
export function fakePostflopStrategy(spot: Spot, step = 0.3): StrategyResult {
  const legal = legalActions(spot);
  const actions = legal.map((l, i) => ({ id: l.id, action: l.action, label: l.label, ev: Math.round((1 - i * step) * 1000) / 1000, freq: i === 0 ? 1 : 0 }));
  return {
    spotId: spot.id,
    node: spot.node,
    actions,
    bestId: actions[0].id,
    confidence: 'standard',
    facts: { rangeEquity: { hero: 0.55, villain: 0.45 }, nutShare: { hero: 0.1, villain: 0.05 }, heroHandGroup: 'medium', heroHandClass: 'top pair' },
    reasons: [],
    source: 'model-v1',
    contentVersion: 'test',
  };
}

/**
 * A stand-in strategy for any postflop spot, from either player's seat, including follow-up spots
 * that are not trained nodes. EVs are pseudo-random per spot and action (a hash of the spot id), so
 * different actions come out best in different spots; frequencies come from the EVs with the real
 * rule (freqsFromEvs). For tests and the demo session only.
 */
export function fakeStrategyFor(spot: Spot, salt = ''): StrategyResult {
  const legal = legalActions(spot);
  const id = spot.id || spotId(spot);
  const pot = spot.pot || replay(configFor(spot.depth), spot.history).pot;
  const evs = legal.map((l) => Math.round((((hashString(`${salt}|${id}|${l.id}`) % 2000) / 1000) * 1.5 - 1) * 1000) / 1000);
  const freqs = freqsFromEvs(evs, pot);
  const actions = legal
    .map((l, i) => ({ id: l.id, action: l.action, label: l.label, ev: evs[i], freq: Math.round(freqs[i] * 10000) / 10000 }))
    .sort((a, b) => b.ev - a.ev || a.id.localeCompare(b.id));
  return {
    spotId: id,
    node: spot.node,
    actions,
    bestId: actions[0].id,
    confidence: confidenceFromGap(actions, pot),
    facts: { rangeEquity: { hero: 0.5, villain: 0.5 }, nutShare: { hero: 0.1, villain: 0.1 }, heroHandGroup: 'medium', heroHandClass: 'stand-in hand' },
    reasons: [],
    source: 'model-v1',
    contentVersion: 'test',
  };
}
