import type { Card } from '../core/cards';
import { evalHole, evaluate, fillBoardTable, newBoardTable } from '../core/eval';
import { COMBO_CARDS, NUM_COMBOS } from '../core/hands';
import type { Range } from '../core/range';

/**
 * Prepared board: the per-runout work of the exact equity sweep done once, so that many weighted
 * sweeps on the same board (strategy passes, sub-ranges, hand groups) skip all evaluation.
 *
 * For every runout the combos that avoid the board and the runout cards are sorted by final
 * strength (weakest first) and stored as one Uint16 per combo: the global combo index in the low
 * 11 bits and a flag in bit 15 on the first combo of each strength group (tie group). Every runout
 * leaves 47 unseen cards, so every row holds exactly C(47, 2) = 1081 combos and the rows are a
 * flat array with a fixed stride.
 *
 * sweepPrepared then gives every combo the opposing weight it beats and ties in one pass over the
 * stored order, with card removal by inclusion-exclusion: opposing weight minus the combos holding
 * either of its cards, plus the identical combo (which was subtracted twice). Each compatible pair of
 * combos sees the same number of runouts, so the result is the exact equity.
 */

/** Combos per runout row: two cards from the 47 unseen after a complete five-card board. */
const ROW = (47 * 46) / 2;
const GROUP_START = 0x8000;
const COMBO_MASK = 0x07ff;

const COMBO_A = Uint8Array.from(COMBO_CARDS, (c) => c[0]);
const COMBO_B = Uint8Array.from(COMBO_CARDS, (c) => c[1]);

export interface RangeEquity {
  /** Hero's share of the pot over all compatible combo pairs and runouts (ties count half). */
  heroEquity: number;
  /** 1 - heroEquity up to rounding; computed independently. */
  villainEquity: number;
  /** Equity of each hero combo vs the villain range. NaN if weight 0, board-dead or no compatible villain combo. */
  heroCombo: Float64Array;
  /** Equity of each villain combo vs the hero range (same conventions). */
  villainCombo: Float64Array;
}

export interface PreparedBoard {
  /** The board, 3 to 5 cards. */
  readonly board: readonly Card[];
  /** Number of runouts: 1176 on a flop, 48 on a turn, 1 on a river. */
  readonly runoutCount: number;
  /** Combos per runout row (always 1081). */
  readonly rowLength: number;
  /** runoutCount x rowLength entries: combo index | GROUP_START on the first combo of each tie group. */
  readonly order: Uint16Array;
  /** Strength (1..7462) of each combo on the known board alone (5 or 6 cards); 0 if board-dead. */
  readonly strengthNow: Uint16Array;
  /** Runouts a board-live combo is live on: C(unseen - 2, cards to come). */
  readonly runoutsPerCombo: number;
  /** Runouts a compatible pair of combos is live on. */
  readonly runoutsPerPair: number;
}

/** Validates a 3- to 5-card board plus extra cards. */
export function checkCards(board: readonly Card[], extra: readonly Card[] = []): void {
  if (board.length < 3 || board.length > 5) throw new Error(`Board needs 3 to 5 cards, got ${board.length}`);
  const all = [...board, ...extra];
  const seen = new Set<number>();
  for (const c of all) {
    if (!Number.isInteger(c) || c < 0 || c > 51) throw new Error(`Bad card ${c}`);
    if (seen.has(c)) throw new Error(`Duplicate card ${c}`);
    seen.add(c);
  }
}

/**
 * Unseen cards after the board, and every way to complete the board to five cards, in a fixed
 * order. Unused slots hold -1.
 */
export function runouts(board: readonly Card[]): { first: Int32Array; second: Int32Array; count: number } {
  const deck: number[] = [];
  for (let c = 0; c < 52; c++) if (!board.includes(c)) deck.push(c);
  const need = 5 - board.length;
  if (need === 0) return { first: Int32Array.of(-1), second: Int32Array.of(-1), count: 1 };
  if (need === 1) return { first: Int32Array.from(deck), second: new Int32Array(deck.length).fill(-1), count: deck.length };
  const n = (deck.length * (deck.length - 1)) / 2;
  const first = new Int32Array(n);
  const second = new Int32Array(n);
  let k = 0;
  for (let i = 0; i < deck.length; i++)
    for (let j = i + 1; j < deck.length; j++) {
      first[k] = deck[i];
      second[k] = deck[j];
      k++;
    }
  return { first, second, count: n };
}

/** Runouts that avoid four given distinct cards: C(unseen - 4, cards to come). */
export function runoutsPerPair(boardLen: number): number {
  const unseen = 52 - boardLen - 4;
  return boardLen === 3 ? (unseen * (unseen - 1)) / 2 : boardLen === 4 ? unseen : 1;
}

