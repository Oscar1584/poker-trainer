import type { Card } from './cards';

/**
 * Hand evaluator for 5, 6 and 7 cards.
 *
 * The result is a dense strength 1..7462 where higher is better: one value per equivalence class
 * of five-card poker hands (7-2 high = 1, royal flush = 7462). Two hands tie exactly when their
 * strengths are equal, so equity code can bucket or sort by strength.
 *
 * Method: cards are folded into four 13-bit rank masks ("layers"): ranks held at least once,
 * twice, three times and four times. Suit counts are kept in four 4-bit fields of one integer, so
 * a flush is detected without arrays. Every category is then scored from the layers with a few
 * bit operations and some 8192-entry tables built at module load (about 60 KB, under 2 ms).
 */

export type HandCategory =
  | 'high'
  | 'pair'
  | 'two_pair'
  | 'trips'
  | 'straight'
  | 'flush'
  | 'full_house'
  | 'quads'
  | 'straight_flush';

/** Number of distinct five-card hand classes. */
export const NUM_STRENGTHS = 7462;

// First strength of each category (worst hand of that category).
const HIGH_BASE = 1; // 1277 classes
const PAIR_BASE = 1278; // 13 pair ranks x C(12,3) kickers = 2860
const TWO_PAIR_BASE = 4138; // C(13,2) pairs x 11 kickers = 858
const TRIPS_BASE = 4996; // 13 x C(12,2) = 858
const STRAIGHT_BASE = 5854; // 10
const FLUSH_BASE = 5864; // 1277
const FULL_HOUSE_BASE = 7141; // 13 x 12 = 156
const QUADS_BASE = 7297; // 13 x 12 = 156
const STRAIGHT_FLUSH_BASE = 7453; // 10

/** Lowest strength of each category, in category order (index 0 = high card). */
export const CATEGORY_BASES: readonly number[] = [
  HIGH_BASE,
  PAIR_BASE,
  TWO_PAIR_BASE,
  TRIPS_BASE,
  STRAIGHT_BASE,
  FLUSH_BASE,
  FULL_HOUSE_BASE,
  QUADS_BASE,
  STRAIGHT_FLUSH_BASE,
];

export const CATEGORIES: readonly HandCategory[] = [
  'high',
  'pair',
  'two_pair',
  'trips',
  'straight',
  'flush',
  'full_house',
  'quads',
  'straight_flush',
];

/** Category index 0 (high card) .. 8 (straight flush) of a strength. */
export function categoryIndex(strength: number): number {
  let i = 8;
  while (i > 0 && strength < CATEGORY_BASES[i]) i--;
  return i;
}

/** Category of a strength, e.g. 'two_pair'. */
export const handCategory = (strength: number): HandCategory => CATEGORIES[categoryIndex(strength)];

// ---------------------------------------------------------------------------------------------
// Tables (indexed by a 13-bit rank mask, bit r = rank r, deuce = bit 0)

const POP = new Uint8Array(8192);
/** Top rank of the best straight inside the mask (3 = five-high wheel), or -1. */
const STRAIGHT = new Int8Array(8192);
/** Strength when no rank is paired: straight or high card from the top five ranks. */
const NO_PAIR = new Uint16Array(8192);
/** Strength of a flush whose suit holds exactly these ranks (straight flush included). */
const FLUSH = new Uint16Array(8192);
/** Colex rank of the top 2 / top 3 set bits: orders kicker sets from worst to best. */
const KICK2 = new Uint16Array(8192);
const KICK3 = new Uint16Array(8192);

const top = (m: number): number => 31 - Math.clz32(m);
const choose = (n: number, k: number): number => {
  if (n < k) return 0;
  let r = 1;
  for (let i = 0; i < k; i++) r = (r * (n - i)) / (i + 1);
  return r;
};
/** Keep only the highest k set bits. */
const keepTop = (m: number, k: number): number => {
  let out = 0;
  for (let i = 0; i < k && m; i++) {
    const b = 1 << top(m);
    out |= b;
    m ^= b;
  }
  return out;
};

(function buildTables() {
  for (let m = 1; m < 8192; m++) POP[m] = POP[m & (m - 1)] + 1;
  const WHEEL = (1 << 12) | 0b1111;
  for (let m = 0; m < 8192; m++) {
    let st = -1;
    for (let t = 12; t >= 4; t--) {
      const s = 0b11111 << (t - 4);
      if ((m & s) === s) {
        st = t;
        break;
      }
    }
    if (st < 0 && (m & WHEEL) === WHEEL) st = 3;
    STRAIGHT[m] = st;
  }
  // Ordinal of each non-straight five-rank set, in increasing numeric (= strength) order.
  const ord5 = new Int16Array(8192).fill(-1);
  let n = 0;
  for (let m = 0; m < 8192; m++) if (POP[m] === 5 && STRAIGHT[m] < 0) ord5[m] = n++;
  for (let m = 0; m < 8192; m++) {
    const top3 = keepTop(m, 3);
    const top2 = keepTop(m, 2);
    let k3 = 0;
    for (let i = 0, x = top3; x; i++) {
      const b = x & -x;
      k3 += choose(top(b), i + 1);
      x ^= b;
    }
    let k2 = 0;
    for (let i = 0, x = top2; x; i++) {
      const b = x & -x;
      k2 += choose(top(b), i + 1);
      x ^= b;
    }
    KICK3[m] = k3;
    KICK2[m] = k2;
    if (POP[m] < 5) continue;
    const st = STRAIGHT[m];
    const hi = ord5[keepTop(m, 5)];
    NO_PAIR[m] = st >= 0 ? STRAIGHT_BASE + st - 3 : HIGH_BASE + hi;
    FLUSH[m] = st >= 0 ? STRAIGHT_FLUSH_BASE + st - 3 : FLUSH_BASE + hi;
  }
})();

