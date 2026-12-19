import { classifyFlop, flopFeatures, turnBoardFeatures } from '../../core/board';
import type { Card } from '../../core/cards';
import { type HandClass, classifyHand } from '../../core/handclass';
import { COMBO_CARDS, NUM_COMBOS } from '../../core/hands';
import { type RfiSeat, bbCallingRange, openingRange } from '../../core/rangedata';
import { type PreparedBoard, prepareBoard } from '../../equity/prepared';
import type { LegalAction } from '../actions';
import { mixDelta } from '../grade';
import type { HandGroup, Seat } from '../types';
import { type CompactOrder, type LiveSet, bucketSweep, compactOrder, liveSet } from './msweep';
import { DEFAULT_PARAMS, type PostflopParams } from './params';
import { type BetNode, type Chips, type StreetTree, type XrNode, buildStreetTree } from './tree';

/*
 * Postflop model v1 for one street where the BB checks to the raiser (the flop for now).
 *
 * Equity: each side's range is split into buckets (hand group x equity band on this board). One
 * exact sweep gives every combo's wins and compatible weight against every bucket of the other
 * side, with card removal. Any opponent strategy that is averaged per bucket then gives exact
 * equities and response shares by weighted sums, so the strategy passes cost almost nothing.
 * The bucket averaging of the opponent's strategy is the approximation; the hero's own hand is
 * always evaluated combo by combo.
 *
 * EVs (bb, chips won from the start of the street; "relative to folding now" for display adds the
 * chips already put in): fold equity and the opponent's response shares come from the opponent's
 * strategy, equity when called is realised by R (hand group x position x SPR, params.json).
 *
 * Circularity raiser <-> BB: damped fictitious play over a fixed number of passes. Pass k: the BB
 * answers the raiser's average strategy, the raiser answers the BB's average strategy; answers
 * are smoothed (frequencies from EVs via freqsFromEvs). Pass 0 uses a prior built from theory
 * targets. Displayed strategies are the final answers: the raiser's to the BB's average and the
 * BB's to the raiser's average, always derived from those EVs.
 */

export const GROUPS: readonly HandGroup[] = ['value', 'medium', 'weak', 'draw', 'air'];
const G_VALUE = 0;
const G_MEDIUM = 1;
const G_WEAK = 2;
const G_DRAW = 3;
const G_AIR = 4;

const STRONG_MADE: ReadonlySet<string> = new Set(['straight_flush', 'quads', 'full_house', 'flush', 'straight', 'set', 'trips', 'two_pair', 'overpair', 'top_pair']);
const NO_PAIR: ReadonlySet<string> = new Set(['ace_high', 'king_high', 'no_pair']);

/** Hand categories for range composition facts (exclusive, in this order of precedence). */
export const CATEGORIES = ['nutted', 'sets', 'twoPair', 'overpair', 'topPair', 'draws', 'middlePair', 'weakPair', 'air'] as const;
export type Category = (typeof CATEGORIES)[number];

export function categoryOf(hc: HandClass, drawMinOuts: number): Category {
  switch (hc.made) {
    case 'straight_flush':
    case 'quads':
    case 'full_house':
    case 'flush':
    case 'straight':
      return 'nutted';
    case 'set':
    case 'trips':
      return 'sets';
    case 'two_pair':
      return 'twoPair';
    case 'overpair':
      return 'overpair';
    case 'top_pair':
      return 'topPair';
    default:
      break;
  }
  if (hc.outs >= drawMinOuts) return 'draws';
  if (hc.made === 'pocket_pair_below_top' || hc.made === 'second_pair') return 'middlePair';
  if (hc.made === 'bottom_pair' || hc.made === 'underpair' || hc.made === 'board_plays') return 'weakPair';
  return 'air';
}

/** One side's range on this board with its bucket matrices against the other side. */
export interface SideData {
  seat: Seat;
  n: number;
  /** Global combo index per entry. */
  combo: Int32Array;
  /** Local entry per global combo (-1 = not in the range or board-dead). */
  loc: Int32Array;
  w: Float64Array;
  /** Exact equity against the other side's whole range. */
  eq: Float64Array;
  /** Equity percentile within the own range (weighted). */
  pct: Float64Array;
  group: Uint8Array;
  /** Realisation class (hand group x weak-draw kind). */
  rc: Uint8Array;
  cat: Uint8Array;
  hc: HandClass[];
  bucket: Int32Array;
  /** Number of own buckets and total weight per own bucket. */
  G: number;
  bucketW: Float64Array;
  /** Buckets of the other side. */
  Gopp: number;
  /** [entry * Gopp + bucket]: expected wins (weight) and compatible weight against the other side's buckets. */
  E: Float64Array;
  C: Float64Array;
}

/** Raiser strategy averaged per raiser bucket: joint frequencies (reach x action). */
export interface IpTables {
  /** Per raiser action index: frequency per bucket (0 for check entries). */
  bet: Float64Array[];
  /** [bet][bb action][raiser action]: joint frequency (bet, then that answer to the raise). */
  xr: (Float64Array[] | null)[][];
}

/** BB strategy averaged per BB bucket. */
export interface BbTables {
  /** [bet][bb action]: frequency per bucket. */
  act: (Float64Array[] | null)[];
  /** [bet][bb action]: joint frequency (raise, then call the raiser's all-in); null where no all-in follows. */
  callJam: (Float64Array | null)[][];
}

/** Per-combo EVs (street frame) and frequencies of one decision for every entry of a side. */
export interface NodeArrays {
  acts: LegalAction[];
  /** [entry * acts + action]: EV relative to folding at this node (bb). */
  ev: Float64Array;
  freq: Float64Array;
}

export interface BoardFacts {
  boardType: string;
  texture: 'static' | 'dynamic';
  suitPattern: string;
  /** Raiser's range equity vs the BB range (BB = 1 - this). */
  rangeEquityIp: number;
  nutShareIp: number;
  nutShareBb: number;
  nutThreshold: number;
  /** Share of two pair or better. */
  twoPairPlusIp: number;
  twoPairPlusBb: number;
  categoriesIp: Record<Category, number>;
  categoriesBb: Record<Category, number>;
  groupsIp: Record<HandGroup, number>;
  groupsBb: Record<HandGroup, number>;
  /** Theory targets (prior): overall bet frequency and size mix by action id. */
  targetBet: number;
  targetSizes: Record<string, number>;
}

export interface Flags {
  /** Largest change of an aggregate between the last two passes, per node. */
  oscCbet: number;
  oscBb: number[]; // per raiser action index
  oscXr: number[][]; // [bet][bb action]
}

/**
 * One solved betting tree (the flop, or one turn line). `ip` is the bettor's side and `bb` the
 * responder's (the raiser and the BB, except in the turn probe tree where the BB bets first).
 */
export interface TreeSolution {
  board: Card[];
  tree: StreetTree;
  plan: Plan;
  ip: SideData;
  bb: SideData;
  facts: BoardFacts;
  /** Made-hand strength of every combo on the board (prepared board), 0 if board-dead. */
  strengthNow: Uint16Array;
  /** Opponent models used for the final EVs: the responder's average strategy (for bettor nodes) and the bettor's (for responder nodes). */
  bbModel: BbTables;
  ipModel: IpTables;
  /** Final answers. */
  cbet: NodeArrays;
  /** [bet] responder answers; null for check. */
  bbVs: (NodeArrays | null)[];
  /** [bet][responder action] bettor answers to a raise / all-in. */
  ipVsXr: (NodeArrays | null)[][];
  /** [bet][responder action] responder answers to the bettor's all-in over its raise (fold / call). */
  bbVsJam: (NodeArrays | null)[][];
  flags: Flags;
  params: PostflopParams;
  /**
   * Per responder bucket: the averaged share of the responder's range that reaches the root (null =
   * all of it). Set in the turn delay tree: the BB's check share at the probe node. The responder
   * model's tables are then joint (reach x answer).
   */
  respReach: Float64Array | null;
  /** Where the bettor's root check leads (the turn probe tree's check leads into the delay tree, where the BB responds); null = the check closes the street. */
  checkInto: TreeSolution | null;
}

export interface FlopSolution extends TreeSolution {
  key: string;
  opener: RfiSeat;
  timings: Record<string, number>;
}

// ---------------------------------------------------------------------------------------------
// Realisation

/** Weak-draw kind of a hand for its realisation bonus: 0 none, 1 backdoor draw(s) only, 2 four to seven clean outs. */
export function weakDrawOf(hc: HandClass, drawMinOuts: number): number {
  if (hc.outs >= drawMinOuts) return 0;
  if (hc.outs >= 4) return 2;
  return hc.draws.includes('backdoor_flush_draw') || hc.draws.includes('backdoor_straight_draw') ? 1 : 0;
}
export const R_CLASSES = GROUPS.length * 3;
/** Realisation class index: hand group x weak-draw kind. */
export const rClassOf = (group: number, weakDraw: number): number => group * 3 + weakDraw;

