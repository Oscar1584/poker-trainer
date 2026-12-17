import equityTable from '../../content/ranges/30bb/preflop-equity.json';
import { boardTypeFrequencies, type BoardTypeId, BOARD_TYPE_IDS, randomFlop } from '../core/board';
import type { Card } from '../core/cards';
import type { SolvedDeck } from '../spots/solved';
import { classifyHand } from '../core/handclass';
import { CLASS_COMBOS, COMBO_CARDS, classComboCount, comboIndex, handClassOf, NUM_COMBOS } from '../core/hands';
import { bbDefence, bbDefendRange, openingRange, type RfiSeat } from '../core/rangedata';
import { pickWeighted, rngFromString, type Rng } from '../core/rng';
import { preflopGroupOf } from '../spots/concepts';
import { trainedOpeners } from '../spots/curriculum';
import { finishSpot, preflopHistory, streetOfBoard } from '../spots/generate';
import { type LegalAction, legalActions } from '../strategy/actions';
import { configFor, replay, round2, SEAT_ORDER } from '../strategy/game';
import { evaluatePreflop, preflopInstructiveWeight } from '../strategy/preflop';
import type { ActionId, HistoryItem, NodeId, Seat, Spot, StrategyResult, Street } from '../strategy/types';

/*
 * Full-hand mode: one hand from the hero's seat, preflop -> flop -> turn.
 *
 * Everything is dealt when the hand starts, from its own RNG stream (seed, hand number): the
 * matchup, the hero's cards (weighted towards instructive hands), the villain's cards (from the
 * villain's range, with card removal), the flop (natural frequencies, or the chosen board types)
 * and the turn. Villain decisions draw from a second stream, so the deal of a hand never depends on
 * how earlier hands were played.
 *
 * Who acts where (the BB always checks first on the flop, and on the turn after a flop bet-call):
 *   preflop   opener: pf_rfi;  BB: pf_bb_vs_open. After a BB 3-bet or jam the opener answers by the
 *             chart rule (it continues with the strongest part of its range, as often as the preflop
 *             equity table says), then the hand ends: 3-bet pots and preflop all-ins aren't trained.
 *   flop      raiser: flop_cbet -> BB: flop_bb_vs_cbet -> raiser: flop_ip_vs_xr
 *             (a called check-raise ends the hand; the BB facing a jam over its raise is not trained)
 *   turn, after flop bet-call:   raiser: turn_barrel -> BB: turn_bb_vs_barrel -> raiser: turn_ip_vs_xr
 *   turn, after flop check-check: BB: turn_bb_probe;
 *             BB checks -> raiser: turn_delay -> BB: turn_bb_vs_barrel -> raiser: turn_ip_vs_xr
 *             BB bets   -> raiser: turn_ip_vs_probe (the BB facing a raise of its probe is not trained)
 * The hand ends on a fold, a called all-in, a turn check-check or a turn call (the river is not
 * trained). Untrained hero decisions are played by the trainer (the model's best action) and not
 * graded; untrained villain decisions are sampled the same way as trained ones.
 */

export type HandEndReason = 'hero_fold' | 'villain_fold' | 'threebet' | 'preflop_allin' | 'allin' | 'xr_called' | 'turn_closed' | 'unsupported';

export const HAND_END_MESSAGES: Record<HandEndReason, string> = {
  hero_fold: 'You fold, and the hand is over.',
  villain_fold: '{villain} folds. You win the pot.',
  threebet: "3-bet pots aren't trained yet, so the hand ends after preflop.",
  preflop_allin: "All-in preflop and called. Preflop all-ins aren't played out, so the hand ends here.",
  allin: "All-in and called. The board isn't run out: judge the decisions, not the cards that come.",
  xr_called: "The flop check-raise is called. Check-raised pots aren't trained on the turn yet, so the hand ends after the flop.",
  turn_closed: "The turn betting is over. The river isn't trained yet, so the hand ends here.",
  unsupported: "The trainer can't continue this line yet, so the hand ends here.",
};

export interface HandSetup {
  /** Hand number in the session (1-based). */
  number: number;
  depth: number;
  opener: Seat;
  hero: Seat;
  villain: Seat;
  heroCards: [Card, Card];
  villainCards: [Card, Card];
  flop: [Card, Card, Card];
  turn: Card;
}

