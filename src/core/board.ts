import { type Card, makeCard, rankOf, suitOf } from './cards';
import { type Rng, pickWeighted, randInt } from './rng';

/*
 * Board texture: flop features, canonical flops, flop board types and turn tags.
 * Pure rank/suit logic; nothing here knows about ranges or equity.
 */

// ---------------------------------------------------------------------------
// Rank-mask helpers (13-bit masks, bit r = rank r present)
// ---------------------------------------------------------------------------

const ACE = 12;
const TEN = 8;
const WHEEL_MASK = (1 << ACE) | 0b1111;

/**
 * The ten five-rank straight windows, lowest first: A2345 (wheel), 23456, ..., TJQKA.
 * WINDOW_HIGH[w] is the top rank of the straight made by window w.
 */
export const STRAIGHT_WINDOWS: readonly number[] = [WHEEL_MASK, ...Array.from({ length: 9 }, (_, i) => 0x1f << i)];
export const WINDOW_HIGH: readonly number[] = [3, ...Array.from({ length: 9 }, (_, i) => i + 4)];

const POPCOUNT = (() => {
  const t = new Uint8Array(1 << 13);
  for (let m = 1; m < t.length; m++) t[m] = t[m >> 1] + (m & 1);
  return t;
})();
export const popcount13 = (mask: number): number => POPCOUNT[mask & 0x1fff];

/** Highest straight (top rank) contained in a rank mask, or -1. Lookup table over all 8192 masks. */
const STRAIGHT_HIGH = (() => {
  const t = new Int8Array(1 << 13).fill(-1);
  for (let m = 0; m < t.length; m++) {
    for (let w = 9; w >= 0; w--) {
      const win = STRAIGHT_WINDOWS[w];
      if ((m & win) === win) {
        t[m] = WINDOW_HIGH[w];
        break;
      }
    }
  }
  return t;
})();
export const straightHighOfMask = (mask: number): number => STRAIGHT_HIGH[mask & 0x1fff];

/** Rank mask of a list of cards. */
export function rankMaskOf(cards: readonly Card[]): number {
  let m = 0;
  for (const c of cards) m |= 1 << rankOf(c);
  return m;
}

/**
 * Number of different straights that two hole cards can make on this board
 * (windows holding at least 3 distinct board ranks). 0 = no straight possible yet.
 */
export function straightsPossible(boardMask: number): number {
  let n = 0;
  for (const w of STRAIGHT_WINDOWS) if (POPCOUNT[boardMask & w] >= 3) n++;
  return n;
}

/** Top rank of the best straight two hole cards can make on this board, or -1. */
export function nutStraightHigh(boardMask: number): number {
  for (let w = 9; w >= 0; w--) if (POPCOUNT[boardMask & STRAIGHT_WINDOWS[w]] >= 3) return WINDOW_HIGH[w];
  return -1;
}

/** True if a single hole card can complete a straight (four ranks of one window on board). */
export function oneCardStraightPossible(boardMask: number): boolean {
  for (const w of STRAIGHT_WINDOWS) if (POPCOUNT[boardMask & w] >= 4) return true;
  return false;
}

/**
 * How many unpaired hole-rank pairs (out of 78) hold an 8-out straight draw (open-ender or
 * double gutshot) on this board without already having a straight. A direct measure of how
 * "drawy" a board is for straights.
 */
export function straightDrawPairs(boardMask: number): number {
  let n = 0;
  const boardStraight = straightHighOfMask(boardMask);
  for (let a = 1; a < 13; a++) {
    for (let b = 0; b < a; b++) {
      const m = boardMask | (1 << a) | (1 << b);
      if (m === boardMask) continue;
      if (STRAIGHT_HIGH[m] >= 0) continue; // already a straight
      let outRanks = 0;
      for (let r = 0; r < 13; r++) {
        if (m & (1 << r)) continue;
        const h = STRAIGHT_HIGH[m | (1 << r)];
        if (h >= 0 && h > Math.max(boardStraight, STRAIGHT_HIGH[boardMask | (1 << r)])) outRanks++;
      }
      if (outRanks >= 2) n++;
    }
  }
  return n;
}

