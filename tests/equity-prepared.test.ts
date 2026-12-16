import { describe, expect, it } from 'vitest';
import { parseCards, type Card } from '../src/core/cards';
import { evaluate } from '../src/core/eval';
import { COMBO_CARDS, NUM_COMBOS, comboIndex } from '../src/core/hands';
import { emptyRange, rangeSize, type Range } from '../src/core/range';
import { bbCallingRange, openingRange } from '../src/core/rangedata';
import { mulberry32, type Rng } from '../src/core/rng';
import { comboStrengthOnBoard, prepareBoard, preparedBytes, sweepPrepared, topShare } from '../src/equity/prepared';
import { equityRangeVsRange, type RangeEquity } from '../src/equity/sweep';
import { SLOW } from './timing';

function randomBoard(rng: Rng, len: number): Card[] {
  const out: Card[] = [];
  while (out.length < len) {
    const c = Math.floor(rng() * 52);
    if (!out.includes(c)) out.push(c);
  }
  return out;
}

function randomRange(rng: Rng, combos: number): Range {
  const r = emptyRange();
  for (let k = 0; k < combos; k++) r[Math.floor(rng() * NUM_COMBOS)] = rng() < 0.3 ? 1 : 0.05 + 0.95 * rng();
  return r;
}

/** Largest absolute difference; NaN patterns must match exactly (Infinity if they do not). */
function maxDiff(a: Float64Array, b: Float64Array): number {
  let worst = 0;
  for (let i = 0; i < a.length; i++) {
    if (Number.isNaN(a[i]) !== Number.isNaN(b[i])) return Infinity;
    if (!Number.isNaN(a[i])) worst = Math.max(worst, Math.abs(a[i] - b[i]));
  }
  return worst;
}

function expectSame(fast: RangeEquity, ref: RangeEquity, tol = 1e-12): void {
  if (Number.isNaN(ref.heroEquity)) expect(Number.isNaN(fast.heroEquity)).toBe(true);
  else expect(Math.abs(fast.heroEquity - ref.heroEquity)).toBeLessThanOrEqual(tol);
  if (Number.isNaN(ref.villainEquity)) expect(Number.isNaN(fast.villainEquity)).toBe(true);
  else expect(Math.abs(fast.villainEquity - ref.villainEquity)).toBeLessThanOrEqual(tol);
  expect(maxDiff(fast.heroCombo, ref.heroCombo)).toBeLessThanOrEqual(tol);
  expect(maxDiff(fast.villainCombo, ref.villainCombo)).toBeLessThanOrEqual(tol);
}

const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

