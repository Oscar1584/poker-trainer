import type { Card } from '../../src/core/cards';
import { evalHole, fillBoardTable, newBoardTable } from '../../src/core/eval';
import { COMBO_CARDS, NUM_COMBOS } from '../../src/core/hands';
import type { Range } from '../../src/core/range';
import { checkCards, finishEquity, type RangeEquity, runouts, runoutsPerPair } from '../../src/equity/prepared';

/**
 * Exact range-vs-range equity on a flop, turn or river, one runout at a time: the reference the
 * app's prepared boards (src/equity/prepared.ts) are checked against.
 *
 * Every runout of the unseen cards is enumerated (1176 on the flop, 48 on the turn, 1 on the
 * river). On each runout every live combo of either range is evaluated once and the combos are
 * sorted by strength. One pass over the sorted list then gives, for every combo, the opposing
 * weight it beats and ties, with card removal handled by inclusion-exclusion: opposing weight
 * minus the weight of combos holding either of its cards, plus the identical combo (which was
 * subtracted twice).
 *
 * Each compatible pair of combos sees the same number of runouts, so summing over runouts
 * weights every (hero combo, villain combo, runout) triple equally: this is the exact equity.
 */

export interface HandEquity {
  /** Win + tie / 2. NaN if no compatible villain combo. */
  equity: number;
  win: number;
  tie: number;
}

/** Exact equity of two weighted ranges on a 3-, 4- or 5-card board. */
export function equityRangeVsRange(board: readonly Card[], hero: Range, villain: Range): RangeEquity {
  checkCards(board);
  let boardLo = 0;
  let boardHi = 0;
  for (const c of board) {
    if (c < 26) boardLo |= 1 << c;
    else boardHi |= 1 << (c - 26);
  }
  const onBoard = (c: number): boolean => (c < 26 ? (boardLo >> c) & 1 : (boardHi >> (c - 26)) & 1) === 1;

  // Live combos of either range, in local indices 0..n-1.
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
    const [a, b] = COMBO_CARDS[i];
    if (onBoard(a) || onBoard(b)) continue;
    idx[n] = i;
    ca[n] = a;
    cb[n] = b;
    wH[n] = h;
    wV[n] = v;
    n++;
  }

  const scoreH = new Float64Array(n); // sum over runouts of villain weight beaten + half the tied weight
  const scoreV = new Float64Array(n);
  const belowH = new Float64Array(52); // hero weight already passed in the sweep, by card
  const belowV = new Float64Array(52);
  const eqH = new Float64Array(52); // hero weight in the current strength group, by card
  const eqV = new Float64Array(52);
  const keys = new Int32Array(n);
  const full = [board[0], board[1], board[2], board[3] ?? 0, board[4] ?? 0];
  const table = newBoardTable();
  const { first, second, count } = runouts(board);

  for (let r = 0; r < count; r++) {
    const r1 = first[r];
    const r2 = second[r];
    if (board.length < 5) full[board.length] = r1;
    if (board.length < 4) full[4] = r2;
    fillBoardTable(full, table);

    let m = 0;
    for (let i = 0; i < n; i++) {
      const a = ca[i];
      const b = cb[i];
      if (a === r1 || b === r1 || a === r2 || b === r2) continue;
      keys[m++] = (evalHole(table, a, b) << 11) | i;
    }
    const sorted = keys.subarray(0, m).sort();

    belowH.fill(0);
    belowV.fill(0);
    let totH = 0;
    let totV = 0;
    let g = 0;
    while (g < m) {
      const s = sorted[g] >> 11;
      let end = g + 1;
      while (end < m && sorted[end] >> 11 === s) end++;
      // Group weights by card.
      let grpH = 0;
      let grpV = 0;
      for (let j = g; j < end; j++) {
        const i = sorted[j] & 2047;
        const h = wH[i];
        const v = wV[i];
        grpH += h;
        grpV += v;
        eqH[ca[i]] += h;
        eqH[cb[i]] += h;
        eqV[ca[i]] += v;
        eqV[cb[i]] += v;
      }
      // Wins and ties with card removal.
      for (let j = g; j < end; j++) {
        const i = sorted[j] & 2047;
        const a = ca[i];
        const b = cb[i];
        if (wH[i] > 0) {
          const win = totV - belowV[a] - belowV[b];
          const tie = grpV - eqV[a] - eqV[b] + wV[i];
          scoreH[i] += win + 0.5 * tie;
        }
        if (wV[i] > 0) {
          const win = totH - belowH[a] - belowH[b];
          const tie = grpH - eqH[a] - eqH[b] + wH[i];
          scoreV[i] += win + 0.5 * tie;
        }
      }
      // Move the group below.
      for (let j = g; j < end; j++) {
        const i = sorted[j] & 2047;
        const a = ca[i];
        const b = cb[i];
        belowH[a] += wH[i];
        belowH[b] += wH[i];
        belowV[a] += wV[i];
        belowV[b] += wV[i];
        eqH[a] = eqH[b] = eqV[a] = eqV[b] = 0;
      }
      totH += grpH;
      totV += grpV;
      g = end;
    }
  }

  return finishEquity(n, idx, ca, cb, wH, wV, scoreH, scoreV, runoutsPerPair(board.length));
}

/** Exact equity of one holding against a weighted range. */
export function handVsRange(board: readonly Card[], heroCards: readonly [Card, Card], villain: Range): HandEquity {
  checkCards(board, heroCards);
  const [x, y] = heroCards;
  const dead = [...board, x, y];
  const live: number[] = [];
  for (let i = 0; i < NUM_COMBOS; i++) {
    if (!(villain[i] > 0)) continue;
    const [a, b] = COMBO_CARDS[i];
    if (!dead.includes(a) && !dead.includes(b)) live.push(i);
  }
  const { first, second, count } = runouts(board);
  const full = [board[0], board[1], board[2], board[3] ?? 0, board[4] ?? 0];
  const table = newBoardTable();
  let win = 0;
  let tie = 0;
  let total = 0;
  for (let r = 0; r < count; r++) {
    const r1 = first[r];
    const r2 = second[r];
    if (r1 === x || r1 === y || r2 === x || r2 === y) continue;
    if (board.length < 5) full[board.length] = r1;
    if (board.length < 4) full[4] = r2;
    fillBoardTable(full, table);
    const hs = evalHole(table, x, y);
    for (const i of live) {
      const [a, b] = COMBO_CARDS[i];
      if (a === r1 || b === r1 || a === r2 || b === r2) continue;
      const w = villain[i];
      const vs = evalHole(table, a, b);
      total += w;
      if (hs > vs) win += w;
      else if (hs === vs) tie += w;
    }
  }
  if (total === 0) return { equity: NaN, win: NaN, tie: NaN };
  return { equity: (win + 0.5 * tie) / total, win: win / total, tie: tie / total };
}