export function realisation(p: PostflopParams, oop: boolean, rClass: number, chips: Chips | number, mult: number): number {
  const tab = oop ? p.realisation.oop : p.realisation.ip;
  const group = Math.floor(rClass / 3);
  const wd = rClass % 3;
  const bonus = group === G_WEAK || group === G_AIR ? (wd === 1 ? p.realisation.backdoorBonus : wd === 2 ? p.realisation.weakDrawBonus : 0) : 0;
  const base = (tab[GROUPS[group]] + bonus) * mult;
  const spr = typeof chips === 'number' ? chips : chips.pot > 0 ? chips.behind / chips.pot : 0;
  // All-in: nothing is left to bet on later streets, so every hand realises its equity in full.
  if (p.realisation.allInFull && spr <= 1e-9) return 1;
  const t = Math.max(0, Math.min(1, spr / p.realisation.sprFull));
  // A low SPR pulls R towards 1 fully for hands that get the money in (value, draws); weak hands
  // and air still face a bet on the next street and often fold, so they keep part or all of their discount.
  const pull = p.realisation.sprPull?.[GROUPS[group]] ?? 1;
  return base + (1 - base) * (1 - t) * pull;
}

// ---------------------------------------------------------------------------------------------
// Side data

export const now = (): number => (typeof performance !== 'undefined' ? performance.now() : 0);

export function weightedPercentiles(w: Float64Array, eq: Float64Array): Float64Array {
  const n = w.length;
  const idx = Array.from({ length: n }, (_, i) => i).sort((a, b) => eq[a] - eq[b] || a - b);
  let tot = 0;
  for (let i = 0; i < n; i++) tot += w[i];
  const pct = new Float64Array(n);
  let cum = 0;
  let k = 0;
  while (k < n) {
    // equal equities share a percentile
    let e = k;
    let sw = 0;
    while (e < n && eq[idx[e]] === eq[idx[k]]) sw += w[idx[e++]];
    const p = tot > 0 ? (cum + sw / 2) / tot : 0;
    for (let j = k; j < e; j++) pct[idx[j]] = p;
    cum += sw;
    k = e;
  }
  return pct;
}

export function groupOf(p: PostflopParams, hc: HandClass, pct: number, eq: number): number {
  const g = p.groups;
  if (hc.outs >= g.drawMinOuts && !STRONG_MADE.has(hc.made)) return G_DRAW;
  if (pct >= g.valuePct && eq >= g.valueMinEq) return G_VALUE;
  // Absolute floors (turn): in a narrow range the percentile alone can call a hand with 80% equity weak.
  const made = !NO_PAIR.has(hc.made) && hc.made !== 'board_plays';
  if (g.valueAbsEq !== undefined && made && eq >= g.valueAbsEq) return G_VALUE;
  if (pct >= g.mediumPct && eq >= g.mediumMinEq) return G_MEDIUM;
  if (g.mediumAbsEq !== undefined && made && eq >= g.mediumAbsEq) return G_MEDIUM;
  if (NO_PAIR.has(hc.made)) return G_AIR;
  // Pairs stay weak even at low equity. The threshold only applies when playing the board.
  return eq >= g.weakMinEq || hc.made !== 'board_plays' ? G_WEAK : G_AIR;
}

/** Buckets: hand group x equity band, counts per group proportional to weight (at least one each). */
function makeBuckets(w: Float64Array, eq: Float64Array, group: Uint8Array, target: number): { bucket: Int32Array; G: number } {
  const n = w.length;
  const gw = new Float64Array(GROUPS.length);
  for (let i = 0; i < n; i++) gw[group[i]] += w[i];
  const present = [...gw.keys()].filter((g) => gw[g] > 0);
  const total = present.reduce((s, g) => s + gw[g], 0);
  const T = Math.max(target, present.length);
  const count = new Int32Array(GROUPS.length);
  const rem: { g: number; r: number }[] = [];
  let used = 0;
  for (const g of present) {
    const exact = (gw[g] / total) * T;
    count[g] = Math.max(1, Math.floor(exact));
    used += count[g];
    rem.push({ g, r: exact - Math.floor(exact) });
  }
  rem.sort((a, b) => b.r - a.r || a.g - b.g);
  for (let k = 0; used < T && k < rem.length * 4; k++) {
    count[rem[k % rem.length].g]++;
    used++;
  }
  while (used > T) {
    // too many minimums: take from the largest group
    let big = present[0];
    for (const g of present) if (count[g] > count[big]) big = g;
    if (count[big] <= 1) break;
    count[big]--;
    used--;
  }
  const bucket = new Int32Array(n).fill(-1);
  let next = 0;
  for (const g of present) {
    const members = [];
    for (let i = 0; i < n; i++) if (group[i] === g && w[i] > 0) members.push(i);
    members.sort((a, b) => eq[a] - eq[b] || a - b);
    const k = count[g];
    let cum = 0;
    for (const i of members) {
      const mid = cum + w[i] / 2;
      bucket[i] = next + Math.min(k - 1, Math.floor((mid / gw[g]) * k));
      cum += w[i];
    }
    next += k;
  }
  return { bucket, G: next };
}

export interface Built {
  ip: SideData;
  bb: SideData;
  prep: PreparedBoard;
}

function emptySide(seat: Seat, range: ArrayLike<number>, prep: PreparedBoard): SideData {
  const list: number[] = [];
  for (let c = 0; c < NUM_COMBOS; c++) if (range[c] > 0 && prep.strengthNow[c] !== 0) list.push(c);
  const n = list.length;
  const loc = new Int32Array(NUM_COMBOS).fill(-1);
  list.forEach((c, i) => (loc[c] = i));
  return {
    seat,
    n,
    combo: Int32Array.from(list),
    loc,
    w: Float64Array.from(list, (c) => range[c]),
    eq: new Float64Array(n),
    pct: new Float64Array(n),
    group: new Uint8Array(n),
    rc: new Uint8Array(n),
    cat: new Uint8Array(n),
    hc: [],
    bucket: new Int32Array(n),
    G: 0,
    bucketW: new Float64Array(0),
    Gopp: 0,
    E: new Float64Array(0),
    C: new Float64Array(0),
  };
}

/** Compatible weight of each opponent bucket for each entry (card removal). */
function compat(side: SideData, opp: SideData): Float64Array {
  const G = opp.G;
  const card = new Float64Array(52 * G);
  const tot = new Float64Array(G);
  for (let j = 0; j < opp.n; j++) {
    const [a, b] = COMBO_CARDS[opp.combo[j]];
    const g = opp.bucket[j];
    const x = opp.w[j];
    card[a * G + g] += x;
    card[b * G + g] += x;
    tot[g] += x;
  }
  const C = new Float64Array(side.n * G);
  for (let i = 0; i < side.n; i++) {
    const c = side.combo[i];
    const [a, b] = COMBO_CARDS[c];
    for (let g = 0; g < G; g++) C[i * G + g] = tot[g] - card[a * G + g] - card[b * G + g];
    const j = opp.loc[c];
    if (j >= 0) C[i * G + opp.bucket[j]] += opp.w[j]; // the identical combo was subtracted twice
  }
  return C;
}

interface Walk {
  live: LiveSet;
  co: CompactOrder;
}

function sweepSides(prep: PreparedBoard, walk: Walk, ip: SideData, bb: SideData, timings: Record<string, number>, tag: string): void {
  const t0 = now();
  const { live, co } = walk;
  const n = live.n;
  const wI = new Float64Array(n);
  const wB = new Float64Array(n);
  const bI = new Int32Array(n).fill(-1);
  const bB = new Int32Array(n).fill(-1);
  for (let k = 0; k < n; k++) {
    const c = live.idx[k];
    const i = ip.loc[c];
    const j = bb.loc[c];
    if (i >= 0) {
      wI[k] = ip.w[i];
      bI[k] = ip.bucket[i];
    }
    if (j >= 0) {
      wB[k] = bb.w[j];
      bB[k] = bb.bucket[j];
    }
  }
  const t1 = now();
  const s = bucketSweep(co, live, wI, bI, ip.G, wB, bB, bb.G);
  const t2 = now();
  void t0;
  const per = prep.runoutsPerPair;
  ip.Gopp = bb.G;
  bb.Gopp = ip.G;
  ip.E = new Float64Array(ip.n * bb.G);
  bb.E = new Float64Array(bb.n * ip.G);
  for (let k = 0; k < n; k++) {
    const c = live.idx[k];
    const i = ip.loc[c];
    const j = bb.loc[c];
    if (i >= 0) for (let g = 0; g < bb.G; g++) ip.E[i * bb.G + g] = s.ip[k * bb.G + g] / per;
    if (j >= 0) for (let g = 0; g < ip.G; g++) bb.E[j * ip.G + g] = s.bb[k * ip.G + g] / per;
  }
  ip.C = compat(ip, bb);
  bb.C = compat(bb, ip);
  timings[`${tag}_sweep`] = t2 - t1;
  timings[`${tag}_rest`] = now() - t2;
}