export interface DealOptions {
  seed: number | string;
  number: number;
  depth?: number;
  /** Hero seats to include (UTG / HJ / BTN as the opener, BB vs those openers). */
  positions?: readonly Seat[];
  /** Board types the flop is dealt from (natural frequencies within them). */
  boardTypes?: readonly string[];
  /** Solved flops per opener: when given, the flop and turn come from them (see spots/solved.ts). */
  decks?: Partial<Record<Seat, SolvedDeck | null>>;
}

/** Hero/opener pairs allowed by a position filter. */
export function handMatchups(positions?: readonly Seat[], depth = 30): { hero: Seat; opener: Seat }[] {
  const out: { hero: Seat; opener: Seat }[] = [];
  const allow = (s: Seat) => !positions || positions.length === 0 || positions.includes(s);
  for (const o of trainedOpeners(depth)) {
    if (allow(o)) out.push({ hero: o, opener: o });
    if (allow('BB')) out.push({ hero: 'BB', opener: o });
  }
  return out;
}

/** Hands whose only chart answer is fold are dealt this much less often (relative weight). */
export const CLEAR_FOLD_WEIGHT = 0.35;

const heroWeightCache = new Map<string, { hands: string[]; weights: number[] }>();
/**
 * Hero hand classes and their deal weights at the hero's first decision: combos x the preflop
 * instructive weight (high near the chart edge and for mixed hands), with clear folds tilted down
 * so most hands go on to the flop.
 */
export function heroHandWeights(hero: Seat, opener: Seat): { hands: string[]; weights: number[] } {
  const key = `${hero}|${opener}`;
  const hit = heroWeightCache.get(key);
  if (hit) return hit;
  const node = hero === 'BB' ? 'pf_bb_vs_open' : 'pf_rfi';
  const hands = [...CLASS_COMBOS.keys()];
  const weights = hands.map((h) => {
    const ev = evaluatePreflop(node, opener as RfiSeat, h);
    const clearFold = ev.bestId === 'fold' && ev.accepted.length === 1;
    return classComboCount(h) * preflopInstructiveWeight(node, opener as RfiSeat, h) * (clearFold ? CLEAR_FOLD_WEIGHT : 1);
  });
  const out = { hands, weights };
  heroWeightCache.set(key, out);
  return out;
}

/** Deals one hand. Same options = same hand. Throws if the position filter allows no matchup. */
export function dealHand(o: DealOptions): HandSetup {
  const depth = o.depth ?? 30;
  const rng = rngFromString(`${o.seed}|hand|${o.number}|deal`);
  const matchups = handMatchups(o.positions, depth);
  if (!matchups.length) throw new Error('No trained matchup fits the position filter');
  const m = matchups[Math.floor(rng() * matchups.length)];
  const villain: Seat = m.hero === 'BB' ? m.opener : 'BB';

  const { hands, weights } = heroHandWeights(m.hero, m.opener);
  const hand = hands[pickWeighted(rng, weights)];
  const combos = CLASS_COMBOS.get(hand)!;
  const [h1, h2] = COMBO_CARDS[combos[Math.floor(rng() * combos.length)]];

  // Villain: the opener's opening range, or the BB's defending range (it never folds preflop here:
  // the hand is about what happens after the open), with the hero's cards removed.
  const range = villain === 'BB' ? bbDefendRange(m.opener as RfiSeat) : openingRange(m.opener as RfiSeat);
  const vw = new Float64Array(NUM_COMBOS);
  for (let ci = 0; ci < NUM_COMBOS; ci++) {
    const [a, b] = COMBO_CARDS[ci];
    vw[ci] = a === h1 || a === h2 || b === h1 || b === h2 ? 0 : range[ci];
  }
  const vi = pickWeighted(rng, vw);
  if (vi < 0) throw new Error('The villain range is empty');
  const [v1, v2] = COMBO_CARDS[vi];

  const dead = [h1, h2, v1, v2];
  let type: BoardTypeId | undefined;
  const types = (o.boardTypes ?? []).filter((t): t is BoardTypeId => (BOARD_TYPE_IDS as readonly string[]).includes(t));
  if (types.length) {
    const f = boardTypeFrequencies();
    type = types[pickWeighted(rng, types.map((t) => f[t]))];
  }
  const deck = o.decks?.[m.opener];
  const solved = deck && (!type || deck.types.has(type)) ? deck.randomFlop(rng, type, dead) : null;
  const flop = solved ?? randomFlop(rng, type, dead);
  // A stored turn card when there is one (concept tags at their natural rate), otherwise any card.
  let turn = solved ? deck!.randomTurn(flop, rng, dead) : null;
  if (turn === null) {
    const left: Card[] = [];
    for (let c = 0; c < 52; c++) if (!dead.includes(c) && !flop.includes(c)) left.push(c);
    turn = left[Math.floor(rng() * left.length)];
  }
  return { number: o.number, depth, opener: m.opener, hero: m.hero, villain, heroCards: [h1, h2], villainCards: [v1, v2], flop, turn };
}

