import type { BoardTypeId } from '../core/board';
import type { Card } from '../core/cards';
import { CLASS_COMBOS, COMBO_CARDS, classComboCount, handClassOf } from '../core/hands';
import type { RfiSeat } from '../core/rangedata';
import { type Rng, pickWeighted } from '../core/rng';
import { legalActions } from '../strategy/actions';
import { configFor, replay, round2, SEAT_ORDER, spotId, srpPreflopHistory, streetOfBoard, villainOf } from '../strategy/game';
import { UnsolvedSpotError } from '../strategy/errors';
import type { NodeContext, NodeContextFn } from '../strategy/node-context';
import { preflopInstructiveWeight } from '../strategy/preflop';
import { canonicalPerms } from '../strategy/solver/suits';
import type { ActionId, HandGroup, HistoryItem, NodeId, Seat, Spot, Street } from '../strategy/types';
import {
  type PreflopGroup,
  type TurnConceptTag,
  defenderActs,
  handsInPreflopGroup,
  parseConceptKey,
  turnConceptTag,
} from './concepts';
import { type SolvedDeck, withoutLatest } from './solved';

/*
 * Seeded spot generation. Same concept + same RNG state = same spot.
 * - Preflop: a hand from the concept's group, weighted towards instructive hands (near the chart
 *   edge or mixed); trivial hands (AA, 72o) still come up, rarely.
 * - Postflop: a solved flop of the concept's board type; the line to the node uses sizes the raiser
 *   actually uses on that flop; the hero combo comes from the target hand group, weighted by how
 *   often the hero gets there with it.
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

/** Where postflop spots come from: the boards to deal and what the ranges do on them. */
export interface PostflopSource {
  deck(depth: number, opener: Seat): Promise<SolvedDeck | null>;
  nodeContext: NodeContextFn;
}

/** What to deal within a concept. */
export interface DealWishes {
  /** Flop types for turn concepts (a flop concept has its own). Default: any. */
  boardTypes?: readonly string[];
  /** Hands or flops to leave out while others are left, as `dealtId`s, latest last. */
  avoid?: readonly string[];
}

/** What makes a spot recognisable within its concept: the hand preflop, the flop (in any suits) after it. */
export const dealtId = ({ board, heroCards }: Pick<Spot, 'board' | 'heroCards'>): string =>
  board.length ? canonicalPerms(board.slice(0, 3)).canon : handClassOf(heroCards[0], heroCards[1]);

/** Boards tried before giving up on a concept. */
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
export function preflopHandWeights(node: 'pf_rfi' | 'pf_bb_vs_open', opener: Seat, group: PreflopGroup, avoid?: readonly string[]): { hands: readonly string[]; weights: number[] } {
  const hands = withoutLatest(handsInPreflopGroup(group), (h) => h, avoid);
  const weights = hands.map((h) => classComboCount(h) * preflopInstructiveWeight(node, opener as RfiSeat, h));
  return { hands, weights };
}

function generatePreflopSpot(conceptKey: string, rng: Rng, depth: number, { avoid }: DealWishes): GeneratedSpot {
  const p = parseConceptKey(conceptKey);
  if (p.module !== 'preflop') throw new Error(`Not a preflop concept: ${conceptKey}`);
  const node = p.node as 'pf_rfi' | 'pf_bb_vs_open';
  const { hands, weights } = preflopHandWeights(node, p.opener, p.group as PreflopGroup, avoid);
  if (!hands.length || !weights.some(w => w > 0)) throw new Error('No playable hands for ' + conceptKey);
  const hand = hands[pickWeighted(rng, weights)];
  const combos = CLASS_COMBOS.get(hand)!;
  const [a, b] = COMBO_CARDS[combos[Math.floor(rng() * combos.length)]];
  return { spot: buildPreflopSpot(node, p.opener, [a, b], depth), conceptKey, hand };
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

/** Picks one of the legal actions of an intermediate node, weighted by how often the range takes it. */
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
  if (i < 0) return null; // never taken here: the caller deals another board
  return { street: streetOfBoard(spot.board), seat: spot.hero, action: legal[i].action };
}

const isBet = (id: ActionId) => id.startsWith('bet:') || id === 'allin';
const isRaise = (id: ActionId) => id.startsWith('raise:') || id === 'allin';

/**
 * Builds the postflop line leading to `node` on `flop` (and `turn` for turn nodes). Returns null if
 * the line can't be reached (a required action is never taken).
 */