function scatter(side: SideData): Float64Array {
  const r = new Float64Array(NUM_COMBOS);
  for (let i = 0; i < side.n; i++) r[side.combo[i]] = side.w[i];
  return r;
}

/**
 * Both sides on a board from the ranges entering the street (weights per combo; board-dead combos
 * are dropped): exact equity of every combo, percentiles, hand groups, buckets and the bucket matrices.
 */
export function buildSides(
  ipSeat: Seat,
  ipRange: ArrayLike<number>,
  bbRange: ArrayLike<number>,
  board: Card[],
  prep: PreparedBoard,
  p: PostflopParams,
  timings: Record<string, number>,
): Built {
  const ip = emptySide(ipSeat, ipRange, prep);
  const bb = emptySide('BB', bbRange, prep);
  // Phase 1: one bucket per side -> exact equity of every combo vs the other side's whole range.
  ip.bucket.fill(0);
  bb.bucket.fill(0);
  ip.G = 1;
  bb.G = 1;
  const tw = now();
  const live = liveSet(prep, [scatter(ip), scatter(bb)]);
  const walk: Walk = { live, co: compactOrder(prep, live) };
  timings.compact = now() - tw;
  sweepSides(prep, walk, ip, bb, timings, 'p1');
  for (const s of [ip, bb]) for (let i = 0; i < s.n; i++) s.eq[i] = s.C[i] > 0 ? s.E[i] / s.C[i] : 0;
  // Hand classes, groups, buckets.
  const t0 = now();
  const hcCache = new Map<number, HandClass>();
  for (const s of [ip, bb]) {
    s.pct = weightedPercentiles(s.w, s.eq);
    s.hc = new Array(s.n);
    for (let i = 0; i < s.n; i++) {
      const c = s.combo[i];
      let hc = hcCache.get(c);
      if (!hc) hcCache.set(c, (hc = classifyHand(COMBO_CARDS[c], board)));
      s.hc[i] = hc;
      s.group[i] = groupOf(p, hc, s.pct[i], s.eq[i]);
      s.rc[i] = rClassOf(s.group[i], weakDrawOf(hc, p.groups.drawMinOuts));
      s.cat[i] = CATEGORIES.indexOf(categoryOf(hc, p.groups.drawMinOuts));
    }
    const b = makeBuckets(s.w, s.eq, s.group, p.bucketsPerSide);
    s.bucket = b.bucket;
    s.G = b.G;
    s.bucketW = new Float64Array(s.G);
    for (let i = 0; i < s.n; i++) s.bucketW[s.bucket[i]] += s.w[i];
  }
  timings.classify = now() - t0;
  // Phase 2: bucket matrices.
  sweepSides(prep, walk, ip, bb, timings, 'p2');
  return { ip, bb, prep };
}

// ---------------------------------------------------------------------------------------------
// Facts

function shares<K extends string>(side: SideData, keys: readonly K[], of: (i: number) => number): Record<K, number> {
  const out = Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;
  let tot = 0;
  for (let i = 0; i < side.n; i++) {
    out[keys[of(i)]] += side.w[i];
    tot += side.w[i];
  }
  for (const k of keys) out[k] = tot > 0 ? out[k] / tot : 0;
  return out;
}

/** Texture of the board for the prior: the flop's on the flop; on the turn, dynamic when a flush or straight can still come or is already there. */
function textureOf(board: readonly Card[]): { texture: 'static' | 'dynamic'; suitPattern: string } {
  const ff = flopFeatures(board.slice(0, 3));
  if (board.length === 3) return { texture: ff.texture, suitPattern: ff.suitPattern };
  const tf = turnBoardFeatures(board);
  const dynamic = tf.flushPossible || tf.flushDraws > 0 || tf.straightsPossible > 0 || tf.straightDrawPairs >= 6;
  return { texture: dynamic ? 'dynamic' : 'static', suitPattern: ff.suitPattern };
}

/**
 * Board facts and the prior's targets for a tree, from the bettor's side (`ip`) against the
 * responder (`bb`). The board type is always the flop's type.
 */
export function boardFacts(tree: StreetTree, ip: SideData, bb: SideData, prep: PreparedBoard, p: PostflopParams): BoardFacts {
  const board = tree.board;
  const ff = textureOf(board);
  // Range equity from the bucket matrices (sum over all buckets).
  let wins = 0;
  let comp = 0;
  for (let i = 0; i < ip.n; i++) {
    let e = 0;
    let c = 0;
    for (let g = 0; g < ip.Gopp; g++) {
      e += ip.E[i * ip.Gopp + g];
      c += ip.C[i * ip.Gopp + g];
    }
    wins += ip.w[i] * e;
    comp += ip.w[i] * c;
  }
  const rangeEquityIp = comp > 0 ? wins / comp : 0.5;
  // Nut share: both ranges normalised to equal weight, ranked by made-hand strength now; the
  // strength at the combined top nutFraction is the threshold.
  const totI = ip.w.reduce((a, b) => a + b, 0);
  const totB = bb.w.reduce((a, b) => a + b, 0);
  const items: { s: number; x: number }[] = [];
  for (let i = 0; totI > 0 && i < ip.n; i++) items.push({ s: prep.strengthNow[ip.combo[i]], x: ip.w[i] / totI / 2 });
  for (let j = 0; totB > 0 && j < bb.n; j++) items.push({ s: prep.strengthNow[bb.combo[j]], x: bb.w[j] / totB / 2 });
  items.sort((a, b) => b.s - a.s);
  let acc = 0;
  let threshold = items.length ? items[0].s : 0;
  for (let k = 0; k < items.length; k++) {
    if (acc >= p.nutFraction) break;
    threshold = items[k].s;
    acc += items[k].x;
  }
  const nut = (side: SideData, tot: number) => {
    let s = 0;
    for (let i = 0; i < side.n; i++) if (prep.strengthNow[side.combo[i]] >= threshold) s += side.w[i];
    return tot > 0 ? s / tot : 0;
  };
  const cats = (side: SideData) => shares(side, CATEGORIES, (i) => side.cat[i]);
  const categoriesIp = cats(ip);
  const categoriesBb = cats(bb);
  const tp = (c: Record<Category, number>) => c.nutted + c.sets + c.twoPair;
  const nutAdv = nut(ip, totI) - nut(bb, totB);
  const pr = p.prior;
  const isStatic = ff.texture === 'static';
  const targetBet = clamp(pr.base + pr.perRangeEquityPoint * (rangeEquityIp - 0.5) + pr.perNutPoint * nutAdv + (isStatic ? pr.staticBonus : 0), pr.min, pr.max);
  const large = clamp(pr.largeBase + pr.largePerNutPoint * nutAdv + (isStatic ? 0 : pr.dynamicLarge), 0, 0.9);
  const small = clamp(pr.smallBase + pr.smallPerRangeEquityPoint * (rangeEquityIp - 0.5) + (isStatic ? pr.staticSmall : 0), 0, 1 - large);
  const sizeIds = tree.ipActs.filter((a) => a.action.kind === 'bet').map((a) => a.id);
  const targetSizes: Record<string, number> = {};
  sizeIds.forEach((id, k) => {
    if (sizeIds.length === 1) targetSizes[id] = 1;
    else if (k === 0) targetSizes[id] = small;
    else if (k === sizeIds.length - 1) targetSizes[id] = large;
    else targetSizes[id] = (1 - small - large) / Math.max(1, sizeIds.length - 2);
  });
  return {
    boardType: classifyFlop(board.slice(0, 3)),
    texture: ff.texture,
    suitPattern: ff.suitPattern,
    rangeEquityIp,
    nutShareIp: nut(ip, totI),
    nutShareBb: nut(bb, totB),
    nutThreshold: threshold,
    twoPairPlusIp: tp(categoriesIp),
    twoPairPlusBb: tp(categoriesBb),
    categoriesIp,
    categoriesBb,
    groupsIp: shares(ip, GROUPS, (i) => ip.group[i]),
    groupsBb: shares(bb, GROUPS, (i) => bb.group[i]),
    targetBet,
    targetSizes,
  };
}

const clamp = (x: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, x));

// ---------------------------------------------------------------------------------------------
// EV evaluation for one combo

const TINY = 1e-9;
const K_FOLD = 0;
const K_CALL = 1;
const K_AGGR = 2;

const kindOf = (a: LegalAction): number => (a.action.kind === 'fold' ? K_FOLD : a.action.kind === 'call' ? K_CALL : a.action.kind === 'check' ? -1 : K_AGGR);

/**
 * The tree with every constant of the EV formulas precomputed (R per hand group where it applies).
 * `ip*` = the bettor, `bb*` = the responder (see tree.ts); `firstOop` is true when the bettor is
 * out of position (the BB in the turn probe tree).
 */