// ---------------------------------------------------------------------------------------------
// Game flow

export type Situation =
  | { kind: 'act'; seat: Seat; node: NodeId; trained: boolean }
  /** The BB's automatic check (first to act on the flop, and on the turn after a flop bet-call). */
  | { kind: 'autoCheck'; seat: Seat }
  | { kind: 'deal'; street: 'flop' | 'turn' }
  /** The opener answers a BB 3-bet or jam (by the chart rule; not a trained decision). */
  | { kind: 'openerResponse'; vs: 'jam' | '3bet' }
  | { kind: 'end'; reason: HandEndReason };

const isAggr = (h: HistoryItem): boolean => h.action.kind === 'bet' || h.action.kind === 'raise' || h.action.kind === 'allin';

/** What happens next, from the history and the visible board. */
export function situation(opener: Seat, hero: Seat, board: readonly Card[], history: readonly HistoryItem[], depth = 30): Situation {
  const last = history[history.length - 1];
  if (last && last.action.kind === 'fold' && (last.seat === opener || last.seat === 'BB')) return { kind: 'end', reason: last.seat === hero ? 'hero_fold' : 'villain_fold' };
  const street = streetOfBoard(board);
  if (street === 'preflop') {
    if (!history.some((h) => h.seat === opener && h.action.kind !== 'fold')) return { kind: 'act', seat: opener, node: 'pf_rfi', trained: true };
    const bb = history.find((h) => h.seat === 'BB');
    if (!bb) return { kind: 'act', seat: 'BB', node: 'pf_bb_vs_open', trained: true };
    if (bb.action.kind === 'call') return { kind: 'deal', street: 'flop' };
    const vs = bb.action.kind === 'allin' ? 'jam' : '3bet';
    const after = history.slice(history.indexOf(bb) + 1).find((h) => h.seat === opener);
    if (!after) return { kind: 'openerResponse', vs };
    return { kind: 'end', reason: vs === 'jam' ? 'preflop_allin' : 'threebet' };
  }
  const items = history.filter((h) => h.street === street);
  const flopItems = history.filter((h) => h.street === 'flop');
  const flopBetCalled = flopItems.some((h) => h.seat === opener && isAggr(h));
  if (!items.length) {
    if (street === 'flop' || flopBetCalled) return { kind: 'autoCheck', seat: 'BB' };
    return { kind: 'act', seat: 'BB', node: 'turn_bb_probe', trained: true };
  }
  const lastItem = items[items.length - 1];
  const closed = (lastItem.action.kind === 'check' && lastItem.seat === opener) || lastItem.action.kind === 'call';
  if (lastItem.action.kind === 'check' && lastItem.seat === 'BB') {
    const node: NodeId = street === 'flop' ? 'flop_cbet' : flopBetCalled ? 'turn_barrel' : 'turn_delay';
    return { kind: 'act', seat: opener, node, trained: true };
  }
  if (closed) {
    const st = replay(configFor(depth), history);
    if (st.stacks[opener] <= 0 || st.stacks.BB <= 0) return { kind: 'end', reason: 'allin' };
    if (street === 'flop') return items.some((h) => h.seat === 'BB' && isAggr(h)) ? { kind: 'end', reason: 'xr_called' } : { kind: 'deal', street: 'turn' };
    return { kind: 'end', reason: 'turn_closed' };
  }
  // Facing a bet or raise.
  const actor: Seat = lastItem.seat === opener ? 'BB' : opener;
  const aggr = items.filter(isAggr).length;
  if (street === 'flop') {
    if (actor === 'BB') return aggr === 1 ? { kind: 'act', seat: 'BB', node: 'flop_bb_vs_cbet', trained: true } : { kind: 'act', seat: 'BB', node: 'flop_bb_vs_cbet', trained: false };
    return { kind: 'act', seat: opener, node: 'flop_ip_vs_xr', trained: aggr === 2 };
  }
  const probeLine = items.find(isAggr)?.seat === 'BB';
  if (probeLine) {
    if (actor === opener) return { kind: 'act', seat: opener, node: 'turn_ip_vs_probe', trained: aggr === 1 };
    return { kind: 'act', seat: 'BB', node: 'turn_bb_probe', trained: false };
  }
  if (actor === 'BB') return { kind: 'act', seat: 'BB', node: 'turn_bb_vs_barrel', trained: aggr === 1 };
  return { kind: 'act', seat: opener, node: 'turn_ip_vs_xr', trained: aggr === 2 };
}