/** Remove (empty) bit p from m, shifting higher bits down: maps 13 ranks to the 12 others. */
const squeeze = (m: number, p: number): number => {
  const low = (1 << p) - 1;
  return (m & low) | ((m >> 1) & ~low);
};

/**
 * Strength of a hand with no flush, from its rank layers.
 * a: ranks held, p2: ranks held at least twice, p3: three times, p4: four times.
 * Needs at least five cards in total.
 */
export function evalLayers(a: number, p2: number, p3: number, p4: number): number {
  if (p2 === 0) return NO_PAIR[a];
  if (p4 !== 0) {
    const q = top(p4);
    const k = top(a ^ (1 << q));
    return QUADS_BASE + q * 12 + (k > q ? k - 1 : k);
  }
  if (p3 !== 0) {
    const t = top(p3);
    const rest = p2 ^ (1 << t); // a second trips counts as the pair
    if (rest !== 0) {
      const pr = top(rest);
      return FULL_HOUSE_BASE + t * 12 + (pr > t ? pr - 1 : pr);
    }
    const st = STRAIGHT[a];
    if (st >= 0) return STRAIGHT_BASE + st - 3;
    return TRIPS_BASE + t * 66 + KICK2[squeeze(a ^ (1 << t), t)];
  }
  const st = STRAIGHT[a];
  if (st >= 0) return STRAIGHT_BASE + st - 3;
  const hi = top(p2);
  const rem = p2 ^ (1 << hi);
  if (rem !== 0) {
    // Two pair: the best two pairs; a third pair can only play as the kicker.
    const lo = top(rem);
    const k = top(a ^ (1 << hi) ^ (1 << lo));
    const kc = k - (k > lo ? 1 : 0) - (k > hi ? 1 : 0);
    return TWO_PAIR_BASE + ((hi * (hi - 1)) / 2 + lo) * 11 + kc;
  }
  return PAIR_BASE + hi * 220 + KICK3[squeeze(a ^ (1 << hi), hi)];
}

/** Strength of a flush suit's rank mask if it holds 5+ ranks (else 0). */
export const flushStrength = (suitMask: number): number => (POP[suitMask] >= 5 ? FLUSH[suitMask] : 0);

/** Rank mask of the cards of one suit. */
function suitMask(cards: ArrayLike<Card>, n: number, suit: number): number {
  let m = 0;
  for (let i = 0; i < n; i++) if ((cards[i] & 3) === suit) m |= 1 << (cards[i] >> 2);
  return m;
}

/** Evaluate 5, 6 or 7 distinct cards. */
export function evaluate(cards: ArrayLike<Card>): number {
  const n = cards.length;
  let a = 0;
  let p2 = 0;
  let p3 = 0;
  let p4 = 0;
  let cnt = 0;
  for (let i = 0; i < n; i++) {
    const c = cards[i];
    const b = 1 << (c >> 2);
    p4 |= p3 & b;
    p3 |= p2 & b;
    p2 |= a & b;
    a |= b;
    cnt += 1 << ((c & 3) << 2);
  }
  // A suit has 5+ cards when its 4-bit count plus 3 reaches 8.
  const f = (cnt + 0x3333) & 0x8888;
  if (f !== 0) return FLUSH[suitMask(cards, n, top(f) >> 2)];
  return evalLayers(a, p2, p3, p4);
}

const SCRATCH7 = new Int32Array(7);

