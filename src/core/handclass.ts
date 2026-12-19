import { type Card, rankOf, suitOf } from './cards';
import { nutStraightHigh, oneCardStraightPossible, straightHighOfMask, STRAIGHT_WINDOWS, WINDOW_HIGH } from './board';

/*
 * Hand classification in poker language: what the hero's two cards make on a 3-5 card board
 * (made hand + draws), with a rough strength group. Pure rank/suit logic, no equity.
 */

export type MadeKind =
  | 'straight_flush'
  | 'quads'
  | 'full_house'
  | 'flush'
  | 'straight'
  | 'set'
  | 'trips'
  | 'two_pair'
  | 'overpair'
  | 'top_pair'
  | 'pocket_pair_below_top' // pocket pair between the board cards
  | 'second_pair'
  | 'bottom_pair' // third pair or lower
  | 'underpair' // pocket pair below every board card
  | 'ace_high'
  | 'king_high'
  | 'no_pair'
  | 'board_plays'; // the board itself is a straight or better and the hero does not improve it

export type DrawKind =
  | 'nut_flush_draw'
  | 'flush_draw'
  | 'backdoor_flush_draw'
  | 'oesd'
  | 'double_gutshot'
  | 'gutshot'
  | 'backdoor_straight_draw'
  | 'combo_draw'
  | 'overcards';

export type HandGroup = 'value' | 'medium' | 'weak' | 'draw' | 'air';
export type Kicker = 'top' | 'good' | 'weak';
export type FlushGrade = 'nut' | 'high' | 'low';

export interface HandClass {
  made: MadeKind;
  /** Plain-English made hand, e.g. "top pair, good kicker", "nut flush (one card)". */
  madeDetail: string;
  /** Kicker grade for top pair and trips. */
  kicker?: Kicker;
  /** Flush grade (made flush or flush draw). */
  flushGrade?: FlushGrade;
  /** Made straight is the best straight possible on this board. */
  nutStraight?: boolean;
  /** Hole cards the made hand uses (0 when the board plays). */
  holeCardsUsed: 0 | 1 | 2;
  draws: DrawKind[];
  /**
   * Clean outs to a flush or straight (deduplicated). Straight cards that put four of a suit on
   * board are not counted, and no straight outs count when the board already has four of a suit
   * the hero does not hold. Outs to improve a pair (trips, two pair) are not included.
   */
  outs: number;
  /** The straight draw mostly makes a non-nut straight (drawing to the low end). */
  weakStraightDraw: boolean;
  /** One-card flush draw (only one hole card of the suit, three on board). */
  oneCardFlushDraw: boolean;
  /** e.g. "top pair, good kicker + backdoor flush draw" */
  label: string;
  /** Heuristic strength group at SPR ~4.5. */
  defaultGroup: HandGroup;
}

// ---------------------------------------------------------------------------
// Internal evaluator: value = category << 20 | five tiebreak nibbles (rank + 1, 0 = missing).
// Categories: 0 high card, 1 pair, 2 two pair, 3 trips, 4 straight, 5 flush, 6 full house,
// 7 quads, 8 straight flush. Works on 1-7 cards (straights and flushes need 5).
// ---------------------------------------------------------------------------

export const CAT = {
  HIGH: 0,
  PAIR: 1,
  TWO_PAIR: 2,
  TRIPS: 3,
  STRAIGHT: 4,
  FLUSH: 5,
  FULL_HOUSE: 6,
  QUADS: 7,
  STRAIGHT_FLUSH: 8,
} as const;

const rc = new Int8Array(13);
const sc = new Int8Array(4);
const sm = new Int32Array(4);

const pack = (cat: number, a = -1, b = -1, c = -1, d = -1, e = -1): number =>
  cat * 1048576 + (a + 1) * 65536 + (b + 1) * 4096 + (c + 1) * 256 + (d + 1) * 16 + (e + 1);

/** Top `n` ranks of a mask, high to low, into `out`. */
function topRanks(mask: number, n: number, out: number[]): void {
  out.length = 0;
  for (let r = 12; r >= 0 && out.length < n; r--) if (mask & (1 << r)) out.push(r);
}
const tmp: number[] = [];