// ---------------------------------------------------------------------------------------------
// Running a hand

/** The acting player's options at a spot: a full StrategyResult, or just its actions (cheaper). */
export type SpotAnswer = Pick<StrategyResult, 'actions' | 'bestId'>;

export interface HandDeps {
  getStrategy: (spot: Spot) => Promise<StrategyResult>;
  /**
   * The villain's options at trained nodes, without facts or explanations (the strategy client's
   * postflopActions in the app). getStrategy is used when absent.
   */
  villainActions?: (spot: Spot) => Promise<SpotAnswer>;
  /**
   * Answers for follow-up spots that are not trained nodes (e.g. the BB facing an all-in over its
   * own check-raise). Without it, or when it fails, a simple pot-odds rule is used.
   */
  untrainedStrategy?: (spot: Spot) => Promise<SpotAnswer>;
}

export interface HandStep {
  /** 1-based decision number within the hand. */
  step: number;
  spot: Spot;
  chosen: ActionId;
  applied: ActionId;
  by: 'yours' | 'best';
}

export interface PendingDecision {
  spot: Spot;
  step: number;
}

/** A spot for `seat` at the current point of the hand. */
export function spotFor(setup: HandSetup, seat: Seat, node: NodeId, board: readonly Card[], history: readonly HistoryItem[]): Spot {
  return finishSpot({
    node,
    depth: setup.depth,
    opener: setup.opener,
    defender: 'BB',
    hero: seat,
    heroCards: seat === setup.hero ? setup.heroCards : setup.villainCards,
    board: [...board],
    history: [...history],
  });
}

/**
 * Pot-odds rule for untrained follow-ups when no model answer is available: call a bet with a
 * strong made hand, a draw or a medium hand when the price is low enough, otherwise fold; check
 * when not facing a bet.
 */
export function ruleOfThumb(spot: Spot): ActionId {
  const legal = legalActions(spot);
  if (spot.toCall <= 0 || spot.board.length < 3) return legal.find((l) => l.id === 'check')?.id ?? legal[0].id;
  const price = spot.toCall / (spot.pot + spot.toCall);
  const group = classifyHand(spot.heroCards, spot.board).defaultGroup;
  const call = group === 'value' || (group === 'draw' && price <= 0.35) || (group === 'medium' && price <= 0.3);
  return call && legal.some((l) => l.id === 'call') ? 'call' : 'fold';
}

export class FullHand {
  readonly setup: HandSetup;
  history: HistoryItem[];
  board: Card[] = [];
  steps: HandStep[] = [];
  /** Lines about decisions the trainer played (not graded). */
  notes: string[] = [];
  pending: PendingDecision | null = null;
  end: HandEndReason | null = null;
  private readonly rng: Rng;