// ---------------------------------------------------------------------------
// Flop features
// ---------------------------------------------------------------------------

export type SuitPattern = 'rainbow' | 'twotone' | 'monotone';
export type Texture = 'static' | 'dynamic';

export interface FlopFeatures {
  /** Ranks sorted high to low (with duplicates on paired boards). */
  ranks: [number, number, number];
  highCard: number;
  suitPattern: SuitPattern;
  /** Exactly two cards share a rank. */
  paired: boolean;
  /** All three cards share a rank. */
  trips: boolean;
  /** Number of distinct straights two hole cards can make (0..3). */
  straightsPossible: number;
  /** Rank gaps between neighbouring distinct ranks, high to low (e.g. K72 -> [5, 4]). */
  gaps: number[];
  /** Unpaired hole-rank pairs that hold an open-ender or double gutshot. */
  straightDrawPairs: number;
  /** Cards ten or higher. */
  broadwayCount: number;
  /** Cards that make wheel straights: A, 2, 3, 4, 5. */
  wheelCount: number;
  /**
   * Dynamic = the turn often changes who has the best hand (flush draws possible, a straight
   * already possible or many open-enders). Static = most turns are blanks.
   */
  texture: Texture;
}

function suitPatternOf(cards: readonly Card[]): SuitPattern {
  const a = suitOf(cards[0]);
  const b = suitOf(cards[1]);
  const c = suitOf(cards[2]);
  if (a === b && b === c) return 'monotone';
  if (a === b || b === c || a === c) return 'twotone';
  return 'rainbow';
}

export function flopFeatures(cards: readonly Card[]): FlopFeatures {
  if (cards.length !== 3) throw new Error('flopFeatures needs exactly 3 cards');
  const ranks = cards.map(rankOf).sort((x, y) => y - x) as [number, number, number];
  const mask = rankMaskOf(cards);
  const distinct = [...new Set(ranks)];
  const gaps: number[] = [];
  for (let i = 1; i < distinct.length; i++) gaps.push(distinct[i - 1] - distinct[i]);
  const suitPattern = suitPatternOf(cards);
  const sp = straightsPossible(mask);
  const sdp = straightDrawPairs(mask);
  return {
    ranks,
    highCard: ranks[0],
    suitPattern,
    paired: distinct.length === 2,
    trips: distinct.length === 1,
    straightsPossible: sp,
    gaps,
    straightDrawPairs: sdp,
    broadwayCount: ranks.filter((r) => r >= TEN).length,
    wheelCount: ranks.filter((r) => r === ACE || r <= 3).length,
    texture: suitPattern !== 'rainbow' || sp > 0 || sdp >= 6 ? 'dynamic' : 'static',
  };
}

// ---------------------------------------------------------------------------
// Board types (learning units). Order = display order; ids are stable keys for stats.
// ---------------------------------------------------------------------------

export const BOARD_TYPE_IDS = [
  'ace_high_rainbow',
  'ace_high_twotone',
  'ace_wheel',
  'king_high_rainbow',
  'king_high_twotone',
  'queen_high_rainbow',
  'queen_high_twotone',
  'jack_ten_high_rainbow',
  'jack_ten_high_twotone',
  'middle_gapped_rainbow',
  'middle_gapped_twotone',
  'three_broadway',
  'high_connected',
  'middle_connected_rainbow',
  'middle_connected_twotone',
  'low_connected',
  'paired_high',
  'paired_middle',
  'paired_low',
  'monotone_high',
  'monotone_low',
  'trips',
] as const;

export type BoardTypeId = (typeof BOARD_TYPE_IDS)[number];

const QUEEN = 10;
const KING = 11;
const SEVEN = 5;
const FIVE = 3;