/** Evaluate exactly seven distinct cards (no array allocation). */
export function evaluate7(c1: Card, c2: Card, c3: Card, c4: Card, c5: Card, c6: Card, c7: Card): number {
  let b = 1 << (c1 >> 2);
  let a = b;
  let p2 = 0;
  let p3 = 0;
  let p4 = 0;
  b = 1 << (c2 >> 2);
  p2 |= a & b;
  a |= b;
  b = 1 << (c3 >> 2);
  p3 |= p2 & b;
  p2 |= a & b;
  a |= b;
  b = 1 << (c4 >> 2);
  p4 |= p3 & b;
  p3 |= p2 & b;
  p2 |= a & b;
  a |= b;
  b = 1 << (c5 >> 2);
  p4 |= p3 & b;
  p3 |= p2 & b;
  p2 |= a & b;
  a |= b;
  b = 1 << (c6 >> 2);
  p4 |= p3 & b;
  p3 |= p2 & b;
  p2 |= a & b;
  a |= b;
  b = 1 << (c7 >> 2);
  p4 |= p3 & b;
  p3 |= p2 & b;
  p2 |= a & b;
  a |= b;
  const cnt =
    (1 << ((c1 & 3) << 2)) +
    (1 << ((c2 & 3) << 2)) +
    (1 << ((c3 & 3) << 2)) +
    (1 << ((c4 & 3) << 2)) +
    (1 << ((c5 & 3) << 2)) +
    (1 << ((c6 & 3) << 2)) +
    (1 << ((c7 & 3) << 2));
  const f = (cnt + 0x3333) & 0x8888;
  if (f !== 0) {
    const s = SCRATCH7;
    s[0] = c1;
    s[1] = c2;
    s[2] = c3;
    s[3] = c4;
    s[4] = c5;
    s[5] = c6;
    s[6] = c7;
    return FLUSH[suitMask(s, 7, top(f) >> 2)];
  }
  return evalLayers(a, p2, p3, p4);
}

/** Evaluate exactly five distinct cards. */
export function evaluate5(c1: Card, c2: Card, c3: Card, c4: Card, c5: Card): number {
  let b = 1 << (c1 >> 2);
  let a = b;
  let p2 = 0;
  let p3 = 0;
  let p4 = 0;
  b = 1 << (c2 >> 2);
  p2 |= a & b;
  a |= b;
  b = 1 << (c3 >> 2);
  p3 |= p2 & b;
  p2 |= a & b;
  a |= b;
  b = 1 << (c4 >> 2);
  p4 |= p3 & b;
  p3 |= p2 & b;
  p2 |= a & b;
  a |= b;
  b = 1 << (c5 >> 2);
  p4 |= p3 & b;
  p3 |= p2 & b;
  p2 |= a & b;
  a |= b;
  const s = c1 & 3;
  if ((c2 & 3) === s && (c3 & 3) === s && (c4 & 3) === s && (c5 & 3) === s) return FLUSH[a];
  return evalLayers(a, p2, p3, p4);
}

// ---------------------------------------------------------------------------------------------
// Fast path: one fixed five-card board, many two-card holdings.

/**
 * Precomputed state for a five-card board. The non-flush strength of board + hole cards depends
 * only on the two hole ranks, so it is tabled for all 13 x 13 rank pairs. A flush is only
 * possible in a suit with 3+ board cards (at most one such suit on five cards).
 */
export interface BoardTable {
  /** Non-flush strength by hole ranks: index r1 * 13 + r2 (symmetric). */
  nonFlush: Uint16Array;
  /** Suit with 3+ board cards, or -1. */
  flushSuit: number;
  /** Rank mask of the board cards in flushSuit. */
  flushMask: number;
}

export const newBoardTable = (): BoardTable => ({ nonFlush: new Uint16Array(169), flushSuit: -1, flushMask: 0 });

/** Fill `t` for a five-card board. */
export function fillBoardTable(board: ArrayLike<Card>, t: BoardTable): void {
  let a = 0;
  let p2 = 0;
  let p3 = 0;
  let p4 = 0;
  const suitCount = [0, 0, 0, 0];
  for (let i = 0; i < 5; i++) {
    const c = board[i];
    const b = 1 << (c >> 2);
    p4 |= p3 & b;
    p3 |= p2 & b;
    p2 |= a & b;
    a |= b;
    suitCount[c & 3]++;
  }
  const nf = t.nonFlush;
  for (let r1 = 0; r1 < 13; r1++) {
    const b1 = 1 << r1;
    const a1 = a | b1;
    const q2 = p2 | (a & b1);
    const q3 = p3 | (p2 & b1);
    const q4 = p4 | (p3 & b1);
    for (let r2 = 0; r2 <= r1; r2++) {
      const b2 = 1 << r2;
      const v = evalLayers(a1 | b2, q2 | (a1 & b2), q3 | (q2 & b2), q4 | (q3 & b2));
      nf[r1 * 13 + r2] = v;
      nf[r2 * 13 + r1] = v;
    }
  }
  t.flushSuit = -1;
  t.flushMask = 0;
  for (let s = 0; s < 4; s++)
    if (suitCount[s] >= 3) {
      t.flushSuit = s;
      t.flushMask = suitMask(board, 5, s);
    }
}

/** Strength of board + hole cards x, y (both not on the board). */
export function evalHole(t: BoardTable, x: Card, y: Card): number {
  const v = t.nonFlush[(x >> 2) * 13 + (y >> 2)];
  const fs = t.flushSuit;
  if (fs < 0) return v;
  let m = t.flushMask;
  if ((x & 3) === fs) m |= 1 << (x >> 2);
  if ((y & 3) === fs) m |= 1 << (y >> 2);
  // A flush and a full house (or quads) cannot both exist in seven cards, so the max is exact.
  if (POP[m] < 5) return v;
  const f = FLUSH[m];
  return f > v ? f : v;
}