  constructor(
    setup: HandSetup,
    private readonly deps: HandDeps,
    seed: number | string,
  ) {
    this.setup = setup;
    this.rng = rngFromString(`${seed}|hand|${setup.number}|act`);
    this.history = preflopHistory('pf_rfi', setup.opener, setup.depth);
  }

  get ended(): boolean {
    return this.end !== null;
  }

  /** Plays up to the hero's first decision. */
  start(): Promise<void> {
    return this.advance();
  }

  /** The hero's action at the pending decision (or the best one after a mistake), then on to the next decision or the end. */
  async apply(chosen: ActionId, applied: ActionId, by: 'yours' | 'best'): Promise<void> {
    const p = this.pending;
    if (!p) throw new Error('No hero decision is pending');
    const l = legalActions(p.spot).find((a) => a.id === applied);
    if (!l) throw new Error(`Action ${applied} is not an option here`);
    this.steps.push({ step: p.step, spot: p.spot, chosen, applied, by });
    this.pending = null;
    this.push(p.spot, l);
    await this.advance();
  }

  /** Ends the hand early (e.g. the hero's spot could not be answered). */
  abort(): void {
    this.pending = null;
    this.end ??= 'unsupported';
  }

  /** A spot with the full history so far, for the line and the end-of-hand table. */
  finalSpot(): Spot {
    const last = this.steps[this.steps.length - 1]?.spot.node ?? (this.setup.hero === 'BB' ? 'pf_bb_vs_open' : 'pf_rfi');
    return spotFor(this.setup, this.setup.hero, last, this.board, this.history);
  }

  private push(spot: Spot, l: LegalAction): void {
    this.history.push({ street: streetOfBoard(spot.board), seat: spot.hero, action: l.action });
    // After the open, the players between the opener and the BB fold.
    if (spot.node === 'pf_rfi' && l.id === 'raise:open') {
      for (const s of SEAT_ORDER.slice(SEAT_ORDER.indexOf(this.setup.opener) + 1)) {
        if (s === 'BB') break;
        this.history.push({ street: 'preflop', seat: s, action: { kind: 'fold' } });
      }
    }
  }

  private async advance(): Promise<void> {
    const S = this.setup;
    for (let guard = 0; guard < 40; guard++) {
      const sit = situation(S.opener, S.hero, this.board, this.history, S.depth);
      if (sit.kind === 'end') {
        this.end = sit.reason;
        return;
      }
      if (sit.kind === 'deal') {
        this.board = sit.street === 'flop' ? [...S.flop] : [...S.flop, S.turn];
        continue;
      }
      if (sit.kind === 'openerResponse') {
        const bbHand = handClassOf(...(S.hero === 'BB' ? S.heroCards : S.villainCards));
        const opHand = handClassOf(...(S.hero === 'BB' ? S.villainCards : S.heroCards));
        const cont = openerContinues(S.opener as RfiSeat, bbHand, opHand, sit.vs);
        const action: HistoryItem['action'] = cont ? { kind: 'call' } : { kind: 'fold' };
        if (S.hero === S.opener) {
          const what = cont ? 'call' : 'fold';
          this.notes.push(`Trainer plays for you: ${what} (answering a ${sit.vs === 'jam' ? 'jam' : '3-bet'} isn't a trained decision, so it isn't graded).`);
        }
        this.history.push({ street: 'preflop', seat: S.opener, action });
        continue;
      }
      if (sit.kind === 'autoCheck') {
        this.history.push({ street: streetOfBoard(this.board), seat: sit.seat, action: { kind: 'check' } });
        continue;
      }
      const spot = spotFor(S, sit.seat, sit.node, this.board, this.history);
      const legal = legalActions(spot);
      if (sit.seat === S.hero) {
        if (sit.trained) {
          this.pending = { spot, step: this.steps.length + 1 };
          return;
        }
        const id = await this.untrainedChoice(spot, false);
        const l = legal.find((a) => a.id === id) ?? legal[0];
        this.notes.push(`Trainer plays for you: ${l.label.toLowerCase()} (not a trained decision, so it isn't graded).`);
        this.push(spot, l);
        continue;
      }
      let id: ActionId | null;
      if (sit.node === 'pf_rfi') id = 'raise:open'; // the villain opener was dealt from its opening range
      else if (sit.node === 'pf_bb_vs_open') id = this.bbPreflop(spot);
      else if (sit.trained) {
        try {
          id = sample(await (this.deps.villainActions ?? this.deps.getStrategy)(spot), this.rng);
        } catch {
          id = null;
        }
      } else id = await this.untrainedChoice(spot, true);
      const l = id ? legal.find((a) => a.id === id) : undefined;
      if (!l) {
        this.end = 'unsupported';
        return;
      }
      this.push(spot, l);
    }
    this.end = 'unsupported';
  }