/**
 * Board type of a flop. Precedence: trips, monotone, paired, ace with two wheel cards, then
 * unpaired boards by "is a straight already possible?" (three broadway cards / Q+ high /
 * J-7 high / 6-low) and otherwise by high card, split by rainbow vs two-tone.
 */
export function classifyFlop(cards: readonly Card[]): BoardTypeId {
  if (cards.length !== 3) throw new Error('classifyFlop needs exactly 3 cards');
  let r0 = rankOf(cards[0]);
  let r1 = rankOf(cards[1]);
  let r2 = rankOf(cards[2]);
  // sort descending
  if (r0 < r1) [r0, r1] = [r1, r0];
  if (r1 < r2) [r1, r2] = [r2, r1];
  if (r0 < r1) [r0, r1] = [r1, r0];

  if (r0 === r2) return 'trips';
  const pattern = suitPatternOf(cards);
  if (pattern === 'monotone') return r0 >= QUEEN ? 'monotone_high' : 'monotone_low';
  if (r0 === r1 || r1 === r2) {
    if (r0 >= KING) return 'paired_high'; // an ace or king on board (pair or kicker)
    if (r0 >= TEN) return 'paired_middle';
    return 'paired_low';
  }
  const two = pattern === 'twotone';
  if (r0 === ACE && r1 <= FIVE) return 'ace_wheel';
  const mask = (1 << r0) | (1 << r1) | (1 << r2);
  if (straightsPossible(mask) > 0) {
    if (r2 >= TEN) return 'three_broadway'; // A-K-Q down to Q-J-T: every card ten or higher
    if (r0 >= QUEEN) return 'high_connected';
    if (r0 >= SEVEN) return two ? 'middle_connected_twotone' : 'middle_connected_rainbow';
    return 'low_connected';
  }
  if (r0 === ACE) return two ? 'ace_high_twotone' : 'ace_high_rainbow';
  if (r0 === KING) return two ? 'king_high_twotone' : 'king_high_rainbow';
  if (r0 === QUEEN) return two ? 'queen_high_twotone' : 'queen_high_rainbow';
  if (r0 >= TEN) return two ? 'jack_ten_high_twotone' : 'jack_ten_high_rainbow';
  if (r0 >= SEVEN) return two ? 'middle_gapped_twotone' : 'middle_gapped_rainbow';
  return 'low_connected'; // unreachable: every unpaired 6-high board can make a straight
}

// ---------------------------------------------------------------------------
// Canonical flops (suit isomorphism)
// ---------------------------------------------------------------------------

/** All 24 permutations of the four suits. SUIT_PERMS[p][s] = new suit of suit s. */
export const SUIT_PERMS: readonly (readonly number[])[] = (() => {
  const out: number[][] = [];
  for (let a = 0; a < 4; a++)
    for (let b = 0; b < 4; b++)
      for (let c = 0; c < 4; c++)
        for (let d = 0; d < 4; d++)
          if (new Set([a, b, c, d]).size === 4) out.push([a, b, c, d]);
  return out;
})();

/** A card after a suit permutation (SUIT_PERMS entry). */
export const applyPerm = (c: Card, perm: readonly number[]): Card => makeCard(rankOf(c), perm[suitOf(c)]);

/** PERM_MAP[p * 52 + card] = card after suit permutation p. */
const PERM_MAP = (() => {
  const t = new Uint8Array(24 * 52);
  SUIT_PERMS.forEach((perm, p) => {
    for (let c = 0; c < 52; c++) t[p * 52 + c] = applyPerm(c, perm);
  });
  return t;
})();

/** Integer key of three cards sorted high to low (card ids descending). */
const key3 = (a: Card, b: Card, c: Card): number => {
  let x = a;
  let y = b;
  let z = c;
  if (x < y) [x, y] = [y, x];
  if (y < z) [y, z] = [z, y];
  if (x < y) [x, y] = [y, x];
  return (x * 52 + y) * 52 + z;
};

const keyToCards = (k: number): [Card, Card, Card] => [Math.floor(k / 2704), Math.floor(k / 52) % 52, k % 52];