export interface Plan {
  tree: StreetTree;
  P0: number;
  A0: number;
  firstOop: boolean;
  /** Bettor's R when it checks behind (the raiser's check-back; unused where the check leads to another tree). */
  rCheck: Float64Array;
  /** Responder's R when the bettor checks behind (the BB's share of a checked-through turn). */
  rCheckResp: Float64Array;
  bets: (BetPlan | null)[];
  /** Which pots split the realised equity relatively (zero-sum); see relativeShare(). */
  rel: { called: boolean; raised: boolean };
}
interface BetPlan {
  B: BetNode;
  L: number;
  kinds: Int8Array;
  rIp: Float64Array; // raiser's R in the called pot
  rBb: Float64Array; // BB's R in the called pot
  xr: (XrPlan | null)[];
  /** Per BB bucket: the BB's R in the called pot (for the raiser's EVs); per raiser bucket: the raiser's (for the BB's). */
  oppBb: Float64Array | null;
  oppIp: Float64Array | null;
}
interface XrPlan {
  X: XrNode;
  L: number;
  kinds: Int8Array;
  rIp: Float64Array;
  rBb: Float64Array;
  oppBb: Float64Array | null;
  oppIp: Float64Array | null;
}

export function makePlan(tree: StreetTree, p: PostflopParams, sides?: { ip: SideData; bb: SideData }): Plan {
  const gr = (oop: boolean, chips: Chips | number, mult: number) => Float64Array.from({ length: R_CLASSES }, (_, c) => realisation(p, oop, c, chips, mult));
  const rel = p.realisation.relative ?? {};
  const firstOop = tree.first === 'BB';
  const calledFirst = firstOop ? p.realisation.calledBetOop : p.realisation.calledBetIp;
  const calledResp = firstOop ? p.realisation.calledBetIp : p.realisation.calledBetOop;
  const plan: Plan = {
    tree,
    P0: tree.pot0,
    A0: tree.ipActs.length,
    firstOop,
    rCheck: gr(firstOop, tree.behind0 / tree.pot0, p.realisation.ipCheckBack),
    rCheckResp: gr(!firstOop, tree.behind0 / tree.pot0, p.realisation.oopCheckBack ?? 1),
    rel: { called: !!rel.called, raised: !!rel.raised },
    bets: tree.bets.map((B) =>
      B
        ? {
            B,
            L: B.bbActs.length,
            kinds: Int8Array.from(B.bbActs, kindOf),
            rIp: gr(firstOop, B.called, calledFirst),
            rBb: gr(!firstOop, B.called, calledResp),
            oppBb: null,
            oppIp: null,
            xr: B.xr.map((X) =>
              X
                ? {
                    X,
                    L: X.ipActs.length,
                    kinds: Int8Array.from(X.ipActs, kindOf),
                    rIp: gr(firstOop, X.called, p.realisation.raisedPot),
                    rBb: gr(!firstOop, X.called, p.realisation.raisedPot),
                    oppBb: null,
                    oppIp: null,
                  }
                : null,
            ),
          }
        : null,
    ),
  };
  if (sides) attachBucketR(plan, sides.ip, sides.bb);
  return plan;
}

/** R of one side averaged per bucket of that side (weights = range weights). */
function bucketR(side: SideData, r: Float64Array): Float64Array {
  const out = new Float64Array(side.G);
  for (let i = 0; i < side.n; i++) out[side.bucket[i]] += side.w[i] * r[side.rc[i]];
  for (let g = 0; g < side.G; g++) out[g] = side.bucketW[g] > 0 ? out[g] / side.bucketW[g] : 1;
  return out;
}

/** Fill the per-bucket opponent R the relative realisation needs. */
export function attachBucketR(plan: Plan, ip: SideData, bb: SideData): void {
  for (const bp of plan.bets) {
    if (!bp) continue;
    bp.oppBb = bucketR(bb, bp.rBb);
    bp.oppIp = bucketR(ip, bp.rIp);
    for (const xp of bp.xr) {
      if (!xp) continue;
      xp.oppBb = bucketR(bb, xp.rBb);
      xp.oppIp = bucketR(ip, xp.rIp);
    }
  }
}

/**
 * Realised share of the pot for a hand with realisation factor rh against the opponent's buckets
 * (weighted by x, null = whole range), when the pot's realisation is split relatively: against an
 * opponent bucket with equity e and opponent factor ro, the hand realises e*rh / (e*rh + (1-e)*ro).
 * The two sides' shares of every pot then add up to the whole pot: one player's realisation
 * discount (being out of position, having a weak hand) goes to the other player instead of
 * disappearing. With rh = ro this is the plain equity. NaN when no opponent weight is left.
 */
export function relativeShare(E: Float64Array, C: Float64Array, off: number, G: number, x: Float64Array | null, rh: number, ro: Float64Array): number {
  let num = 0;
  let den = 0;
  for (let g = 0; g < G; g++) {
    const c = C[off + g];
    if (c <= TINY) continue;
    const wg = x ? x[g] * c : c;
    if (wg === 0) continue;
    const e = E[off + g] / c;
    const a = e * rh;
    const t = a + (1 - e) * ro[g];
    num += wg * (t > TINY ? a / t : e);
    den += wg;
  }
  return den > TINY ? num / den : NaN;
}

/** A combo's row: wins / compatible weight against the opponent's buckets, plus its realisation class. */
export interface Row {
  E: Float64Array;
  C: Float64Array;
  off: number;
  rc: number;
}

/** Optional details of a raiser evaluation (for explanations). */
export interface IpDetail {
  eqAll: number;
  /** [bet]: BB response shares for this combo (card removal), over the BB node's actions. */
  resp: (number[] | null)[];
  /** [bet]: equity vs the BB's calling range. */
  eqCall: number[];
  /** [bet]: equity vs every hand that does not fold (calls and raises). */
  eqCont: number[];
  /** [bet][bb action]: equity vs the BB's raising range and vs the part of it that calls an all-in. */
  eqXr: (number | null)[][];
  eqXrJam: (number | null)[][];
  /** [bet][bb action]: share of the BB's raises that call the raiser's all-in. */
  jamCall: (number | null)[][];
}

export interface BbDetail {
  eqAll: number;
  /** [bet]: equity vs the raiser's betting range. */
  eqBet: number[];
  /** [bet]: share of the called pot the hand realises when it calls (equity x realisation). */
  realBet: number[];
  /** [bet][bb action]: the raiser's answer shares to this raise (card removal), over its actions. */
  ipResp: (number[] | null)[][];
  /** [bet][bb action]: equity vs the raiser's calling range and its all-in range. */
  eqCont: (number | null)[][];
  eqJam: (number | null)[][];
}

/** Output buffers of one raiser evaluation: EVs of the first decision and of each raise node. */
export interface IpOut {
  cbet: Float64Array; // street frame = relative to folding now
  xr: (Float64Array | null)[][]; // relative to folding at that node
}
export interface BbOut {
  vs: (Float64Array | null)[]; // relative to folding (the BB has nothing in on this street)
  jam: (Float64Array | null)[][]; // vs the raiser's all-in over the BB raise: [fold, call] relative to folding
}

export function newIpOut(plan: Plan): IpOut {
  return { cbet: new Float64Array(plan.A0), xr: plan.bets.map((b) => (b ? b.xr.map((x) => (x ? new Float64Array(x.L) : null)) : [])) };
}
export function newBbOut(plan: Plan): BbOut {
  return {
    vs: plan.bets.map((b) => (b ? new Float64Array(b.L) : null)),
    jam: plan.bets.map((b) => (b ? b.xr.map((x) => (x && x.X.jam ? new Float64Array(2) : null)) : [])),
  };
}

/**
 * The bettor's EVs for one combo against the responder's (bucket-averaged) strategy.
 * Street frame: chips won from the start of the street; the responder folding gives the bettor the
 * pot plus the responder's chips in, the bettor folding loses its own chips in.
 * `reach` (per responder bucket, null = 1) is the share of each responder bucket that reaches the
 * root (the BB's check share in the turn delay tree); the responder tables are then joint (reach x answer).
 */
