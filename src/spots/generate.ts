import { type BoardTypeId, randomFlop } from '../core/board';
import type { Card } from '../core/cards';
import { CLASS_COMBOS, COMBO_CARDS, classComboCount } from '../core/hands';
import type { RfiSeat } from '../core/rangedata';
import { type Rng, pickWeighted } from '../core/rng';
import { legalActions } from '../strategy/actions';
import { configFor, replay, round2, SEAT_ORDER, spotId, srpPreflopHistory, villainOf } from '../strategy/game';
import type { NodeContext, PostflopModelApi } from '../strategy/postflop/context';
import { preflopInstructiveWeight } from '../strategy/preflop';
import type { ActionId, HandGroup, HistoryItem, NodeId, Seat, Spot, Street } from '../strategy/types';
import {
  type ConceptFilter,
  type PreflopGroup,
  type TurnConceptTag,
  defenderActs,
  handsInPreflopGroup,
  parseConceptKey,
  turnConceptTag,
} from './concepts';
import { curriculum } from './curriculum';
import { type SolvedDeck, solvedDeck } from './solved';

/*
 * Seeded spot generation. Same concept + same RNG state = same spot.
 * - Preflop: a hand from the concept's group, weighted towards instructive hands (near the chart
 *   edge or mixed); trivial hands (AA, 72o) still come up, rarely.
 * - Postflop: a flop of the concept's board type; the line to the node uses sizes the raiser
 *   actually uses on that flop (from the model's aggregate frequencies); the hero combo comes from
 *   the target hand group, weighted by its weight in the hero's range at the node.
 * Every amount in the history comes from legalActions() of the intermediate spot, so history,
 * chip accounting and the UI agree by construction.
 */

export interface GeneratedSpot {
  spot: Spot;
  conceptKey: string;
  /** Postflop: the hand group the hero combo was drawn from. */
  handGroup?: HandGroup;
  boardType?: string;
  turnTag?: TurnConceptTag;
  /** Preflop hand class or postflop combo string, for logs. */
  hand?: string;
}

export interface GenerateOptions {
  /** Concept to deal. Without one, a concept is drawn uniformly from the (filtered) curriculum. */
  concept?: string;
  filters?: ConceptFilter;
  rng: Rng;
  /** Needed for postflop concepts. */
  model?: PostflopModelApi;
  depth?: number;
  /** Spot ids to avoid (fresh variants). */
  avoidIds?: ReadonlySet<string>;
}

/** Boards tried before giving up on a concept (each new board is a model solve). */
const MAX_BOARD_TRIES = 10;

/** Fills id, pot, stacks and toCall from config + history. */
export function finishSpot(base: Omit<Spot, 'id' | 'pot' | 'stacks' | 'toCall'>): Spot {
  const cfg = configFor(base.depth);
  const st = replay(cfg, base.history);
  const villain = villainOf(base);
  const street = streetOfBoard(base.board);
  const sameStreet = st.street === street;
  const heroIn = sameStreet ? (st.streetBets[base.hero] ?? 0) : 0;
  const villainIn = sameStreet ? (st.streetBets[villain] ?? 0) : 0;
  // Preflop the hero may face only the blind (RFI): use the highest bet on the street.
  const facing = street === 'preflop' ? Math.max(st.lastAggressorTo, villainIn) : villainIn;
  const toCall = round2(Math.max(0, facing - heroIn));
  const withoutId: Omit<Spot, 'id'> = {
    ...base,
    pot: st.pot,
    stacks: { [base.opener]: st.stacks[base.opener], [base.defender]: st.stacks[base.defender] },
    toCall,
  };
  return { ...withoutId, id: spotId(withoutId) };
}

export function streetOfBoard(board: readonly Card[]): Street {
  return board.length === 0 ? 'preflop' : board.length === 3 ? 'flop' : board.length === 4 ? 'turn' : 'river';
}

// ---------------------------------------------------------------------------------------------
// Preflop

/** Preflop history up to the hero's decision. */
export function preflopHistory(node: NodeId, opener: Seat, depth = 30): HistoryItem[] {
  const cfg = configFor(depth);
  if (node === 'pf_rfi') {
    const h: HistoryItem[] = [];
    for (const s of SEAT_ORDER) {
      if (s === opener) break;
      h.push({ street: 'preflop', seat: s, action: { kind: 'fold' } });
    }
    return h;
  }
  return srpPreflopHistory(cfg, opener, 'none');
}