/**
 * Canonical form of a flop under suit relabelling: cards sorted high to low, with the suit
 * relabelling that gives the largest card ids (so the top card is a spade, e.g. "As7h2d").
 * Two flops are strategically identical exactly when their canonical forms are equal.
 */
export function canonicalFlop(cards: readonly Card[]): [Card, Card, Card] {
  return keyToCards(canonicalFlopKey(cards));
}

/** Numeric id of the canonical flop (handy as a map key). */
export function canonicalFlopKey(cards: readonly Card[]): number {
  const a = cards[0];
  const b = cards[1];
  const c = cards[2];
  let best = -1;
  for (let p = 0; p < 24 * 52; p += 52) {
    const k = key3(PERM_MAP[p + a], PERM_MAP[p + b], PERM_MAP[p + c]);
    if (k > best) best = k;
  }
  return best;
}

export interface CanonicalFlop {
  /** Representative cards, high to low. */
  cards: [Card, Card, Card];
  key: number;
  /** Number of raw flops (out of 22100) this canonical flop stands for. */
  weight: number;
  type: BoardTypeId;
}

let canonicalCache: CanonicalFlop[] | null = null;

/**
 * All 1755 strategically distinct flops, each with its raw-flop weight (weights sum to 22100). Built once.
 * Every flop can be relabelled so its suits appear in the order 0, then 0-1, then 0-2, so it is
 * enough to try those suit patterns for each rank triple; the weight is the size of the orbit
 * under the 24 suit permutations.
 */
export function allCanonicalFlops(): readonly CanonicalFlop[] {
  if (canonicalCache) return canonicalCache;
  const seen = new Set<number>();
  const out: CanonicalFlop[] = [];
  const orbit = new Set<number>();
  for (let r1 = 12; r1 >= 0; r1--)
    for (let r2 = r1; r2 >= 0; r2--)
      for (let r3 = r2; r3 >= 0; r3--)
        for (let s2 = 0; s2 < 2; s2++)
          for (let s3 = 0; s3 < 3; s3++) {
            const a = makeCard(r1, 0);
            const b = makeCard(r2, s2);
            const c = makeCard(r3, s3);
            if (a === b || b === c || a === c) continue;
            const key = canonicalFlopKey([a, b, c]);
            if (seen.has(key)) continue;
            seen.add(key);
            orbit.clear();
            for (let p = 0; p < 24 * 52; p += 52) orbit.add(key3(PERM_MAP[p + a], PERM_MAP[p + b], PERM_MAP[p + c]));
            const cards = keyToCards(key);
            out.push({ cards, key, weight: orbit.size, type: classifyFlop(cards) });
          }
  out.sort((x, y) => y.key - x.key);
  canonicalCache = out;
  return out;
}

/**
 * All 1755 canonical flops (built at import, about 1 ms). Sorted by key, highest first
 * (AAA first, 432 last).
 */
export const ALL_CANONICAL_FLOPS: readonly CanonicalFlop[] = allCanonicalFlops();

let byTypeCache: Map<BoardTypeId, CanonicalFlop[]> | null = null;

/** Canonical flops of one board type. */
export function canonicalFlopsOfType(type: BoardTypeId): readonly CanonicalFlop[] {
  if (!byTypeCache) {
    byTypeCache = new Map(BOARD_TYPE_IDS.map((t) => [t, [] as CanonicalFlop[]]));
    for (const f of allCanonicalFlops()) byTypeCache.get(f.type)!.push(f);
  }
  return byTypeCache.get(type)!;
}

/** Raw-flop frequency of each board type (sums to 1). */
export function boardTypeFrequencies(): Record<BoardTypeId, number> {
  const out = Object.fromEntries(BOARD_TYPE_IDS.map((t) => [t, 0])) as Record<BoardTypeId, number>;
  for (const f of allCanonicalFlops()) out[f.type] += f.weight / 22100;
  return out;
}