/** Precompute sort order and tie groups of every combo on every runout of a 3-, 4- or 5-card board. */
export function prepareBoard(board: readonly Card[]): PreparedBoard {
  checkCards(board);
  const boardArr = board.slice();
  const onBoard = new Uint8Array(52);
  for (const c of boardArr) onBoard[c] = 1;

  const strengthNow = new Uint16Array(NUM_COMBOS);
  const live: number[] = [];
  const hand = [...boardArr, 0, 0];
  for (let i = 0; i < NUM_COMBOS; i++) {
    const a = COMBO_A[i];
    const b = COMBO_B[i];
    if (onBoard[a] || onBoard[b]) continue;
    live.push(i);
    hand[boardArr.length] = a;
    hand[boardArr.length + 1] = b;
    strengthNow[i] = evaluate(hand);
  }
  const liveIdx = Int32Array.from(live);
  const nLive = liveIdx.length;

  const { first, second, count } = runouts(boardArr);
  const order = new Uint16Array(count * ROW);
  const keys = new Int32Array(ROW);
  const full = [boardArr[0], boardArr[1], boardArr[2], boardArr[3] ?? 0, boardArr[4] ?? 0];
  const table = newBoardTable();
  const len = boardArr.length;

  for (let r = 0; r < count; r++) {
    const r1 = first[r];
    const r2 = second[r];
    if (len < 5) full[len] = r1;
    if (len < 4) full[4] = r2;
    fillBoardTable(full, table);
    let m = 0;
    for (let k = 0; k < nLive; k++) {
      const i = liveIdx[k];
      const a = COMBO_A[i];
      const b = COMBO_B[i];
      if (a === r1 || b === r1 || a === r2 || b === r2) continue;
      // Same key as the plain sweep: ties stay in ascending combo order.
      keys[m++] = (evalHole(table, a, b) << 11) | i;
    }
    if (m !== ROW) throw new Error(`Internal: ${m} combos on a runout, expected ${ROW}`);
    keys.sort();
    const base = r * ROW;
    let prev = -1;
    for (let k = 0; k < ROW; k++) {
      const key = keys[k];
      const s = key >> 11;
      order[base + k] = (key & COMBO_MASK) | (s !== prev ? GROUP_START : 0);
      prev = s;
    }
  }

  const unseen = 52 - len - 2;
  const runoutsPerCombo = len === 3 ? (unseen * (unseen - 1)) / 2 : len === 4 ? unseen : 1;
  return {
    board: boardArr,
    runoutCount: count,
    rowLength: ROW,
    order,
    strengthNow,
    runoutsPerCombo,
    runoutsPerPair: runoutsPerPair(len),
  };
}

/**
 * Exact equity of two weighted ranges on a prepared board: the same result as
 * equityRangeVsRange(prep.board, hero, villain), in O(runouts x live combos) with no evaluation.
 * The prepared board is read only, so it can be shared by any number of sweeps.
 */