export function evalIp(plan: Plan, row: Row, Gb: number, bbT: BbTables, out: IpOut, detail?: IpDetail, reach?: Float64Array | null): void {
  const { E, C, off, rc } = row;
  let winsAll = 0;
  let compAll = 0;
  if (reach) {
    for (let g = 0; g < Gb; g++) {
      winsAll += reach[g] * E[off + g];
      compAll += reach[g] * C[off + g];
    }
  } else {
    for (let g = 0; g < Gb; g++) {
      winsAll += E[off + g];
      compAll += C[off + g];
    }
  }
  const eqAll = compAll > TINY ? winsAll / compAll : 0;
  const P0 = plan.P0;
  if (detail) detail.eqAll = eqAll;
  for (let k = 0; k < plan.A0; k++) {
    const bp = plan.bets[k];
    if (!bp) {
      // The checked-back pot is not split relatively: the BB makes no decision in it on this
      // street, and a relative split would cap a strong hand's share at the pot (R > 1 for value
      // hands stands for the bets they still win on later streets).
      out.cbet[k] = P0 * eqAll * plan.rCheck[rc];
      if (detail) {
        detail.resp[k] = null;
        detail.eqCall[k] = NaN;
        detail.eqCont[k] = NaN;
        detail.eqXr[k] = [];
        detail.eqXrJam[k] = [];
        detail.jamCall[k] = [];
      }
      continue;
    }
    const B = bp.B;
    const acts = bbT.act[k]!;
    let ev = 0;
    const resp = detail ? new Array<number>(bp.L).fill(0) : null;
    const dXr: (number | null)[] | null = detail ? [] : null;
    const dXrJ: (number | null)[] | null = detail ? [] : null;
    const dQ: (number | null)[] | null = detail ? [] : null;
    let eqCall = NaN;
    let contW = 0;
    let contC = 0;
    for (let ai = 0; ai < bp.L; ai++) {
      const f = acts[ai];
      let w = 0;
      let cmp = 0;
      for (let g = 0; g < Gb; g++) {
        const x = f[g];
        if (x !== 0) {
          w += x * E[off + g];
          cmp += x * C[off + g];
        }
      }
      const share = compAll > TINY ? cmp / compAll : 0;
      if (resp) resp[ai] = share;
      const kind = bp.kinds[ai];
      if (kind !== K_FOLD) {
        contW += w;
        contC += cmp;
      }
      let v: number;
      if (kind === K_FOLD) {
        v = P0;
        dXr?.push(null);
        dXrJ?.push(null);
        dQ?.push(null);
      } else if (kind === K_CALL) {
        eqCall = cmp > TINY ? w / cmp : eqAll;
        let real = eqCall * bp.rIp[rc];
        if (plan.rel.called && bp.oppBb) {
          const r = relativeShare(E, C, off, Gb, f, bp.rIp[rc], bp.oppBb);
          if (r === r) real = r;
        }
        v = B.called.pot * real - B.called.ip;
        dXr?.push(null);
        dXrJ?.push(null);
        dQ?.push(null);
      } else {
        const xp = bp.xr[ai]!;
        const X = xp.X;
        const node = out.xr[k][ai]!;
        const eqx = cmp > TINY ? w / cmp : eqAll;
        let best = -Infinity;
        let eqj: number | null = null;
        let q: number | null = null;
        for (let o = 0; o < xp.L; o++) {
          const ko = xp.kinds[o];
          let sv: number;
          if (ko === K_FOLD) sv = -X.ipIn;
          else if (ko === K_CALL) {
            let real = eqx * xp.rIp[rc];
            if (plan.rel.raised && xp.oppBb) {
              const r = relativeShare(E, C, off, Gb, f, xp.rIp[rc], xp.oppBb);
              if (r === r) real = r;
            }
            sv = X.called.pot * real - X.called.ip;
          }
          else {
            const J = X.jam!;
            const cj = bbT.callJam[k][ai];
            let qq = 0;
            let ej = eqx;
            if (cj) {
              let wj = 0;
              let cjw = 0;
              for (let g = 0; g < Gb; g++) {
                const x = cj[g];
                if (x !== 0) {
                  wj += x * E[off + g];
                  cjw += x * C[off + g];
                }
              }
              qq = cmp > TINY ? Math.min(1, cjw / cmp) : 0;
              ej = cjw > TINY ? wj / cjw : eqx;
            }
            q = qq;
            eqj = ej;
            sv = (1 - qq) * (P0 + J.bbIn) + qq * (J.called.pot * ej - J.called.ip);
          }
          node[o] = sv + X.ipIn;
          if (sv > best) best = sv;
        }
        dXr?.push(eqx);
        dXrJ?.push(eqj);
        dQ?.push(q);
        v = best;
      }
      ev += share * v;
    }
    out.cbet[k] = ev;
    if (detail) {
      detail.resp[k] = resp;
      detail.eqCall[k] = eqCall;
      detail.eqCont[k] = contC > TINY ? contW / contC : NaN;
      detail.eqXr[k] = dXr!;
      detail.eqXrJam[k] = dXrJ!;
      detail.jamCall[k] = dQ!;
    }
  }
}

/** The BB's EVs for one combo against the raiser's (bucket-averaged) strategy. */
export function evalBb(plan: Plan, row: Row, Gi: number, ipT: IpTables, out: BbOut, detail?: BbDetail): void {
  const { E, C, off, rc } = row;
  let winsAll = 0;
  let compAll = 0;
  for (let g = 0; g < Gi; g++) {
    winsAll += E[off + g];
    compAll += C[off + g];
  }
  const eqAll = compAll > TINY ? winsAll / compAll : 0;
  const P0 = plan.P0;
  if (detail) detail.eqAll = eqAll;
  for (let k = 0; k < plan.A0; k++) {
    const bp = plan.bets[k];
    if (!bp) {
      if (detail) {
        detail.eqBet[k] = NaN;
        detail.realBet[k] = NaN;
        detail.ipResp[k] = [];
        detail.eqCont[k] = [];
        detail.eqJam[k] = [];
      }
      continue;
    }
    const B = bp.B;
    // The raiser's betting range for this action; if it never takes it, its whole range.
    const beta = ipT.bet[k];
    let winsB = 0;
    let compB = 0;
    for (let g = 0; g < Gi; g++) {
      const x = beta[g];
      if (x !== 0) {
        winsB += x * E[off + g];
        compB += x * C[off + g];
      }
    }
    const fallback = compB <= TINY;
    if (fallback) {
      winsB = winsAll;
      compB = compAll;
    }
    const eqB = compB > TINY ? winsB / compB : eqAll;
    let realB = NaN;
    const evs = out.vs[k]!;
    const dResp: (number[] | null)[] | null = detail ? [] : null;
    const dCont: (number | null)[] | null = detail ? [] : null;
    const dJam: (number | null)[] | null = detail ? [] : null;
    for (let ai = 0; ai < bp.L; ai++) {
      const kind = bp.kinds[ai];
      if (kind === K_FOLD) {
        evs[ai] = 0;
      } else if (kind === K_CALL) {
        let real = eqB * bp.rBb[rc];
        if (plan.rel.called && bp.oppIp) {
          const r = relativeShare(E, C, off, Gi, fallback ? null : beta, bp.rBb[rc], bp.oppIp);
          if (r === r) real = r;
        }
        realB = real;
        evs[ai] = B.called.pot * real - B.called.bb;
      } else {
        const xp = bp.xr[ai]!;
        const X = xp.X;
        const tabs = ipT.xr[k][ai];
        let v = 0;
        let tot = 0;
        const resp = detail ? new Array<number>(xp.L).fill(0) : null;
        let eqc: number | null = null;
        let eqj: number | null = null;
        for (let o = 0; o < xp.L; o++) {
          const ko = xp.kinds[o];
          let w = 0;
          let cmp = 0;
          if (fallback || !tabs) {
            // No reach information: assume the raiser calls with its whole range.
            if (ko === K_CALL) {
              w = winsB;
              cmp = compB;
            }
          } else {
            const f = tabs[o];
            for (let g = 0; g < Gi; g++) {
              const x = f[g];
              if (x !== 0) {
                w += x * E[off + g];
                cmp += x * C[off + g];
              }
            }
          }
          const share = compB > TINY ? cmp / compB : 0;
          if (resp) resp[o] = share;
          tot += share;
          const eqo = cmp > TINY ? w / cmp : eqB;
          let sv: number;
          if (ko === K_FOLD) sv = P0 + X.ipIn;
          else if (ko === K_CALL) {
            eqc = eqo;
            let real = eqo * xp.rBb[rc];
            if (plan.rel.raised && xp.oppIp) {
              const r = relativeShare(E, C, off, Gi, fallback || !tabs ? (fallback ? null : beta) : tabs[o], xp.rBb[rc], xp.oppIp);
              if (r === r) real = r;
            }
            sv = X.called.pot * real - X.called.bb;
          } else {
            const J = X.jam!;
            eqj = eqo;
            const callJ = J.called.pot * eqo - J.called.bb;
            const foldJ = -X.bbIn;
            const jn = out.jam[k][ai]!;
            jn[0] = 0;
            jn[1] = callJ - foldJ;
            sv = Math.max(foldJ, callJ);
          }
          v += share * sv;
        }
        // The answer shares sum to 1 up to rounding; renormalise defensively.
        evs[ai] = tot > TINY ? v / tot : v;
        if (dResp && dCont && dJam) {
          dResp[ai] = resp;
          dCont[ai] = eqc;
          dJam[ai] = eqj;
        }
      }
      if (dResp && dCont && dJam && kind !== K_AGGR) {
        dResp[ai] = null;
        dCont[ai] = null;
        dJam[ai] = null;
      }
    }
    if (detail) {
      detail.eqBet[k] = eqB;
      detail.realBet[k] = realB;
      detail.ipResp[k] = dResp!;
      detail.eqCont[k] = dCont!;
      detail.eqJam[k] = dJam!;
    }
  }
}