/**
 * A uniformly random raw flop among those represented by `canon`: applies a random suit
 * permutation (each raw flop of the class is hit by the same number of permutations).
 * Dead cards (e.g. the hero's hand) are avoided; returns null if every version uses a dead card.
 */
export function randomRawFlopOfCanonical(
  canon: readonly Card[],
  rng: Rng,
  dead: readonly Card[] = [],
): [Card, Card, Card] | null {
  return samplePermutation(canon, rng, dead, false);
}

function samplePermutation(canon: readonly Card[], rng: Rng, dead: readonly Card[], weightByLive: boolean): [Card, Card, Card] | null {
  if (dead.length === 0) {
    const p = SUIT_PERMS[randInt(rng, 24)];
    return [applyPerm(canon[0], p), applyPerm(canon[1], p), applyPerm(canon[2], p)];
  }
  const ok: [Card, Card, Card][] = [];
  for (const p of SUIT_PERMS) {
    const f: [Card, Card, Card] = [applyPerm(canon[0], p), applyPerm(canon[1], p), applyPerm(canon[2], p)];
    if (!f.some((c) => dead.includes(c))) ok.push(f);
  }
  if (!ok.length) return null;
  const selected = ok[randInt(rng, ok.length)];
  // Rejection sampling keeps raw flops uniform when choosing across canonical classes.
  return weightByLive && rng() * SUIT_PERMS.length >= ok.length ? null : selected;
}

/** A canonical flop picked with its natural frequency (weight / 22100). */
export function randomCanonicalFlop(rng: Rng, type?: BoardTypeId): CanonicalFlop {
  const list = type ? canonicalFlopsOfType(type) : allCanonicalFlops();
  return list[pickWeighted(rng, list.map((f) => f.weight))];
}

/**
 * Deal a raw flop with its natural probability, optionally restricted to one board type and
 * avoiding dead cards. Without a type this is the same as dealing 3 random cards.
 */
export function randomFlop(rng: Rng, type?: BoardTypeId, dead: readonly Card[] = []): [Card, Card, Card] {
  for (let tries = 0; tries < 1000; tries++) {
    const canon = randomCanonicalFlop(rng, type);
    const f = samplePermutation(canon.cards, rng, dead, true);
    if (f) return f;
  }
  throw new Error('randomFlop: could not deal a flop around the dead cards');
}

// ---------------------------------------------------------------------------
// Turn
// ---------------------------------------------------------------------------

export type TurnTag =
  | 'blank'
  | 'overcard'
  | 'ace'
  | 'broadway'
  | 'board_pair'
  | 'flush_completes'
  | 'four_flush'
  | 'flush_draw_appears'
  | 'straight_completes'
  | 'four_straight'
  | 'straight_draw_heavy'
  | 'low_card';

export interface TurnInfo {
  tags: TurnTag[];
  /** Which flop card the turn paired, by rank position on the flop. */
  pairs?: 'top' | 'middle' | 'bottom';
}

export interface TurnBoardFeatures {
  highCard: number;
  /** Largest number of cards of one suit (1..4). */
  maxSuitCount: number;
  flushPossible: boolean; // three of a suit: two-card flushes
  fourFlush: boolean; // four of a suit: one-card flushes
  /** Number of suits with exactly two cards (live flush draws for the river). */
  flushDraws: number;
  paired: boolean;
  twoPair: boolean;
  trips: boolean;
  straightsPossible: number;
  fourStraight: boolean; // one hole card can make a straight
  straightDrawPairs: number;
  broadwayCount: number;
}