/** Hand value of any 1-7 cards; higher is better. */
export function handValue(cards: readonly Card[]): number {
  rc.fill(0);
  sc.fill(0);
  sm.fill(0);
  let rm = 0;
  for (let i = 0; i < cards.length; i++) {
    const c = cards[i];
    const r = c >> 2;
    const s = c & 3;
    rc[r]++;
    sc[s]++;
    sm[s] |= 1 << r;
    rm |= 1 << r;
  }
  let flushSuit = -1;
  for (let s = 0; s < 4; s++) if (sc[s] >= 5) flushSuit = s;
  if (flushSuit >= 0) {
    const h = straightHighOfMask(sm[flushSuit]);
    if (h >= 0) return pack(CAT.STRAIGHT_FLUSH, h);
  }
  let quad = -1;
  let t1 = -1;
  let t2 = -1;
  let p1 = -1;
  let p2 = -1;
  for (let r = 12; r >= 0; r--) {
    const n = rc[r];
    if (n === 4) quad = r;
    else if (n === 3) {
      if (t1 < 0) t1 = r;
      else if (t2 < 0) t2 = r;
    } else if (n === 2) {
      if (p1 < 0) p1 = r;
      else if (p2 < 0) p2 = r;
    }
  }
  if (quad >= 0) {
    topRanks(rm & ~(1 << quad), 1, tmp);
    return pack(CAT.QUADS, quad, tmp[0] ?? -1);
  }
  if (t1 >= 0 && (t2 >= 0 || p1 >= 0)) return pack(CAT.FULL_HOUSE, t1, Math.max(t2, p1));
  if (flushSuit >= 0) {
    topRanks(sm[flushSuit], 5, tmp);
    return pack(CAT.FLUSH, tmp[0], tmp[1], tmp[2], tmp[3], tmp[4]);
  }
  const sh = straightHighOfMask(rm);
  if (sh >= 0) return pack(CAT.STRAIGHT, sh);
  if (t1 >= 0) {
    topRanks(rm & ~(1 << t1), 2, tmp);
    return pack(CAT.TRIPS, t1, tmp[0] ?? -1, tmp[1] ?? -1);
  }
  if (p1 >= 0 && p2 >= 0) {
    topRanks(rm & ~(1 << p1) & ~(1 << p2), 1, tmp);
    return pack(CAT.TWO_PAIR, p1, p2, tmp[0] ?? -1);
  }
  if (p1 >= 0) {
    topRanks(rm & ~(1 << p1), 3, tmp);
    return pack(CAT.PAIR, p1, tmp[0] ?? -1, tmp[1] ?? -1, tmp[2] ?? -1);
  }
  topRanks(rm, 5, tmp);
  return pack(CAT.HIGH, tmp[0] ?? -1, tmp[1] ?? -1, tmp[2] ?? -1, tmp[3] ?? -1, tmp[4] ?? -1);
}

export const categoryOf = (value: number): number => Math.floor(value / 1048576);
/** First tiebreak rank of a value (pair rank, trips rank, straight top, ...). */
const lead = (value: number): number => (Math.floor(value / 65536) & 15) - 1;
const second = (value: number): number => (Math.floor(value / 4096) & 15) - 1;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const ACE = 12;
const KING = 11;

/** Kicker grade: best available rank = top, the next two = good, else weak. */
function gradeKicker(kicker: number, excludedMask: number): Kicker {
  let i = 0;
  for (let r = 12; r >= 0; r--) {
    if (excludedMask & (1 << r)) continue;
    if (r === kicker) return i === 0 ? 'top' : i <= 2 ? 'good' : 'weak';
    i++;
  }
  return 'weak';
}

/** Number of unseen cards of `suit` ranked above `rank`. */
function unseenAbove(suit: number, rank: number, seen: readonly Card[]): number {
  let n = 0;
  for (let r = rank + 1; r <= 12; r++) if (!seen.includes(r * 4 + suit)) n++;
  return n;
}