export function sweepPrepared(prep: PreparedBoard, hero: Range, villain: Range): RangeEquity {
  const { order, strengthNow, runoutCount, runoutsPerPair: perPair } = prep;

  // Live combos of either range, in local indices 0..n-1 (ascending combo index).
  const loc = new Int16Array(NUM_COMBOS).fill(-1);
  const idx = new Int32Array(NUM_COMBOS);
  const ca = new Int32Array(NUM_COMBOS);
  const cb = new Int32Array(NUM_COMBOS);
  const wH = new Float64Array(NUM_COMBOS);
  const wV = new Float64Array(NUM_COMBOS);
  let n = 0;
  for (let i = 0; i < NUM_COMBOS; i++) {
    const h = hero[i] > 0 ? hero[i] : 0;
    const v = villain[i] > 0 ? villain[i] : 0;
    if (h === 0 && v === 0) continue;
    if (strengthNow[i] === 0) continue; // board-dead
    loc[i] = n;
    idx[n] = i;
    ca[n] = COMBO_A[i];
    cb[n] = COMBO_B[i];
    wH[n] = h;
    wV[n] = v;
    n++;
  }

  // Hot-loop layout: half weights and per-card slots 2 * card (hero) and 2 * card + 1 (villain).
  const hH = new Float64Array(n);
  const hV = new Float64Array(n);
  const sa = new Int32Array(n);
  const sb = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    hH[i] = 0.5 * wH[i];
    hV[i] = 0.5 * wV[i];
    sa[i] = 2 * ca[i];
    sb[i] = 2 * cb[i];
  }
  const scoreH = new Float64Array(n); // villain weight beaten + half the tied weight, over all runouts
  const scoreV = new Float64Array(n);
  // Per card and side: weight of the combos below the current tie group plus half of the group's.
  const mid = new Float64Array(104);
  const grp = new Int32Array(ROW);

  if (n > 0) {
    for (let r = 0; r < runoutCount; r++) {
      mid.fill(0);
      let totH = 0; // weight below the current group
      let totV = 0;
      let k = r * ROW;
      const end = k + ROW;
      while (k < end) {
        // Collect the kept members of one tie group and add half their weight. The group flag is
        // read on every entry, kept or not, so skipped combos never merge two groups.
        let gl = 0;
        let gH = 0; // half the group's weight
        let gV = 0;
        let e = order[k];
        do {
          const i = loc[e & COMBO_MASK];
          if (i >= 0) {
            grp[gl++] = i;
            const h = hH[i];
            const v = hV[i];
            const a = sa[i];
            const b = sb[i];
            gH += h;
            gV += v;
            mid[a] += h;
            mid[a + 1] += v;
            mid[b] += h;
            mid[b + 1] += v;
          }
          k++;
        } while (k < end && ((e = order[k]) & GROUP_START) === 0);
        if (gl === 0) continue;

        // Win + tie / 2 with card removal, for both sides at once:
        //   (tot + group / 2) - (below[a] + eq[a] / 2) - (below[b] + eq[b] / 2) + own weight / 2,
        // where the own-weight term adds back the identical combo, removed through both cards.
        // A side's score is only read for combos with weight on that side.
        const baseV = totV + gV;
        const baseH = totH + gH;
        for (let j = 0; j < gl; j++) {
          const i = grp[j];
          const a = sa[i];
          const b = sb[i];
          scoreH[i] += baseV - mid[a + 1] - mid[b + 1] + hV[i];
          scoreV[i] += baseH - mid[a] - mid[b] + hH[i];
        }
        // Move the group below: add its second half.
        for (let j = 0; j < gl; j++) {
          const i = grp[j];
          const h = hH[i];
          const v = hV[i];
          const a = sa[i];
          const b = sb[i];
          mid[a] += h;
          mid[a + 1] += v;
          mid[b] += h;
          mid[b + 1] += v;
        }
        totH += 2 * gH;
        totV += 2 * gV;
      }
    }
  }

  return finishEquity(n, idx, ca, cb, wH, wV, scoreH, scoreV, perPair);
}

/**
 * Turns summed sweep scores into equities. Entries 0..n-1 are the live
 * combos in ascending global index: idx maps them to global indices, ca/cb are their cards, wH/wV
 * their weights and scoreH/scoreV the weight beaten plus half the weight tied, summed over runouts.
 */
export function finishEquity(
  n: number,
  idx: ArrayLike<number>,
  ca: ArrayLike<number>,
  cb: ArrayLike<number>,
  wH: ArrayLike<number>,
  wV: ArrayLike<number>,
  scoreH: ArrayLike<number>,
  scoreV: ArrayLike<number>,
  perPair: number,
): RangeEquity {
  // Compatible weight, summed over runouts: each compatible pair sees the same number of runouts.
  const cardH = new Float64Array(52);
  const cardV = new Float64Array(52);
  let allH = 0;
  let allV = 0;
  for (let i = 0; i < n; i++) {
    cardH[ca[i]] += wH[i];
    cardH[cb[i]] += wH[i];
    cardV[ca[i]] += wV[i];
    cardV[cb[i]] += wV[i];
    allH += wH[i];
    allV += wV[i];
  }
  const heroCombo = new Float64Array(NUM_COMBOS).fill(NaN);
  const villainCombo = new Float64Array(NUM_COMBOS).fill(NaN);
  let numH = 0;
  let denH = 0;
  let numV = 0;
  let denV = 0;
  for (let i = 0; i < n; i++) {
    const a = ca[i];
    const b = cb[i];
    if (wH[i] > 0) {
      const comp = (allV - cardV[a] - cardV[b] + wV[i]) * perPair;
      if (comp > 1e-12) {
        heroCombo[idx[i]] = scoreH[i] / comp;
        numH += wH[i] * scoreH[i];
        denH += wH[i] * comp;
      }
    }
    if (wV[i] > 0) {
      const comp = (allH - cardH[a] - cardH[b] + wH[i]) * perPair;
      if (comp > 1e-12) {
        villainCombo[idx[i]] = scoreV[i] / comp;
        numV += wV[i] * scoreV[i];
        denV += wV[i] * comp;
      }
    }
  }
  return {
    heroEquity: denH > 0 ? numH / denH : NaN,
    villainEquity: denV > 0 ? numV / denV : NaN,
    heroCombo,
    villainCombo,
  };
}