/**
 * The responder's value of the whole tree for one combo when the bettor's root action is still to
 * come (the BB's EV of checking the turn after a flop check-check, valued in the delay tree): over
 * the bettor's averaged root actions, with card removal, the checked-through pot (P0 x equity
 * against the checking range x R) or the best answer to each bet (`best[k]`: the highest of the
 * row's evalBb EVs against bettor action k).
 * Street frame, like every responder EV here.
 */
export function respRootValue(plan: Plan, row: Row, Gi: number, ipT: IpTables, best: ArrayLike<number>): number {
  const { E, C, off, rc } = row;
  let winsAll = 0;
  let compAll = 0;
  for (let g = 0; g < Gi; g++) {
    winsAll += E[off + g];
    compAll += C[off + g];
  }
  if (compAll <= TINY) return 0;
  let v = 0;
  let winsBet = 0;
  let compBet = 0;
  for (let k = 0; k < plan.A0; k++) {
    const bp = plan.bets[k];
    if (!bp) continue;
    const beta = ipT.bet[k];
    let wk = 0;
    let ck = 0;
    for (let g = 0; g < Gi; g++) {
      const x = beta[g];
      if (x !== 0) {
        wk += x * E[off + g];
        ck += x * C[off + g];
      }
    }
    if (ck <= TINY) continue;
    v += (ck / compAll) * best[k];
    winsBet += wk;
    compBet += ck;
  }
  const compCheck = compAll - compBet;
  if (compCheck > TINY) {
    const eqCheck = Math.max(0, Math.min(1, (winsAll - winsBet) / compCheck));
    v += (compCheck / compAll) * plan.P0 * eqCheck * plan.rCheckResp[rc];
  }
  return v;
}

export const newIpDetail = (): IpDetail => ({ eqAll: 0, resp: [], eqCall: [], eqCont: [], eqXr: [], eqXrJam: [], jamCall: [] });
export const newBbDetail = (): BbDetail => ({ eqAll: 0, eqBet: [], realBet: [], ipResp: [], eqCont: [], eqJam: [] });


/**
 * In-place form of freqsFromEvs (src/strategy/grade.ts) for the bulk per-combo arrays: the same
 * rule with the same operation order, so results are identical (tests/postflop-model.test.ts
 * checks this). Writes n frequencies for evs[0..n) into out[off..off+n).
 */
export function freqsInto(evs: ArrayLike<number>, n: number, pot: number, out: Float64Array, off: number, widen = 1): void {
  let best = -Infinity;
  for (let a = 0; a < n; a++) if (evs[a] > best) best = evs[a];
  const d2 = 2 * mixDelta(pot) * widen;
  let s = 0;
  for (let a = 0; a < n; a++) {
    const w = Math.max(0, 1 - (best - evs[a]) / d2);
    out[off + a] = w;
    s += w;
  }
  for (let a = 0; a < n; a++) out[off + a] = out[off + a] / s;
}

// ---------------------------------------------------------------------------------------------
// Strategies for a whole side

export interface IpIter {
  sigma: Float64Array; // ni x A0
  cbetEv: Float64Array;
  tau: (Float64Array | null)[][]; // [bet][bb action] ni x Ax
  tauEv: (Float64Array | null)[][];
  tables: IpTables;
}

export interface BbIter {
  rho: (Float64Array | null)[]; // [bet] nb x Ab
  rhoEv: (Float64Array | null)[];
  kappa: (Float64Array | null)[][]; // [bet][bb action] nb x 2 (fold, call)
  kappaEv: (Float64Array | null)[][];
  tables: BbTables;
}

/**
 * The bettor's smoothed answers for every entry. `reach`: see evalIp. `checkValue` (per entry)
 * replaces the EV of the root check where the check leads into another tree (the turn probe tree).
 */
export function ipIterate(plan: Plan, ip: SideData, bbT: BbTables, widen = 1, reach: Float64Array | null = null, checkValue: Float64Array | null = null, reuse?: IpIter): IpIter {
  const tree = plan.tree;
  const A0 = plan.A0;
  const sigma = reuse?.sigma ?? new Float64Array(ip.n * A0);
  const cbetEv = reuse?.cbetEv ?? new Float64Array(ip.n * A0);
  const tau = reuse?.tau ?? plan.bets.map((b) => (b ? b.xr.map((x) => (x ? new Float64Array(ip.n * x.L) : null)) : []));
  const tauEv = reuse?.tauEv ?? plan.bets.map((b) => (b ? b.xr.map((x) => (x ? new Float64Array(ip.n * x.L) : null)) : []));
  const out = newIpOut(plan);
  const row: Row = { E: ip.E, C: ip.C, off: 0, rc: 0 };
  const checkIdx = tree.ipActs.findIndex((a) => a.action.kind === 'check');
  for (let i = 0; i < ip.n; i++) {
    row.off = i * ip.Gopp;
    row.rc = ip.rc[i];
    evalIp(plan, row, ip.Gopp, bbT, out, undefined, reach);
    if (checkValue && checkIdx >= 0) out.cbet[checkIdx] = checkValue[i];
    freqsInto(out.cbet, A0, tree.pot0, sigma, i * A0, widen);
    for (let a = 0; a < A0; a++) cbetEv[i * A0 + a] = out.cbet[a];
    for (let k = 0; k < A0; k++) {
      const bp = plan.bets[k];
      if (!bp) continue;
      for (let ai = 0; ai < bp.L; ai++) {
        const xp = bp.xr[ai];
        if (!xp) continue;
        const evs = out.xr[k][ai]!;
        freqsInto(evs, xp.L, xp.X.pot, tau[k][ai]!, i * xp.L, widen);
        const te = tauEv[k][ai]!;
        for (let o = 0; o < xp.L; o++) te[i * xp.L + o] = evs[o];
      }
    }
  }
  return { sigma, tau, tauEv, cbetEv, tables: ipTablesFrom(plan, ip, sigma, tau) };
}

export function ipTablesFrom(plan: Plan, ip: SideData, sigma: Float64Array, tau: (Float64Array | null)[][]): IpTables {
  const G = ip.G;
  const A0 = plan.A0;
  const bet = plan.tree.ipActs.map(() => new Float64Array(G));
  const xr: (Float64Array[] | null)[][] = plan.bets.map((b) => (b ? b.xr.map((x) => (x ? Array.from({ length: x.L }, () => new Float64Array(G)) : null)) : []));
  for (let i = 0; i < ip.n; i++) {
    const g = ip.bucket[i];
    const w = ip.w[i];
    for (let k = 0; k < A0; k++) {
      const bp = plan.bets[k];
      if (!bp) continue;
      const s = w * sigma[i * A0 + k];
      bet[k][g] += s;
      for (let ai = 0; ai < bp.L; ai++) {
        const xp = bp.xr[ai];
        if (!xp) continue;
        const t = tau[k][ai]!;
        const tab = xr[k][ai]!;
        for (let o = 0; o < xp.L; o++) tab[o][g] += s * t[i * xp.L + o];
      }
    }
  }
  const norm = (f: Float64Array) => {
    for (let g = 0; g < G; g++) f[g] = ip.bucketW[g] > 0 ? f[g] / ip.bucketW[g] : 0;
  };
  bet.forEach(norm);
  xr.forEach((r) => r.forEach((t) => t?.forEach(norm)));
  return { bet, xr };
}

export function bbIterate(plan: Plan, bb: SideData, ipT: IpTables, widen = 1, reuse?: BbIter): BbIter {
  const A0 = plan.A0;
  const rho = reuse?.rho ?? plan.bets.map((b) => (b ? new Float64Array(bb.n * b.L) : null));
  const rhoEv = reuse?.rhoEv ?? plan.bets.map((b) => (b ? new Float64Array(bb.n * b.L) : null));
  const kappa = reuse?.kappa ?? plan.bets.map((b) => (b ? b.xr.map((x) => (x && x.X.jam ? new Float64Array(bb.n * 2) : null)) : []));
  const kappaEv = reuse?.kappaEv ?? plan.bets.map((b) => (b ? b.xr.map((x) => (x && x.X.jam ? new Float64Array(bb.n * 2) : null)) : []));
  const out = newBbOut(plan);
  const row: Row = { E: bb.E, C: bb.C, off: 0, rc: 0 };
  for (let j = 0; j < bb.n; j++) {
    row.off = j * bb.Gopp;
    row.rc = bb.rc[j];
    evalBb(plan, row, bb.Gopp, ipT, out);
    for (let k = 0; k < A0; k++) {
      const bp = plan.bets[k];
      if (!bp) continue;
      const evs = out.vs[k]!;
      freqsInto(evs, bp.L, bp.B.pot, rho[k]!, j * bp.L, widen);
      const re = rhoEv[k]!;
      for (let a = 0; a < bp.L; a++) re[j * bp.L + a] = evs[a];
      for (let ai = 0; ai < bp.L; ai++) {
        const kp = kappa[k][ai];
        if (!kp) continue;
        const je = out.jam[k][ai]!;
        freqsInto(je, 2, bp.xr[ai]!.X.jam!.pot, kp, j * 2, widen);
        kappaEv[k][ai]![j * 2] = je[0];
        kappaEv[k][ai]![j * 2 + 1] = je[1];
      }
    }
  }
  return { rho, rhoEv, kappa, kappaEv, tables: bbTablesFrom(plan, bb, rho, kappa) };
}