const flushGradeOf = (above: number): FlushGrade => (above === 0 ? 'nut' : above <= 2 ? 'high' : 'low');

const POS_WORD = ['top', 'middle', 'bottom'];
/** Pair position by distinct board rank, high to low (the lowest is always called bottom). */
const PAIR_POS_WORD = ['top', 'second', 'third', 'fourth'];

// ---------------------------------------------------------------------------
// Made hand
// ---------------------------------------------------------------------------

interface Made {
  made: MadeKind;
  detail: string;
  kicker?: Kicker;
  flushGrade?: FlushGrade;
  nutStraight?: boolean;
  holeCardsUsed: 0 | 1 | 2;
  group: HandGroup;
}

function highCardMade(hole: readonly Card[], note: string): Made {
  const h = Math.max(rankOf(hole[0]), rankOf(hole[1]));
  const suffix = note ? ` (${note})` : '';
  if (h === ACE) return { made: 'ace_high', detail: 'ace high' + suffix, holeCardsUsed: 1, group: 'weak' };
  if (h === KING) return { made: 'king_high', detail: 'king high' + suffix, holeCardsUsed: 1, group: 'air' };
  return { made: 'no_pair', detail: 'no pair' + suffix, holeCardsUsed: 0, group: 'air' };
}

/** Classify a one-pair holding where the hero owns rank p (pocket pair or pairing a board card). */
function onePairMade(hole: readonly Card[], board: readonly Card[], p: number, boardPaired: boolean): Made {
  const h0 = rankOf(hole[0]);
  const h1 = rankOf(hole[1]);
  const distinct = [...new Set(board.map(rankOf))].sort((a, b) => b - a);
  const note = boardPaired ? ' (board paired)' : '';
  if (h0 === h1) {
    if (p > distinct[0]) return { made: 'overpair', detail: 'overpair' + note, holeCardsUsed: 2, group: 'value' };
    if (p < distinct[distinct.length - 1])
      return { made: 'underpair', detail: 'underpair' + note, holeCardsUsed: 2, group: 'weak' };
    const above = distinct.filter((r) => r > p).length;
    return {
      made: 'pocket_pair_below_top',
      detail: (above === 1 ? 'pocket pair below the top card' : `pocket pair below ${above} board cards`) + note,
      holeCardsUsed: 2,
      group: above === 1 ? 'medium' : 'weak',
    };
  }
  const idx = distinct.indexOf(p);
  const kickerRank = h0 === p ? h1 : h0;
  if (idx === 0) {
    let excluded = 1 << p;
    for (const c of board) excluded |= 1 << rankOf(c);
    const kicker = gradeKicker(kickerRank, excluded);
    return {
      made: 'top_pair',
      detail: `top pair, ${kicker} kicker${note}`,
      kicker,
      holeCardsUsed: 1,
      group: kicker === 'weak' ? 'medium' : 'value',
    };
  }
  if (idx === 1) {
    const isBottom = distinct.length === 2;
    return {
      made: 'second_pair',
      detail: (isBottom ? 'second (bottom) pair' : 'second pair') + note,
      holeCardsUsed: 1,
      group: 'medium',
    };
  }
  const isBottom = idx === distinct.length - 1;
  return {
    made: 'bottom_pair',
    detail: (isBottom ? 'bottom pair' : idx === 2 ? 'third pair' : 'fourth pair') + note,
    holeCardsUsed: 1,
    group: 'weak',
  };
}