/** A preflop spot for given hero cards. `opener` is the hero for pf_rfi and the raiser for pf_bb_vs_open. */
export function buildPreflopSpot(node: 'pf_rfi' | 'pf_bb_vs_open', opener: Seat, heroCards: [Card, Card], depth = 30): Spot {
  return finishSpot({
    node,
    depth,
    opener,
    defender: 'BB',
    hero: node === 'pf_rfi' ? opener : 'BB',
    heroCards,
    board: [],
    history: preflopHistory(node, opener, depth),
  });
}

/** Instructive weight per hand class of a preflop group (combos x instructiveness). */
export function preflopHandWeights(node: 'pf_rfi' | 'pf_bb_vs_open', opener: Seat, group: PreflopGroup): { hands: readonly string[]; weights: number[] } {
  const hands = handsInPreflopGroup(group);
  const weights = hands.map((h) => classComboCount(h) * preflopInstructiveWeight(node, opener as RfiSeat, h));
  return { hands, weights };
}

export function generatePreflopSpot(conceptKey: string, rng: Rng, depth = 30, avoidIds?: ReadonlySet<string>): GeneratedSpot {
  const p = parseConceptKey(conceptKey);
  if (p.module !== 'preflop') throw new Error(`Not a preflop concept: ${conceptKey}`);
  const node = p.node as 'pf_rfi' | 'pf_bb_vs_open';
  const { hands, weights } = preflopHandWeights(node, p.opener, p.group as PreflopGroup);
  if (!hands.length || !weights.some(w => w > 0)) throw new Error('No playable hands for ' + conceptKey);
  let last: GeneratedSpot | null = null;
  for (let tries = 0; tries < 8; tries++) {
    const hand = hands[pickWeighted(rng, weights)];
    const combos = CLASS_COMBOS.get(hand)!;
    const [a, b] = COMBO_CARDS[combos[Math.floor(rng() * combos.length)]];
    const spot = buildPreflopSpot(node, p.opener, [a, b], depth);
    last = { spot, conceptKey, hand };
    if (!avoidIds?.has(spot.id)) return last;
  }
  return last!;
}

// ---------------------------------------------------------------------------------------------
// Postflop

interface Line {
  board: Card[];
  history: HistoryItem[];
}

/** An intermediate spot (only what legalActions needs). */
function probeSpot(depth: number, node: NodeId, opener: Seat, hero: Seat, board: Card[], history: HistoryItem[]): Spot {
  return { id: '', node, depth, opener, defender: 'BB', hero, heroCards: [0, 1], board, history, pot: 0, stacks: {}, toCall: 0 };
}

/** Picks one of the legal actions of an intermediate node, weighted by the model's aggregate frequencies. */
function pickAction(
  spot: Spot,
  freqs: Record<ActionId, number>,
  allowed: (id: ActionId) => boolean,
  rng: Rng,
): HistoryItem | null {
  const legal = legalActions(spot).filter((l) => allowed(l.id));
  if (!legal.length) return null;
  const w = legal.map((l) => Math.max(0, freqs[l.id] ?? 0));
  const i = pickWeighted(rng, w);
  if (i < 0) return null; // the model never takes this action here: the caller deals another board
  return { street: streetOfBoard(spot.board), seat: spot.hero, action: legal[i].action };
}

const isBet = (id: ActionId) => id.startsWith('bet:') || id === 'allin';
const isRaise = (id: ActionId) => id.startsWith('raise:') || id === 'allin';

async function ctxFor(model: PostflopModelApi, depth: number, opener: Seat, board: Card[], node: NodeId, postflopHistory: HistoryItem[]): Promise<NodeContext> {
  return model.nodeContext({ depth, opener, board, node, postflopHistory });
}

/**
 * Builds the postflop line leading to `node` on `flop` (and `turn` for turn nodes). Returns null if
 * the line can't be reached (the model never takes a required action).
 */