export function turnBoardFeatures(board: readonly Card[]): TurnBoardFeatures {
  if (board.length !== 4) throw new Error('turnBoardFeatures needs 4 cards');
  const suitCount = [0, 0, 0, 0];
  const rankCount = new Array<number>(13).fill(0);
  let high = 0;
  for (const c of board) {
    suitCount[suitOf(c)]++;
    rankCount[rankOf(c)]++;
    if (rankOf(c) > high) high = rankOf(c);
  }
  const maxSuit = Math.max(...suitCount);
  const pairs = rankCount.filter((n) => n === 2).length;
  const mask = rankMaskOf(board);
  return {
    highCard: high,
    maxSuitCount: maxSuit,
    flushPossible: maxSuit >= 3,
    fourFlush: maxSuit >= 4,
    flushDraws: suitCount.filter((n) => n === 2).length,
    paired: pairs > 0 || rankCount.some((n) => n >= 3),
    twoPair: pairs === 2,
    trips: rankCount.some((n) => n >= 3),
    straightsPossible: straightsPossible(mask),
    fourStraight: oneCardStraightPossible(mask),
    straightDrawPairs: straightDrawPairs(mask),
    broadwayCount: board.filter((c) => rankOf(c) >= TEN).length,
  };
}

/** Rough threshold for "many open-enders now": see straightDrawPairs. */
const DRAW_HEAVY_PAIRS = 6;

/** Describe what the turn card changes. Tags can combine, e.g. ['overcard', 'ace', 'flush_completes']. */
export function classifyTurn(flop: readonly Card[], turn: Card): TurnInfo {
  if (flop.length !== 3) throw new Error('classifyTurn needs a 3-card flop');
  const tags: TurnTag[] = [];
  const tr = rankOf(turn);
  const ts = suitOf(turn);
  const flopRanks = flop.map(rankOf);
  const top = Math.max(...flopRanks);
  let pairs: TurnInfo['pairs'];

  const pairsFlop = flopRanks.includes(tr);
  if (pairsFlop) {
    tags.push('board_pair');
    const distinct = [...new Set(flopRanks)].sort((a, b) => b - a);
    const idx = distinct.indexOf(tr);
    pairs = idx === 0 ? 'top' : idx === distinct.length - 1 ? 'bottom' : 'middle';
  } else {
    if (tr > top) tags.push('overcard');
    if (tr === ACE) tags.push('ace');
    if (tr >= TEN) tags.push('broadway');
  }

  const flopSuit = flop.filter((c) => suitOf(c) === ts).length;
  if (flopSuit === 2) tags.push('flush_completes');
  if (flopSuit === 3) tags.push('four_flush');
  if (flopSuit === 1 && suitPatternOf(flop) === 'rainbow') tags.push('flush_draw_appears');

  const flopMask = rankMaskOf(flop);
  const turnMask = flopMask | (1 << tr);
  let newStraight = false;
  for (const w of STRAIGHT_WINDOWS)
    if (POPCOUNT[turnMask & w] >= 3 && POPCOUNT[flopMask & w] < 3) newStraight = true;
  if (newStraight) tags.push('straight_completes');
  if (oneCardStraightPossible(turnMask) && !oneCardStraightPossible(flopMask)) tags.push('four_straight');
  const sdpTurn = straightDrawPairs(turnMask);
  if (!pairsFlop && sdpTurn >= DRAW_HEAVY_PAIRS && sdpTurn > straightDrawPairs(flopMask)) tags.push('straight_draw_heavy');

  if (tr <= SEVEN && !pairsFlop) tags.push('low_card');

  const changes: TurnTag[] = ['overcard', 'board_pair', 'flush_completes', 'four_flush', 'straight_completes', 'four_straight', 'straight_draw_heavy'];
  if (!tags.some((t) => changes.includes(t))) tags.unshift('blank');
  return pairs ? { tags, pairs } : { tags };
}

/** Short names for UI and explanations. */
export const TURN_TAG_NAMES: Record<TurnTag, string> = {
  blank: 'blank',
  overcard: 'overcard',
  ace: 'ace',
  broadway: 'broadway card',
  board_pair: 'board pairs',
  flush_completes: 'flush completes',
  four_flush: 'four to a flush',
  flush_draw_appears: 'flush draw appears',
  straight_completes: 'straight completes',
  four_straight: 'four to a straight',
  straight_draw_heavy: 'many straight draws',
  low_card: 'low card',
};