function madeHand(hole: readonly Card[], board: readonly Card[], heroVal: number, boardVal: number): Made {
  const cat = categoryOf(heroVal);
  const all = [...hole, ...board];
  const hr = [rankOf(hole[0]), rankOf(hole[1])];
  const holeCount = (r: number): number => (hr[0] === r ? 1 : 0) + (hr[1] === r ? 1 : 0);
  const boardRanks = board.map(rankOf);
  const boardCount = (r: number): number => boardRanks.filter((x) => x === r).length;
  const boardMask = boardRanks.reduce((m, r) => m | (1 << r), 0);
  const boardPaired = new Set(boardRanks).size < boardRanks.length;
  const distinct = [...new Set(boardRanks)].sort((a, b) => b - a);
  const improves = heroVal > boardVal;

  if (!improves && board.length === 5 && categoryOf(boardVal) >= CAT.STRAIGHT)
    return { made: 'board_plays', detail: 'playing the board', holeCardsUsed: 0, group: 'weak' };

  switch (cat) {
    case CAT.STRAIGHT_FLUSH:
      if (improves) {
        const window = STRAIGHT_WINDOWS[WINDOW_HIGH.indexOf(lead(heroVal))];
        const both = suitOf(hole[0]) === suitOf(hole[1]) && hr.every(r => window & (1 << r));
        return { made: 'straight_flush', detail: 'straight flush', holeCardsUsed: both ? 2 : 1, group: 'value' };
      }
      break;
    case CAT.QUADS: {
      const q = lead(heroVal);
      if (holeCount(q) > 0)
        return { made: 'quads', detail: 'quads', holeCardsUsed: holeCount(q) as 1 | 2, group: 'value' };
      return highCardMade(hole, 'quads on board');
    }
    case CAT.FULL_HOUSE: {
      if (improves) {
        const used = Math.min(2, holeCount(lead(heroVal)) + holeCount(second(heroVal))) as 1 | 2;
        return { made: 'full_house', detail: 'full house', holeCardsUsed: used, group: 'value' };
      }
      break;
    }
    case CAT.FLUSH: {
      if (!improves) break;
      let suit = 0;
      const counts = [0, 0, 0, 0];
      for (const c of all) counts[suitOf(c)]++;
      for (let s = 0; s < 4; s++) if (counts[s] >= 5) suit = s;
      const heroSuited = hole.filter((c) => suitOf(c) === suit);
      const topHole = Math.max(...heroSuited.map(rankOf));
      const grade = flushGradeOf(unseenAbove(suit, topHole, all));
      // Hole cards among the five best cards of the suit.
      const suitedRanks = all.filter((c) => suitOf(c) === suit).map(rankOf).sort((x, y) => y - x);
      const fifth = suitedRanks[4];
      const used = Math.max(1, heroSuited.filter((c) => rankOf(c) >= fifth).length) as 1 | 2;
      const word = grade === 'nut' ? 'nut flush' : grade === 'high' ? 'high flush' : 'low flush';
      const extra = boardPaired ? ', board paired' : '';
      let group: HandGroup = 'value';
      if (used === 1 && grade === 'low') group = 'medium';
      if (boardPaired && grade === 'low') group = 'medium';
      return {
        made: 'flush',
        detail: `${word} (${used === 1 ? 'one card' : 'two cards'}${extra})`,
        flushGrade: grade,
        holeCardsUsed: used,
        group,
      };
    }
    case CAT.STRAIGHT: {
      if (!improves) break;
      const high = lead(heroVal);
      const nut = high >= nutStraightHigh(boardMask);
      const w = STRAIGHT_WINDOWS[WINDOW_HIGH.indexOf(high)];
      let onBoard = 0;
      for (let r = 0; r < 13; r++) if (w & boardMask & (1 << r)) onBoard++;
      const used = (onBoard >= 4 ? 1 : 2) as 1 | 2;
      const suitCounts = [0, 0, 0, 0];
      for (const c of board) suitCounts[suitOf(c)]++;
      const maxSuit = Math.max(...suitCounts);
      const notes: string[] = [];
      if (used === 1) notes.push('one card');
      if (maxSuit >= 3) notes.push('flush possible');
      if (boardPaired) notes.push('board paired');
      let group: HandGroup = 'value';
      if (maxSuit >= 4 || (used === 1 && !nut)) group = 'medium';
      return {
        made: 'straight',
        detail: `${nut ? 'nut straight' : 'straight'}${notes.length ? ` (${notes.join(', ')})` : ''}`,
        nutStraight: nut,
        holeCardsUsed: used,
        group,
      };
    }
    case CAT.TRIPS: {
      const t = lead(heroVal);
      if (boardCount(t) === 3) return highCardMade(hole, 'trips on board');
      const ti = distinct.indexOf(t);
      const pos = POS_WORD[ti === 0 ? 0 : ti === distinct.length - 1 ? 2 : 1];
      if (holeCount(t) === 2) return { made: 'set', detail: `${pos} set`, holeCardsUsed: 2, group: 'value' };
      const kickerRank = hr[0] === t ? hr[1] : hr[0];
      const kicker = gradeKicker(kickerRank, boardMask | (1 << t));
      return { made: 'trips', detail: `trips, ${kicker} kicker`, kicker, holeCardsUsed: 1, group: 'value' };
    }
    case CAT.TWO_PAIR: {
      const a = lead(heroVal);
      const b = second(heroVal);
      const ia = holeCount(a) > 0;
      const ib = holeCount(b) > 0;
      if (ia && ib) {
        const pa = distinct.indexOf(a);
        const pb = distinct.indexOf(b);
        const last = distinct.length - 1;
        const pos = (i: number): string => (i === last ? 'bottom' : PAIR_POS_WORD[i]);
        const detail =
          pa === 0 && pb === 1
            ? 'top two pair'
            : pa === last - 1 && pb === last
              ? 'bottom two pair'
              : `${pos(pa)} and ${pos(pb)} pair`;
        return { made: 'two_pair', detail, holeCardsUsed: 2, group: 'value' };
      }
      if (ia || ib) return onePairMade(hole, board, ia ? a : b, true);
      // Both playing pairs are on the board: any hero pair is counterfeited.
      const heroPair = hr[0] === hr[1] || boardCount(hr[0]) > 0 || boardCount(hr[1]) > 0;
      return highCardMade(hole, heroPair ? 'counterfeited, board two pair plays' : 'board two pair');
    }
    case CAT.PAIR: {
      const p = lead(heroVal);
      if (holeCount(p) > 0) return onePairMade(hole, board, p, boardPaired);
      return highCardMade(hole, 'board paired');
    }
    default:
      return highCardMade(hole, '');
  }
  return highCardMade(hole, 'board plays');
}