/** Responder tables per bucket; `reach` (per entry, null = 1) makes them joint with the share that reaches the root. */
export function bbTablesFrom(plan: Plan, bb: SideData, rho: (Float64Array | null)[], kappa: (Float64Array | null)[][], reach?: Float64Array | null): BbTables {
  const G = bb.G;
  const act = plan.bets.map((b) => (b ? Array.from({ length: b.L }, () => new Float64Array(G)) : null));
  const callJam = plan.bets.map((b) => (b ? b.xr.map((x) => (x && x.X.jam ? new Float64Array(G) : null)) : []));
  for (let j = 0; j < bb.n; j++) {
    const g = bb.bucket[j];
    const w = reach ? bb.w[j] * reach[j] : bb.w[j];
    for (let k = 0; k < plan.A0; k++) {
      const bp = plan.bets[k];
      if (!bp) continue;
      const r = rho[k]!;
      const L = bp.L;
      for (let a = 0; a < L; a++) act[k]![a][g] += w * r[j * L + a];
      for (let ai = 0; ai < L; ai++) {
        const kp = kappa[k][ai];
        if (kp) callJam[k][ai]![g] += w * r[j * L + ai] * kp[j * 2 + 1];
      }
    }
  }
  const norm = (f: Float64Array) => {
    for (let g = 0; g < G; g++) f[g] = bb.bucketW[g] > 0 ? f[g] / bb.bucketW[g] : 0;
  };
  act.forEach((r) => r?.forEach(norm));
  callJam.forEach((r) => r.forEach((t) => t && norm(t)));
  return { act, callJam };
}

/** Weighted running average: pass k has weight k^power (0 = plain average, 1 = linear). */
function averageInto(avg: Float64Array, x: Float64Array, wk: number, Wk: number): void {
  const f = wk / Wk;
  for (let g = 0; g < avg.length; g++) avg[g] += (x[g] - avg[g]) * f;
}
export function avgIp(avg: IpTables, x: IpTables, wk: number, Wk: number): IpTables {
  avg.bet.forEach((f, i) => averageInto(f, x.bet[i], wk, Wk));
  avg.xr.forEach((r, i) => r.forEach((t, j) => t?.forEach((f, o) => averageInto(f, x.xr[i][j]![o], wk, Wk))));
  return avg;
}
export function avgBb(avg: BbTables, x: BbTables, wk: number, Wk: number): BbTables {
  avg.act.forEach((r, i) => r?.forEach((f, a) => averageInto(f, x.act[i]![a], wk, Wk)));
  avg.callJam.forEach((r, i) => r.forEach((f, j) => f && averageInto(f, x.callJam[i][j]!, wk, Wk)));
  return avg;
}
export const cloneIp = (x: IpTables): IpTables => ({ bet: x.bet.map((f) => f.slice()), xr: x.xr.map((r) => r.map((t) => (t ? t.map((f) => f.slice()) : null))) });
export const cloneBb = (x: BbTables): BbTables => ({ act: x.act.map((r) => (r ? r.map((f) => f.slice()) : null)), callJam: x.callJam.map((r) => r.map((f) => (f ? f.slice() : null))) });

// ---------------------------------------------------------------------------------------------
// Prior (pass 0): theory targets

export function priorIp(plan: Plan, ip: SideData, facts: BoardFacts): IpTables {
  const tree = plan.tree;
  const A0 = tree.ipActs.length;
  const sigma = new Float64Array(ip.n * A0);
  let tot = 0;
  let strong = 0;
  for (let i = 0; i < ip.n; i++) {
    tot += ip.w[i];
    if (ip.group[i] === G_VALUE || ip.group[i] === G_DRAW) strong += ip.w[i];
  }
  const rest = tot - strong;
  const q = rest > 0 ? clamp((facts.targetBet * tot - strong) / rest, 0, 1) : 0;
  const checkIdx = tree.ipActs.findIndex((a) => a.action.kind === 'check');
  for (let i = 0; i < ip.n; i++) {
    const betP = ip.group[i] === G_VALUE || ip.group[i] === G_DRAW ? 1 : q;
    tree.ipActs.forEach((a, k) => {
      if (k === checkIdx) sigma[i * A0 + k] = 1 - betP;
      else sigma[i * A0 + k] = betP * (facts.targetSizes[a.id] ?? 0);
    });
  }
  // Answers to a raise: value continues all-in (or calls), medium hands and draws call, the rest folds.
  const tau: (Float64Array | null)[][] = tree.bets.map((B) =>
    B
      ? B.xr.map((X) => {
          if (!X) return null;
          const L = X.ipActs.length;
          const t = new Float64Array(ip.n * L);
          const iF = X.ipActs.findIndex((o) => o.action.kind === 'fold');
          const iC = X.ipActs.findIndex((o) => o.action.kind === 'call');
          const iJ = X.ipActs.findIndex((o) => o.action.kind === 'allin');
          for (let i = 0; i < ip.n; i++) {
            const g = ip.group[i];
            const pick = g === G_VALUE ? (iJ >= 0 ? iJ : iC) : g === G_MEDIUM || g === G_DRAW ? iC : iF;
            t[i * L + (pick >= 0 ? pick : iF)] = 1;
          }
          return t;
        })
      : [],
  );
  return ipTablesFrom(plan, ip, sigma, tau);
}

// ---------------------------------------------------------------------------------------------
// Aggregates

export function aggIp(tree: StreetTree, ip: SideData, sigma: Float64Array): number[] {
  const A0 = tree.ipActs.length;
  const out = new Array(A0).fill(0);
  let tot = 0;
  for (let i = 0; i < ip.n; i++) {
    tot += ip.w[i];
    for (let a = 0; a < A0; a++) out[a] += ip.w[i] * sigma[i * A0 + a];
  }
  return tot > 0 ? out.map((x) => x / tot) : out;
}

export function aggRows(w: Float64Array, reach: Float64Array | null, f: Float64Array, L: number): number[] {
  const out = new Array(L).fill(0);
  let tot = 0;
  for (let i = 0; i < w.length; i++) {
    const r = w[i] * (reach ? reach[i] : 1);
    tot += r;
    for (let a = 0; a < L; a++) out[a] += r * f[i * L + a];
  }
  return tot > 0 ? out.map((x) => x / tot) : out;
}

export const maxDiff = (a: number[], b: number[]): number => a.reduce((m, x, i) => Math.max(m, Math.abs(x - b[i])), 0);

// ---------------------------------------------------------------------------------------------
// Solve

let prepCache: { key: string; len: number; prep: PreparedBoard }[] = [];
/** Prepared boards kept per board length: flops are about 2.5MB each, turns about 0.1MB. */
const PREP_KEEP: Record<number, number> = { 3: 2, 4: 12 };

/** Prepared board, kept for the last few boards of each length (so turn boards never evict the flop's). */
export function preparedFor(board: readonly Card[]): PreparedBoard {
  const key = board.join(',');
  const hit = prepCache.find((e) => e.key === key);
  if (hit) {
    if (prepCache[0] !== hit) {
      prepCache.splice(prepCache.indexOf(hit), 1);
      prepCache.unshift(hit);
    }
    return hit.prep;
  }
  const prep = prepareBoard(board);
  const len = board.length;
  const keep = PREP_KEEP[len] ?? 1;
  let same = 0;
  prepCache = [{ key, len, prep }, ...prepCache].filter((e) => e.len !== len || ++same <= keep);
  return prep;
}

export function solutionKey(opener: string, board: readonly Card[], depth: number): string {
  return `${depth}|${opener}|${board.join(',')}`;
}

/** Averaged models, final answers and oscillation flags of one tree's passes. */
export interface PassResult {
  ipAvg: IpTables;
  bbAvg: BbTables;
  ipFinal: IpIter;
  bbFinal: BbIter;
  flags: Flags;
}

/**
 * Damped fictitious play on one tree (see the header): pass k, the responder answers the bettor's
 * average strategy, then the bettor answers the responder's average. Pass 0 is the prior.
 */