describe('prepared board: equals the plain sweep', () => {
  it('random flops and turns, random weighted overlapping ranges', () => {
    const rng = mulberry32(20261216);
    for (const len of [3, 4, 3, 4, 3, 4, 3, 4, 3, 4, 3, 4, 3, 4, 3, 4, 3, 4, 3, 4]) {
      const board = randomBoard(rng, len);
      const prep = prepareBoard(board);
      for (let t = 0; t < 2; t++) {
        const hero = randomRange(rng, 50 + Math.floor(rng() * 400));
        const villain = randomRange(rng, 50 + Math.floor(rng() * 700));
        // Shared combo (card removal on identical holdings) and weight on a board-dead combo.
        const shared = Math.floor(rng() * NUM_COMBOS);
        hero[shared] = 0.6;
        villain[shared] = 0.3;
        hero[comboIndex(board[0], board[1])] = 1;
        villain[comboIndex(board[0], board[2])] = 1;
        expectSame(sweepPrepared(prep, hero, villain), equityRangeVsRange(board, hero, villain));
      }
    }
  });

  it('river boards are supported too', () => {
    const rng = mulberry32(9);
    for (let t = 0; t < 5; t++) {
      const board = randomBoard(rng, 5);
      const hero = randomRange(rng, 300);
      const villain = randomRange(rng, 500);
      expectSame(sweepPrepared(prepareBoard(board), hero, villain), equityRangeVsRange(board, hero, villain));
    }
  });

  it('real 30bb ranges on paired, monotone and connected flops', () => {
    const hero = openingRange('UTG');
    const villain = bbCallingRange('UTG');
    for (const b of ['AsKd5s', '8h8d8c', 'Th9h8h', '7s6s5c', 'Kc7d2h']) {
      const board = parseCards(b);
      expectSame(sweepPrepared(prepareBoard(board), hero, villain), equityRangeVsRange(board, hero, villain));
    }
  });

  it('negative and NaN weights count as zero; empty ranges give NaN', () => {
    const board = parseCards('Qs8d3c');
    const prep = prepareBoard(board);
    const rng = mulberry32(3);
    const hero = randomRange(rng, 200);
    const villain = randomRange(rng, 300);
    hero[5] = -1;
    villain[17] = NaN;
    expectSame(sweepPrepared(prep, hero, villain), equityRangeVsRange(board, hero, villain));
    const empty = emptyRange();
    const res = sweepPrepared(prep, empty, villain);
    expect(Number.isNaN(res.heroEquity)).toBe(true);
    expect(Number.isNaN(res.villainEquity)).toBe(true);
    expect(res.villainCombo.every((x) => Number.isNaN(x))).toBe(true);
    const none = sweepPrepared(prep, empty, empty);
    expect(Number.isNaN(none.heroEquity)).toBe(true);
  });

  it('a prepared board is reused across many sweeps without leaking state', () => {
    const board = parseCards('Jh9c4d');
    const prep = prepareBoard(board);
    const orderCopy = prep.order.slice();
    const rng = mulberry32(42);
    const hero = randomRange(rng, 300);
    const villain = randomRange(rng, 600);
    const a = sweepPrepared(prep, hero, villain);
    for (let t = 0; t < 10; t++) sweepPrepared(prep, randomRange(rng, 400), randomRange(rng, 400));
    const again = sweepPrepared(prep, hero, villain);
    expect(again.heroEquity).toBe(a.heroEquity);
    expect(maxDiff(again.heroCombo, a.heroCombo)).toBe(0);
    expect(maxDiff(again.villainCombo, a.villainCombo)).toBe(0);
    expect(prep.order).toEqual(orderCopy);
  });

  it('rejects bad boards', () => {
    expect(() => prepareBoard(parseCards('As7d'))).toThrow();
    expect(() => prepareBoard(parseCards('As7dAs'))).toThrow();
  });
});

describe('prepared board: structure and helpers', () => {
  it('every runout row holds each live combo once, sorted with correct tie groups', () => {
    const board = parseCards('Td7d2c');
    const prep = prepareBoard(board);
    expect(prep.runoutCount).toBe(1176);
    expect(prep.rowLength).toBe(1081);
    expect(prep.runoutsPerCombo).toBe(1081);
    // Spot-check a few runouts against direct evaluation.
    const deck = [...Array(52).keys()].filter((c) => !board.includes(c));
    for (const r of [0, 1, 500, 1175]) {
      let k = 0;
      let r1 = -1;
      let r2 = -1;
      for (let i = 0; i < deck.length && r1 < 0; i++)
        for (let j = i + 1; j < deck.length; j++) if (k++ === r) { r1 = deck[i]; r2 = deck[j]; break; }
      const full = [...board, r1, r2];
      const row = prep.order.subarray(r * 1081, (r + 1) * 1081);
      const seen = new Set<number>();
      let prev = -1;
      for (let p = 0; p < row.length; p++) {
        const combo = row[p] & 0x7ff;
        const [a, b] = COMBO_CARDS[combo];
        expect(full.includes(a) || full.includes(b)).toBe(false);
        seen.add(combo);
        const s = evaluate([...full, a, b]);
        expect(s).toBeGreaterThanOrEqual(prev);
        expect((row[p] & 0x8000) !== 0).toBe(s !== prev);
        prev = s;
      }
      expect(seen.size).toBe(1081);
    }
  });

  it('comboStrengthOnBoard is the made hand on the known cards', () => {
    const flop = prepareBoard(parseCards('Ah7d2c'));
    const turn = prepareBoard(parseCards('Ah7d2c9s'));
    const c = (s: string): number => comboIndex(...(parseCards(s) as [Card, Card]));
    expect(comboStrengthOnBoard(flop, c('AsKs'))).toBe(evaluate(parseCards('Ah7d2cAsKs')));
    expect(comboStrengthOnBoard(turn, c('9h9d'))).toBe(evaluate(parseCards('Ah7d2c9s9h9d')));
    expect(comboStrengthOnBoard(flop, c('AhKs'))).toBe(0); // uses a board card
    expect(comboStrengthOnBoard(flop, c('7c7h'))).toBeGreaterThan(comboStrengthOnBoard(flop, c('AsKs')));
  });

  it('topShare: nuts are always on top, air never, ties go in whole', () => {
    const board = parseCards('Kc7d2h');
    const prep = prepareBoard(board);
    const top = topShare(prep, 0.05);
    const c = (s: string): number => comboIndex(...(parseCards(s) as [Card, Card]));
    expect(Number.isNaN(top[c('KcKd')])).toBe(true);
    expect(top[c('KdKh')]).toBeGreaterThan(0.9); // top set
    expect(top[c('4s3s')]).toBeLessThan(0.1);
    expect(top[c('KdKh')]).toBeGreaterThan(top[c('7c7h')]);
    const all = topShare(prep, 1);
    const none = topShare(prep, 0);
    for (let i = 0; i < NUM_COMBOS; i++) {
      if (Number.isNaN(all[i])) continue;
      expect(all[i]).toBe(1);
      expect(none[i]).toBe(0);
    }
    // Average share is at least the fraction (tie groups straddling the cut go in whole).
    let sum = 0;
    let cnt = 0;
    for (let i = 0; i < NUM_COMBOS; i++) if (!Number.isNaN(top[i])) { sum += top[i]; cnt++; }
    expect(sum / cnt).toBeGreaterThanOrEqual(0.05);
    expect(() => topShare(prep, 1.5)).toThrow();
  });
});