  /** The BB's preflop answer, from the chart frequencies of its hand (it was dealt from its defending range). */
  private bbPreflop(spot: Spot): ActionId {
    const e = bbDefence(this.setup.opener as RfiSeat).get(handClassOf(spot.heroCards[0], spot.heroCards[1]));
    if (!e) return 'call';
    const ids: ActionId[] = ['call', 'raise:3bet', 'allin'];
    const i = pickWeighted(this.rng, [e.freqs.call, e.freqs.raise, e.freqs.allin]);
    return i < 0 ? 'call' : ids[i];
  }

  private async untrainedChoice(spot: Spot, sampleIt: boolean): Promise<ActionId> {
    if (this.deps.untrainedStrategy) {
      try {
        const r = await this.deps.untrainedStrategy(spot);
        return sampleIt ? sample(r, this.rng) : r.bestId;
      } catch {
        // fall through to the rule
      }
    }
    return ruleOfThumb(spot);
  }
}

const EQ = equityTable as unknown as { classes: string[]; rfi: Record<string, number[]>; bb: Record<string, { jamFold: number[]; threeBetFold: number[] }> };
const strengthOrder = new Map<string, { cls: string; w: number }[]>();

/**
 * The opener's answer to a BB 3-bet or jam: it continues (calls) with the strongest part of its
 * opening range, ranked by preflop equity against the BB's defence, as often as the preflop equity
 * table says it continues against this BB hand (1 - jamFold or 1 - threeBetFold).
 */
export function openerContinues(opener: RfiSeat, bbHand: string, openerHand: string, vs: 'jam' | '3bet'): boolean {
  const t = EQ.bb[opener];
  const bi = EQ.classes.indexOf(bbHand);
  if (!t || bi < 0) return vs === 'jam' ? false : true;
  const share = 1 - (vs === 'jam' ? t.jamFold[bi] : t.threeBetFold[bi]);
  let order = strengthOrder.get(opener);
  if (!order) {
    const range = openingRange(opener);
    const eq = EQ.rfi[opener];
    order = EQ.classes
      .map((cls, i) => ({ cls, i, w: CLASS_COMBOS.get(cls)!.reduce((a, ci) => a + range[ci], 0) }))
      .filter((x) => x.w > 0)
      .sort((a, b) => eq[b.i] - eq[a.i] || a.i - b.i)
      .map(({ cls, w }) => ({ cls, w }));
    strengthOrder.set(opener, order);
  }
  const total = order.reduce((a, x) => a + x.w, 0);
  let before = 0;
  for (const x of order) {
    if (x.cls === openerHand) return before + x.w / 2 <= share * total;
    before += x.w;
  }
  return false;
}

/** An action drawn by its frequency (the best action when no frequency is positive). */
export function sample(r: SpotAnswer, rng: Rng): ActionId {
  const i = pickWeighted(
    rng,
    r.actions.map((a) => Math.max(0, a.freq)),
  );
  return i < 0 ? r.bestId : r.actions[i].id;
}

/** Pot and street of a hand position (for messages). */
export function potOf(history: readonly HistoryItem[], depth = 30): { pot: number; street: Street } {
  const st = replay(configFor(depth), history);
  return { pot: round2(st.pot), street: st.street };
}

/** Preflop group name of the hero's hand (for logs). */
export const heroPreflopGroup = (s: HandSetup): string => preflopGroupOf(handClassOf(s.heroCards[0], s.heroCards[1]));

/** Combo index of the hero's cards (for model lookups). */
export const heroCombo = (s: HandSetup): number => comboIndex(s.heroCards[0], s.heroCards[1]);