// ---------------------------------------------------------------------------
// Draws
// ---------------------------------------------------------------------------

interface Draws {
  draws: DrawKind[];
  outs: number;
  weakStraightDraw: boolean;
  oneCardFlushDraw: boolean;
  flushGrade?: FlushGrade;
}

const NO_DRAWS: Draws = { draws: [], outs: 0, weakStraightDraw: false, oneCardFlushDraw: false };

function findDraws(hole: readonly Card[], board: readonly Card[], heroVal: number, made: Made): Draws {
  if (board.length >= 5) return NO_DRAWS;
  const heroCat = categoryOf(heroVal);
  if (heroCat >= CAT.FULL_HOUSE) return NO_DRAWS;
  const all = [...hole, ...board];
  const seen = new Set(all);
  const draws: DrawKind[] = [];

  // Flush draw: four cards of a suit with at least one from the hero.
  const suitCount = [0, 0, 0, 0];
  const boardSuit = [0, 0, 0, 0];
  for (const c of all) suitCount[suitOf(c)]++;
  for (const c of board) boardSuit[suitOf(c)]++;
  const outSet = new Set<Card>();
  let flushGrade: FlushGrade | undefined;
  let oneCard = false;
  let hasFlushDraw = false;
  if (heroCat < CAT.FLUSH) {
    for (let s = 0; s < 4; s++) {
      const heroIn = hole.filter((c) => suitOf(c) === s);
      if (heroIn.length === 0) continue;
      if (suitCount[s] === 4) {
        hasFlushDraw = true;
        const top = Math.max(...heroIn.map(rankOf));
        flushGrade = flushGradeOf(unseenAbove(s, top, all));
        oneCard = heroIn.length === 1;
        draws.push(flushGrade === 'nut' ? 'nut_flush_draw' : 'flush_draw');
        for (let r = 0; r < 13; r++) {
          const c = r * 4 + s;
          if (!seen.has(c)) outSet.add(c);
        }
      } else if (suitCount[s] === 3 && board.length === 3 && boardSuit[s] >= 1) {
        draws.push('backdoor_flush_draw');
      }
    }
  }

  // Straight draws: every rank that would give the hero a straight the board alone does not make.
  let straightDraw = false;
  let weakStraight = false;
  if (heroCat < CAT.STRAIGHT) {
    let rm = 0;
    for (const c of all) rm |= 1 << rankOf(c);
    let bm = 0;
    for (const c of board) bm |= 1 << rankOf(c);
    // Four of a suit on board and none in hand: any straight can lose to a one-card flush, so
    // straight cards are not counted as clean outs (the draw itself is still reported).
    let fourFlushAgainst = false;
    for (let s = 0; s < 4; s++) if (boardSuit[s] >= 4 && suitCount[s] === boardSuit[s]) fourFlushAgainst = true;
    let outRanks = 0;
    let nutRanks = 0;
    const outRankMask = new Array<boolean>(13).fill(false);
    for (let r = 0; r < 13; r++) {
      if (rm & (1 << r)) continue;
      const sh = straightHighOfMask(rm | (1 << r));
      if (sh < 0 || sh <= straightHighOfMask(bm | (1 << r))) continue;
      outRanks++;
      outRankMask[r] = true;
      if (sh >= nutStraightHigh(bm | (1 << r))) nutRanks++;
      if (fourFlushAgainst) continue;
      for (let s = 0; s < 4; s++) {
        const c = r * 4 + s;
        if (seen.has(c)) continue;
        // Not clean if it puts four of a suit on the board and does not give the hero the flush.
        if (boardSuit[s] + 1 >= 4 && suitCount[s] + 1 < 5) continue;
        outSet.add(c);
      }
    }
    if (outRanks >= 2) {
      // Open-ender: four consecutive ranks present with both ends as outs (A counts low below the 2).
      let oesd = false;
      for (let lo = -1; lo + 5 <= 12; lo++) {
        let inner = true;
        for (let k = 1; k <= 4; k++) if (!(rm & (1 << (lo + k)))) inner = false;
        if (inner && outRankMask[lo === -1 ? ACE : lo] && outRankMask[lo + 5]) oesd = true;
      }
      draws.push(oesd ? 'oesd' : 'double_gutshot');
    } else if (outRanks === 1) {
      draws.push('gutshot');
    }
    straightDraw = outRanks > 0;
    weakStraight = straightDraw && nutRanks * 2 < outRanks;

    // Backdoor straight draw (flop only, no real straight draw yet): two running cards make a straight.
    if (!straightDraw && board.length === 3) {
      let bd = false;
      for (let a = 0; a < 13 && !bd; a++) {
        if (rm & (1 << a)) continue;
        for (let b = 0; b < a && !bd; b++) {
          if (rm & (1 << b)) continue;
          const add = (1 << a) | (1 << b);
          const sh = straightHighOfMask(rm | add);
          if (sh >= 0 && sh > straightHighOfMask(bm | add)) bd = true;
        }
      }
      if (bd) draws.push('backdoor_straight_draw');
    }
  }

  if (hasFlushDraw && straightDraw) draws.push('combo_draw');

  const boardTop = Math.max(...board.map(rankOf));
  if (
    (made.made === 'ace_high' || made.made === 'king_high' || made.made === 'no_pair') &&
    rankOf(hole[0]) > boardTop &&
    rankOf(hole[1]) > boardTop
  )
    draws.push('overcards');

  return {
    draws,
    outs: outSet.size,
    weakStraightDraw: weakStraight,
    oneCardFlushDraw: hasFlushDraw && oneCard,
    flushGrade,
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

const DRAW_WORDS: Record<DrawKind, string> = {
  nut_flush_draw: 'nut flush draw',
  flush_draw: 'flush draw',
  backdoor_flush_draw: 'backdoor flush draw',
  oesd: 'open-ended straight draw',
  double_gutshot: 'double gutshot',
  gutshot: 'gutshot',
  backdoor_straight_draw: 'backdoor straight draw',
  combo_draw: 'combo draw',
  overcards: 'two overcards',
};

/** Words for a made kind, for menus and stats. */
export const MADE_KIND_NAMES: Record<MadeKind, string> = {
  straight_flush: 'straight flush',
  quads: 'quads',
  full_house: 'full house',
  flush: 'flush',
  straight: 'straight',
  set: 'set',
  trips: 'trips',
  two_pair: 'two pair',
  overpair: 'overpair',
  top_pair: 'top pair',
  pocket_pair_below_top: 'pocket pair below top card',
  second_pair: 'second pair',
  bottom_pair: 'bottom pair',
  underpair: 'underpair',
  ace_high: 'ace high',
  king_high: 'king high',
  no_pair: 'no pair',
  board_plays: 'playing the board',
};
export const DRAW_KIND_NAMES = DRAW_WORDS;

/**
 * Classify the hero's two cards on a 3, 4 or 5 card board.
 * Draws are only reported on the flop and turn; backdoor draws only on the flop.
 */
export function classifyHand(hole: readonly Card[], board: readonly Card[]): HandClass {
  if (hole.length !== 2) throw new Error('classifyHand needs two hole cards');
  if (board.length < 3 || board.length > 5) throw new Error('classifyHand needs a 3-5 card board');
  const heroVal = handValue([...hole, ...board]);
  const boardVal = handValue(board);
  const m = madeHand(hole, board, heroVal, boardVal);
  const d = findDraws(hole, board, heroVal, m);

  // Strength group at SPR ~4.5.
  let group = m.group;
  const boardMask = board.reduce((x, c) => x | (1 << rankOf(c)), 0);
  const suitCounts = [0, 0, 0, 0];
  for (const c of board) suitCounts[suitOf(c)]++;
  // One pair loses a lot of value when one card makes a straight or flush, or when a flush is
  // already possible and the hero holds no card of that suit.
  let flushSuit = -1;
  for (let s = 0; s < 4; s++) if (suitCounts[s] >= 3) flushSuit = s;
  const noFlushCard = flushSuit >= 0 && suitOf(hole[0]) !== flushSuit && suitOf(hole[1]) !== flushSuit;
  const scary = Math.max(...suitCounts) >= 4 || oneCardStraightPossible(boardMask) || noFlushCard;
  if (scary && (m.made === 'overpair' || m.made === 'top_pair')) group = 'medium';
  // A big draw on top of a strong made hand (top pair or better, including a made straight)
  // plays as value; on top of a weaker hand or nothing it plays as a draw.
  if (d.outs >= 8 && group !== 'value') {
    group = m.made === 'top_pair' || m.made === 'overpair' || m.made === 'straight' ? 'value' : 'draw';
  }

  // Draw words: merge combo_draw into the label instead of listing it twice.
  const drawWords = d.draws.filter((k) => k !== 'combo_draw').map((k) => {
    if ((k === 'flush_draw' || k === 'nut_flush_draw') && d.oneCardFlushDraw) return `${DRAW_WORDS[k]} (one card)`;
    if ((k === 'gutshot' || k === 'double_gutshot' || k === 'oesd') && d.weakStraightDraw) return `${DRAW_WORDS[k]} (low end)`;
    return DRAW_WORDS[k];
  });
  let label = m.made === 'no_pair' && drawWords.length ? '' : m.detail;
  if (drawWords.length) label = label ? `${label} + ${drawWords.join(' + ')}` : drawWords.join(' + ');
  if (d.draws.includes('combo_draw')) label += ' (combo draw)';

  const out: HandClass = {
    made: m.made,
    madeDetail: m.detail,
    holeCardsUsed: m.holeCardsUsed,
    draws: d.draws,
    outs: d.outs,
    weakStraightDraw: d.weakStraightDraw,
    oneCardFlushDraw: d.oneCardFlushDraw,
    label,
    defaultGroup: group,
  };
  if (m.kicker) out.kicker = m.kicker;
  if (m.flushGrade ?? d.flushGrade) out.flushGrade = m.flushGrade ?? d.flushGrade;
  if (m.nutStraight !== undefined) out.nutStraight = m.nutStraight;
  return out;
}