describe('prepared board: performance', () => {
  it('prepare and sweep timings with real 30bb ranges', () => {
    const hero = openingRange('UTG');
    const villain = bbCallingRange('UTG');
    const flops = ['AsKd5s', 'Th9h8h', '7s6s5c', 'Kc7d2h', 'Qd8c3h'];
    prepareBoard(parseCards('2c3d4h')); // warm up
    const prepTimes: number[] = [];
    const sweepTimes: number[] = [];
    const plainTimes: number[] = [];
    let bytes = 0;
    for (const f of flops) {
      const board = parseCards(f);
      let t0 = performance.now();
      const prep = prepareBoard(board);
      prepTimes.push(performance.now() - t0);
      bytes = preparedBytes(prep);
      for (let k = 0; k < 3; k++) sweepPrepared(prep, hero, villain); // warm up
      for (let k = 0; k < 10; k++) {
        t0 = performance.now();
        sweepPrepared(prep, hero, villain);
        sweepTimes.push(performance.now() - t0);
      }
      t0 = performance.now();
      equityRangeVsRange(board, hero, villain);
      plainTimes.push(performance.now() - t0);
    }
    const turnPrep: number[] = [];
    for (const t of ['AsKd5s2c', 'Th9h8h3d']) {
      const t0 = performance.now();
      prepareBoard(parseCards(t));
      turnPrep.push(performance.now() - t0);
    }
    const kc = prepareBoard(parseCards('Kc7d2h'));
    let t0 = performance.now();
    topShare(kc, 0.05);
    const topMs = performance.now() - t0;
    // Smaller ranges: the scan of the stored order is fixed, the rest scales with the live union.
    const rng = mulberry32(11);
    const small = [randomRange(rng, 110), randomRange(rng, 330)];
    const big = [randomRange(rng, 330), randomRange(rng, 700)];
    const timeSweep = (h: Range, v: Range): number => {
      const ts: number[] = [];
      for (let k = 0; k < 8; k++) {
        const s = performance.now();
        sweepPrepared(kc, h, v);
        ts.push(performance.now() - s);
      }
      return median(ts);
    };
    const smallMs = timeSweep(small[0], small[1]);
    const bigMs = timeSweep(big[0], big[1]);
    console.log(
      `[prepared] ranges ${rangeSize(hero).toFixed(0)} vs ${rangeSize(villain).toFixed(0)} combos (weighted); ` +
        `flop prepare median ${median(prepTimes).toFixed(1)} ms; sweep median ${median(sweepTimes).toFixed(2)} ms; ` +
        `plain equityRangeVsRange median ${median(plainTimes).toFixed(1)} ms; turn prepare ${median(turnPrep).toFixed(1)} ms; ` +
        `topShare ${topMs.toFixed(1)} ms; random ~100 vs ~300 sweep ${smallMs.toFixed(2)} ms; ` +
        `random ~300 vs ~600 sweep ${bigMs.toFixed(2)} ms; prepared flop ${bytes} bytes`,
    );
    // Loose bounds so the suite does not flake on a busy machine.
    expect(median(prepTimes)).toBeLessThan(1500 * SLOW);
    expect(median(sweepTimes)).toBeLessThan(250 * SLOW);
    expect(bytes).toBeLessThan(3_000_000);
  });
});