export function runPasses(plan: Plan, ip: SideData, bb: SideData, facts: BoardFacts, p: PostflopParams): PassResult {
  const tree = plan.tree;
  const K = Math.max(1, Math.round(p.passes));
  const power = p.averagingPower ?? 0;
  const widen = p.passSmoothing ?? 1;
  let ipAvg: IpTables = priorIp(plan, ip, facts);
  let bbAvg: BbTables | null = null;
  let lastIp: IpIter | null = null;
  let lastBb: BbIter | null = null;
  let prevBb: BbIter | null = null;
  let prevIpAgg: number[] | null = null;
  let prevIp: IpIter | null = null;
  let oscCbet = 0;
  let W = 0;
  for (let k = 1; k <= K; k++) {
    const wk = Math.pow(k, power);
    W += wk;
    // Every combo row is overwritten. Alternate two buffers to retain the previous pass for oscillation checks.
    const bbIt: BbIter = bbIterate(plan, bb, ipAvg, widen, prevBb ?? undefined);
    bbAvg = bbAvg ? avgBb(bbAvg, bbIt.tables, wk, W) : cloneBb(bbIt.tables);
    prevBb = lastBb;
    lastBb = bbIt;
    const ipIt: IpIter = ipIterate(plan, ip, bbAvg, widen, null, null, k === K ? undefined : lastIp ?? undefined);
    ipAvg = k === 1 ? cloneIp(ipIt.tables) : avgIp(ipAvg, ipIt.tables, wk, W);
    if (k === K && prevIpAgg) oscCbet = maxDiff(aggIp(tree, ip, ipIt.sigma), prevIpAgg);
    if (k === K - 1) {
      prevIpAgg = aggIp(tree, ip, ipIt.sigma);
      prevIp = ipIt;
    }
    lastIp = ipIt;
  }
  // Final responder answers to the bettor's average strategy.
  const bbFinal = bbIterate(plan, bb, ipAvg);
  // Final bettor answers to the responder's average (the last pass already is one unless the passes used wider smoothing).
  const ipFinal = widen === 1 ? lastIp! : ipIterate(plan, ip, bbAvg!);
  const flags = oscillationFlags(tree, ip, bb, ipAvg, widen === 1 ? bbFinal : lastBb, widen === 1 ? lastBb : prevBb, lastIp, prevIp, oscCbet);
  return { ipAvg, bbAvg: bbAvg!, ipFinal, bbFinal, flags };
}

/**
 * Oscillation per node: change of the aggregates between the last two answers (the final responder
 * answer to the bettor's last average and the pass before it, when the passes are not widened).
 */
export function oscillationFlags(
  tree: StreetTree,
  ip: SideData,
  bb: SideData,
  ipAvg: IpTables,
  bbLast: BbIter | null,
  bbPrev: BbIter | null,
  lastIp: IpIter | null,
  prevIp: IpIter | null,
  oscCbet: number,
  bbReach?: Float64Array | null,
): Flags {
  const oscBb = tree.bets.map((B, k) => {
    if (!B || !bbLast || !bbPrev) return 0;
    const L = B.bbActs.length;
    return maxDiff(aggRows(bb.w, bbReach ?? null, bbLast.rho[k]!, L), aggRows(bb.w, bbReach ?? null, bbPrev.rho[k]!, L));
  });
  // Raise nodes: both answers weighted by the same reach (the bettor's average betting range), so
  // hands that switch between near-equal bet sizes do not count as oscillation.
  const oscXr = tree.bets.map((B, k) => {
    if (!B) return [];
    const reach = Float64Array.from(ip.bucket, (g) => ipAvg.bet[k][g]);
    return B.xr.map((X, ai) => (X && prevIp && lastIp ? maxDiff(aggRows(ip.w, reach, lastIp.tau[k][ai]!, X.ipActs.length), aggRows(ip.w, reach, prevIp.tau[k][ai]!, X.ipActs.length)) : 0));
  });
  return { oscCbet, oscBb, oscXr };
}

/** Node arrays of a tree from its final answers. */
export function treeArrays(tree: StreetTree, ipFinal: IpIter, bbFinal: BbIter): Pick<TreeSolution, 'cbet' | 'bbVs' | 'ipVsXr' | 'bbVsJam'> {
  return {
    cbet: { acts: tree.ipActs, ev: ipFinal.cbetEv, freq: ipFinal.sigma },
    bbVs: tree.bets.map((B, k) => (B ? { acts: B.bbActs, ev: bbFinal.rhoEv[k]!, freq: bbFinal.rho[k]! } : null)),
    ipVsXr: tree.bets.map((B, k) => (B ? B.xr.map((X, ai) => (X ? { acts: X.ipActs, ev: ipFinal.tauEv[k][ai]!, freq: ipFinal.tau[k][ai]! } : null)) : [])),
    bbVsJam: tree.bets.map((B, k) =>
      B ? B.xr.map((X, ai) => (X && X.jam ? { acts: X.jam.bbActs, ev: bbFinal.kappaEv[k][ai]!, freq: bbFinal.kappa[k][ai]! } : null)) : [],
    ),
  };
}

/** Solve the flop for one matchup: all three nodes, every size. Deterministic. */
export function solveFlop(opener: RfiSeat, board: Card[], depth = 30, p: PostflopParams = DEFAULT_PARAMS): FlopSolution {
  if (board.length !== 3) throw new Error('solveFlop needs a 3-card flop');
  const timings: Record<string, number> = {};
  const t0 = now();
  const tree = buildStreetTree(depth, opener, board);
  const prep = preparedFor(board);
  timings.prepare = now() - t0;
  const { ip, bb } = buildSides(opener, openingRange(opener), bbCallingRange(opener), board, prep, p, timings);
  const facts = boardFacts(tree, ip, bb, prep, p);
  const t1 = now();
  const plan = makePlan(tree, p, { ip, bb });
  const r = runPasses(plan, ip, bb, facts, p);
  timings.passes = now() - t1;
  const sol: FlopSolution = {
    key: solutionKey(opener, board, depth),
    opener,
    board: [...board],
    tree,
    ip,
    bb,
    facts,
    plan,
    strengthNow: prep.strengthNow.slice(),
    bbModel: r.bbAvg,
    ipModel: r.ipAvg,
    ...treeArrays(tree, r.ipFinal, r.bbFinal),
    flags: r.flags,
    params: p,
    respReach: null,
    checkInto: null,
    timings,
  };
  timings.total = now() - t0;
  return sol;
}

// ---------------------------------------------------------------------------------------------
// Hands outside a side's range (rare): exact row against the opponent's buckets on demand.

export interface ExtraRow extends Row {
  group: number;
  eqAll: number;
  pct: number;
  hc: HandClass;
}

export function extraRow(sol: TreeSolution, side: 'ip' | 'bb', combo: number): ExtraRow {
  const me = sol[side];
  const opp = side === 'ip' ? sol.bb : sol.ip;
  const prep = preparedFor(sol.board);
  const G = opp.G;
  const E = new Float64Array(G);
  const C = new Float64Array(G);
  const [h1, h2] = COMBO_CARDS[combo];
  const share = (c: number) => {
    const [a, b] = COMBO_CARDS[c];
    return a === h1 || a === h2 || b === h1 || b === h2;
  };
  for (let j = 0; j < opp.n; j++) if (!share(opp.combo[j])) C[opp.bucket[j]] += opp.w[j];
  const { order, runoutCount, rowLength } = prep;
  for (let r = 0; r < runoutCount; r++) {
    const base = r * rowLength;
    let p = -1;
    for (let k = 0; k < rowLength; k++) if ((order[base + k] & 0x07ff) === combo) p = k;
    if (p < 0) continue; // the runout uses a hero card
    let gs = p;
    while ((order[base + gs] & 0x8000) === 0) gs--;
    let ge = p + 1;
    while (ge < rowLength && (order[base + ge] & 0x8000) === 0) ge++;
    for (let k = 0; k < ge; k++) {
      const c = order[base + k] & 0x07ff;
      const j = opp.loc[c];
      if (j < 0 || share(c)) continue;
      E[opp.bucket[j]] += opp.w[j] * (k < gs ? 1 : 0.5);
    }
  }
  for (let g = 0; g < G; g++) E[g] /= prep.runoutsPerPair;
  let e = 0;
  let c = 0;
  for (let g = 0; g < G; g++) {
    e += E[g];
    c += C[g];
  }
  const eqAll = c > 0 ? e / c : 0;
  // Percentile against the side's own equity distribution.
  let below = 0;
  let tot = 0;
  for (let i = 0; i < me.n; i++) {
    tot += me.w[i];
    if (me.eq[i] < eqAll) below += me.w[i];
    else if (me.eq[i] === eqAll) below += me.w[i] / 2;
  }
  const pct = tot > 0 ? below / tot : 0;
  const hc = classifyHand(COMBO_CARDS[combo], sol.board);
  const group = groupOf(sol.params, hc, pct, eqAll);
  return { E, C, off: 0, rc: rClassOf(group, weakDrawOf(hc, sol.params.groups.drawMinOuts)), group, eqAll, pct, hc };
}