async function buildLine(nodeContext: NodeContextFn, depth: number, opener: Seat, node: NodeId, flop: Card[], turn: Card | null, rng: Rng): Promise<Line | null> {
  const ctxFor = (board: Card[], at: NodeId, postflopHistory: HistoryItem[]) => nodeContext({ depth, opener, board, node: at, postflopHistory });
  const cfg = configFor(depth);
  const pre = srpPreflopHistory(cfg, opener);
  const post: HistoryItem[] = [];
  const bbCheck = (street: Street): HistoryItem => ({ street, seat: 'BB', action: { kind: 'check' } });
  const ipCheck = (street: Street): HistoryItem => ({ street, seat: opener, action: { kind: 'check' } });
  const call = (street: Street, seat: Seat): HistoryItem => ({ street, seat, action: { kind: 'call' } });
  const all = () => [...pre, ...post];

  /** The raiser's flop c-bet, by how often each size is used. */
  const drawCbet = async (weightByRaise: boolean): Promise<boolean> => {
    const ctx = await ctxFor(flop, 'flop_cbet', post);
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
        const c2 = await ctxFor(flop, 'flop_bb_vs_cbet', after);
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
    const ctx = await ctxFor(flop, 'flop_bb_vs_cbet', post);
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
    const ctx = await ctxFor(board, 'turn_barrel', post);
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
    const ctx = await ctxFor(board, 'turn_bb_probe', post);
    const item = pickAction(probeSpot(depth, 'turn_bb_probe', opener, 'BB', board, all()), ctx.heroActionFreqs, isBet, rng);
    if (!item) return null;
    post.push(item);
    return { board, history: all() };
  }
  return null;
}

/** The boards a line can be dealt on. */
interface BoardWishes {
  boardTypes?: readonly BoardTypeId[];
  turnTag?: TurnConceptTag;
  avoid?: readonly string[];
}

/**
 * A flop and, for a turn concept, one of its stored turn cards with the
 * wanted tag (re-drawing flops that have none). Null when nothing fits.
 */
function dealBoard(deck: SolvedDeck, { boardTypes, turnTag: tag, avoid }: BoardWishes, rng: Rng): { flop: Card[]; turn: Card | null } | null {
  for (let redraw = 0; redraw < 50; redraw++) {
    const flop = deck.randomFlop(rng, { types: boardTypes, avoid });
    if (!flop) return null;
    if (!tag) return { flop, turn: null };
    const opts = deck.turnOptions(flop).filter((c) => turnConceptTag(flop, c) === tag);
    if (opts.length) return { flop, turn: opts[Math.floor(rng() * opts.length)] };
  }
  return null;
}

export interface DealtLine extends Line {
  /** The ranges at the decision. */
  ctx: NodeContext;
}

/**
 * A solved board for a node (of some board types, with a turn card of a tag) and the action leading
 * to it. Null when the line is never played on the board that was drawn, 'none' when no board fits.
 */
export async function dealLine(
  { node, opener, ...wishes }: { node: NodeId; opener: Seat } & BoardWishes,
  deck: SolvedDeck,
  nodeContext: NodeContextFn,
  rng: Rng,
  depth = 30,
): Promise<DealtLine | null | 'none'> {
  const dealt = dealBoard(deck, wishes, rng);
  if (!dealt) return 'none';
  const line = await buildLine(nodeContext, depth, opener, node, dealt.flop, dealt.turn, rng);
  if (!line) return null;
  const ctx = await nodeContext({ depth, opener, board: line.board, node, postflopHistory: line.history.filter((h) => h.street !== 'preflop') });
  return { ...line, ctx };
}

async function generatePostflopSpot(conceptKey: string, rng: Rng, { deck, nodeContext }: PostflopSource, depth: number, wishes: DealWishes): Promise<GeneratedSpot> {
  const p = parseConceptKey(conceptKey);
  const group = p.group as HandGroup;
  const boardTypes = (p.boardType ? [p.boardType] : wishes.boardTypes?.length ? wishes.boardTypes : undefined) as BoardTypeId[] | undefined;
  const boards = await deck(depth, p.opener);
  for (let tries = 0; boards && tries < MAX_BOARD_TRIES; tries++) {
    const line = await dealLine({ node: p.node, opener: p.opener, boardTypes, turnTag: p.turnTag, avoid: wishes.avoid }, boards, nodeContext, rng, depth);
    if (line === 'none') break;
    if (!line) continue;
    const { board, history, ctx } = line;
    const combos: number[] = [];
    const weights: number[] = [];
    ctx.heroGroups.forEach((g, ci) => {
      if (g !== group || !(ctx.heroRange[ci] > 0) || COMBO_CARDS[ci].some((c) => board.includes(c))) return;
      combos.push(ci);
      weights.push(ctx.heroRange[ci]);
    });
    if (!combos.length) continue; // no hand of this group here: deal another board
    const [a, b] = COMBO_CARDS[combos[pickWeighted(rng, weights)]];
    const spot = finishSpot({
      node: p.node,
      depth,
      opener: p.opener,
      defender: p.defender,
      hero: defenderActs(p.node) ? p.defender : p.opener,
      heroCards: [a, b],
      board,
      history,
    });
    return { spot, conceptKey, handGroup: group, boardType: p.boardType, turnTag: p.turnTag };
  }
  throw new UnsolvedSpotError(`Could not deal a spot for ${conceptKey}`);
}

/** Deals a spot for a concept. */
export async function generateSpot(concept: string, rng: Rng, source: PostflopSource, depth = 30, wishes: DealWishes = {}): Promise<GeneratedSpot> {
  return parseConceptKey(concept).module === 'preflop' ? generatePreflopSpot(concept, rng, depth, wishes) : generatePostflopSpot(concept, rng, source, depth, wishes);
}