async function buildLine(
  model: PostflopModelApi,
  depth: number,
  opener: Seat,
  node: NodeId,
  flop: Card[],
  turn: Card | null,
  rng: Rng,
): Promise<Line | null> {
  const cfg = configFor(depth);
  const pre = srpPreflopHistory(cfg, opener);
  const post: HistoryItem[] = [];
  const bbCheck = (street: Street): HistoryItem => ({ street, seat: 'BB', action: { kind: 'check' } });
  const ipCheck = (street: Street): HistoryItem => ({ street, seat: opener, action: { kind: 'check' } });
  const call = (street: Street, seat: Seat): HistoryItem => ({ street, seat, action: { kind: 'call' } });
  const all = () => [...pre, ...post];

  /** Raiser's flop c-bet drawn from flop_cbet aggregates. */
  const drawCbet = async (weightByRaise: boolean): Promise<boolean> => {
    const ctx = await ctxFor(model, depth, opener, flop, 'flop_cbet', post);
    const spot = probeSpot(depth, 'flop_cbet', opener, opener, flop, all());
    let freqs = ctx.heroActionFreqs;
    if (weightByRaise) {
      // Weight each size by how often the BB check-raises it.
      const legal = legalActions(spot).filter((l) => isBet(l.id));
      freqs = {};
      for (const l of legal) {
        const f = ctx.heroActionFreqs[l.id] ?? 0;
        if (f <= 0) continue;
        const after = [...post, { street: 'flop' as Street, seat: opener, action: l.action }];
        const c2 = await ctxFor(model, depth, opener, flop, 'flop_bb_vs_cbet', after);
        const raise = Object.entries(c2.heroActionFreqs).reduce((a, [id, x]) => a + (isRaise(id) ? x : 0), 0);
        freqs[l.id] = f * raise;
      }
    }
    const item = pickAction(spot, freqs, isBet, rng);
    if (!item) return false;
    post.push(item);
    return true;
  };

  if (node === 'flop_cbet') {
    post.push(bbCheck('flop'));
    return { board: flop, history: all() };
  }
  if (node === 'flop_bb_vs_cbet') {
    post.push(bbCheck('flop'));
    if (!(await drawCbet(false))) return null;
    return { board: flop, history: all() };
  }
  if (node === 'flop_ip_vs_xr') {
    post.push(bbCheck('flop'));
    if (!(await drawCbet(true))) return null;
    const ctx = await ctxFor(model, depth, opener, flop, 'flop_bb_vs_cbet', post);
    const item = pickAction(probeSpot(depth, 'flop_bb_vs_cbet', opener, 'BB', flop, all()), ctx.heroActionFreqs, isRaise, rng);
    if (!item) return null;
    post.push(item);
    return { board: flop, history: all() };
  }
  // Turn nodes
  if (turn === null) return null;
  const board = [...flop, turn];
  if (node === 'turn_barrel' || node === 'turn_bb_vs_barrel') {
    post.push(bbCheck('flop'));
    if (!(await drawCbet(false))) return null;
    post.push(call('flop', 'BB'));
    post.push(bbCheck('turn'));
    if (node === 'turn_barrel') return { board, history: all() };
    const ctx = await ctxFor(model, depth, opener, board, 'turn_barrel', post);
    const item = pickAction(probeSpot(depth, 'turn_barrel', opener, opener, board, all()), ctx.heroActionFreqs, isBet, rng);
    if (!item) return null;
    post.push(item);
    return { board, history: all() };
  }
  post.push(bbCheck('flop'), ipCheck('flop'));
  if (node === 'turn_bb_probe') return { board, history: all() };
  if (node === 'turn_delay') {
    post.push(bbCheck('turn'));
    return { board, history: all() };
  }
  if (node === 'turn_ip_vs_probe') {
    const ctx = await ctxFor(model, depth, opener, board, 'turn_bb_probe', post);
    const item = pickAction(probeSpot(depth, 'turn_bb_probe', opener, 'BB', board, all()), ctx.heroActionFreqs, isBet, rng);
    if (!item) return null;
    post.push(item);
    return { board, history: all() };
  }
  return null;
}

/**
 * A solved flop (of `type` when given) and, for a turn concept, one of its stored turn cards with
 * the wanted tag (re-drawing flops that have none). Null when nothing fits.
 */
function dealSolved(deck: SolvedDeck, type: BoardTypeId | undefined, tag: TurnConceptTag | undefined, rng: Rng): { flop: Card[]; turn: Card | null } | null {
  for (let redraw = 0; redraw < 50; redraw++) {
    const flop = deck.randomFlop(rng, type);
    if (!flop) return null;
    if (!tag) return { flop, turn: null };
    const opts = deck.turnOptions(flop).filter((c) => turnConceptTag(flop, c) === tag);
    if (opts.length) return { flop, turn: opts[Math.floor(rng() * opts.length)] };
  }
  return null;
}

/** A turn card with the wanted concept tag, or null if none is left. */
function pickTurn(flop: Card[], tag: TurnConceptTag, rng: Rng): Card | null {
  const options: Card[] = [];
  for (let c = 0; c < 52; c++) if (!flop.includes(c) && turnConceptTag(flop, c) === tag) options.push(c);
  return options.length ? options[Math.floor(rng() * options.length)] : null;
}

export async function generatePostflopSpot(
  conceptKey: string,
  rng: Rng,
  model: PostflopModelApi,
  depth = 30,
  avoidIds?: ReadonlySet<string>,
): Promise<GeneratedSpot> {
  const p = parseConceptKey(conceptKey);
  if (p.module === 'preflop') throw new Error(`Not a postflop concept: ${conceptKey}`);
  const group = p.group as HandGroup;
  // With solver data installed, deal only solved flops and turn cards (the model covers the rest
  // only when a board type has no solved flop yet).
  const deck = await solvedDeck(depth, p.opener);
  let useDeck = deck && (p.module !== 'flop' || deck.types.has(p.boardType as BoardTypeId)) ? deck : null;
  for (let tries = 0; tries < MAX_BOARD_TRIES; tries++) {
    let flop: Card[] = [];
    let turn: Card | null = null;
    const solved = useDeck ? dealSolved(useDeck, p.module === 'flop' ? (p.boardType as BoardTypeId) : undefined, p.turnTag, rng) : null;
    if (useDeck && !solved && p.module === 'turn') useDeck = null; // no stored turn of this kind yet: use the model
    if (solved) ({ flop, turn } = solved);
    else if (useDeck) continue;
    else if (p.module === 'flop') flop = randomFlop(rng, p.boardType as BoardTypeId);
    else {
      // Re-draw flops that can't take a turn of this tag (e.g. a two-tone flop for "flush draw
      // appears"): that costs no solve, so it doesn't use up a board try.
      flop = randomFlop(rng);
      turn = pickTurn(flop, p.turnTag!, rng);
      for (let redraw = 0; turn === null && redraw < 50; redraw++) {
        flop = randomFlop(rng);
        turn = pickTurn(flop, p.turnTag!, rng);
      }
      if (turn === null) continue;
    }
    const line = await buildLine(model, depth, p.opener, p.node, flop, turn, rng);
    if (!line) continue;
    const postflopHistory = line.history.filter((h) => h.street !== 'preflop');
    const ctx = await ctxFor(model, depth, p.opener, line.board, p.node, postflopHistory);
    const dead = new Set(line.board);
    const cand: number[] = [];
    const w: number[] = [];
    for (let ci = 0; ci < 1326; ci++) {
      if (ctx.heroGroups[ci] !== group || !(ctx.heroRange[ci] > 0)) continue;
      const [a, b] = COMBO_CARDS[ci];
      if (dead.has(a) || dead.has(b)) continue;
      cand.push(ci);
      w.push(ctx.heroRange[ci]);
    }
    if (!cand.length) continue; // no hand of this group here: deal another board
    const ci = cand[pickWeighted(rng, w)];
    const [a, b] = COMBO_CARDS[ci];
    const hero: Seat = defenderActs(p.node) ? p.defender : p.opener;
    const spot = finishSpot({
      node: p.node,
      depth,
      opener: p.opener,
      defender: p.defender,
      hero,
      heroCards: [a, b],
      board: line.board,
      history: line.history,
    });
    if (avoidIds?.has(spot.id)) continue;
    return { spot, conceptKey, handGroup: group, boardType: p.boardType, turnTag: p.turnTag };
  }
  throw new Error(`Could not deal a spot for ${conceptKey}`);
}

/** Deals a spot for a concept (or for a random concept of the filtered curriculum). */
export async function generateSpot(opts: GenerateOptions): Promise<GeneratedSpot> {
  const depth = opts.depth ?? 30;
  let concept = opts.concept;
  if (!concept) {
    const list = curriculum(opts.filters);
    if (!list.length) throw new Error('No concept matches the filters');
    concept = list[Math.floor(opts.rng() * list.length)];
  }
  const p = parseConceptKey(concept);
  if (p.module === 'preflop') return generatePreflopSpot(concept, opts.rng, depth, opts.avoidIds);
  if (!opts.model) throw new Error(`A postflop model is needed for ${concept}`);
  return generatePostflopSpot(concept, opts.rng, opts.model, depth, opts.avoidIds);
}

/** Same concept, different cards. */
export function freshVariant(prev: GeneratedSpot, rng: Rng, model?: PostflopModelApi): Promise<GeneratedSpot> {
  return generateSpot({ concept: prev.conceptKey, rng, model, depth: prev.spot.depth, avoidIds: new Set([prev.spot.id]) });
}

/** The exact same spot again (used after a mistake). */
export const exactRepeat = (prev: GeneratedSpot): GeneratedSpot => prev;
