import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { parseCards, type Card } from '../src/core/cards';
import { COMBO_CARDS, NUM_COMBOS, comboIndex } from '../src/core/hands';
import { emptyRange, rangeFromClasses, rangeSize, type Range } from '../src/core/range';
import { mulberry32, type Rng } from '../src/core/rng';
import * as client from '../src/equity/client';
import { equityRangeVsRange, handVsRange } from '../src/equity/sweep';
import { SLOW } from './timing';

// Independent reference: a different evaluator (lower = better) and a naive triple loop.
const phe = createRequire(import.meta.url)('phe') as { evaluateCardCodes(codes: number[]): number };

interface Brute {
  heroEquity: number;
  heroCombo: Float64Array;
  villainCombo: Float64Array;
}

/** Hero combo x villain combo x runout, straight from the definition. */
function bruteForce(board: Card[], hero: Range, villain: Range): Brute {
  const deck: number[] = [];
  for (let c = 0; c < 52; c++) if (!board.includes(c)) deck.push(c);
  const runs: number[][] = [];
  if (board.length === 5) runs.push([]);
  else if (board.length === 4) for (const c of deck) runs.push([c]);
  else for (let i = 0; i < deck.length; i++) for (let j = i + 1; j < deck.length; j++) runs.push([deck[i], deck[j]]);

  const hs = new Float64Array(NUM_COMBOS);
  const hc = new Float64Array(NUM_COMBOS);
  const vs = new Float64Array(NUM_COMBOS);
  const vc = new Float64Array(NUM_COMBOS);
  let num = 0;
  let den = 0;
  for (let h = 0; h < NUM_COMBOS; h++) {
    if (!(hero[h] > 0)) continue;
    const [a, b] = COMBO_CARDS[h];
    if (board.includes(a) || board.includes(b)) continue;
    for (let v = 0; v < NUM_COMBOS; v++) {
      if (!(villain[v] > 0)) continue;
      const [c, d] = COMBO_CARDS[v];
      if (board.includes(c) || board.includes(d) || c === a || c === b || d === a || d === b) continue;
      for (const run of runs) {
        if (run.includes(a) || run.includes(b) || run.includes(c) || run.includes(d)) continue;
        const full = [...board, ...run];
        const rh = phe.evaluateCardCodes([...full, a, b]);
        const rv = phe.evaluateCardCodes([...full, c, d]);
        const sh = rh < rv ? 1 : rh === rv ? 0.5 : 0;
        hs[h] += villain[v] * sh;
        hc[h] += villain[v];
        vs[v] += hero[h] * (1 - sh);
        vc[v] += hero[h];
        num += hero[h] * villain[v] * sh;
        den += hero[h] * villain[v];
      }
    }
  }
  const heroCombo = new Float64Array(NUM_COMBOS).fill(NaN);
  const villainCombo = new Float64Array(NUM_COMBOS).fill(NaN);
  for (let i = 0; i < NUM_COMBOS; i++) {
    if (hc[i] > 0) heroCombo[i] = hs[i] / hc[i];
    if (vc[i] > 0) villainCombo[i] = vs[i] / vc[i];
  }
  return { heroEquity: num / den, heroCombo, villainCombo };
}

function randomRange(rng: Rng, combos: number, weighted: boolean): Range {
  const r = emptyRange();
  for (let k = 0; k < combos; k++) r[Math.floor(rng() * NUM_COMBOS)] = weighted ? 0.1 + 0.9 * rng() : 1;
  return r;
}

/** Same NaN pattern, values within tol. Returns the number of differing entries. */
function compareArrays(a: Float64Array, b: Float64Array, tol: number): number {
  let bad = 0;
  for (let i = 0; i < a.length; i++) {
    if (Number.isNaN(a[i]) !== Number.isNaN(b[i])) bad++;
    else if (!Number.isNaN(a[i]) && Math.abs(a[i] - b[i]) > tol) bad++;
  }
  return bad;
}

const combo = (s: string): number => {
  const [a, b] = parseCards(s);
  return comboIndex(a, b);
};

describe('exact equity: brute-force cross-check', () => {
  const cases: [string, number, number][] = [
    ['2c7d9h', 14, 22],
    ['AsKd5s', 12, 20],
    ['8h8d8c', 12, 18],
    ['Th9h8h', 12, 18],
    ['AsKd5s2c', 40, 70],
    ['6c6d9sQh', 40, 70],
    ['JhTh2h3h', 40, 70],
    ['AsKd5s2c7h', 120, 200],
  ];
  for (const [boardStr, nh, nv] of cases) {
    it(`matches the naive triple loop on ${boardStr}`, () => {
      const board = parseCards(boardStr);
      const rng = mulberry32(boardStr.length * 1000 + board[0]);
      const hero = randomRange(rng, nh, true);
      const villain = randomRange(rng, nv, true);
      // Force overlap so card removal matters: share some combos and some single cards.
      const shared = Math.floor(rng() * NUM_COMBOS);
      hero[shared] = 0.7;
      villain[shared] = 0.4;
      const fast = equityRangeVsRange(board, hero, villain);
      const slow = bruteForce(board, hero, villain);
      expect(Math.abs(fast.heroEquity - slow.heroEquity)).toBeLessThan(1e-9);
      expect(compareArrays(fast.heroCombo, slow.heroCombo, 1e-9)).toBe(0);
      expect(compareArrays(fast.villainCombo, slow.villainCombo, 1e-9)).toBe(0);
      expect(Math.abs(fast.heroEquity + fast.villainEquity - 1)).toBeLessThan(1e-12);
    });
  }
});

describe('exact equity: properties and known values', () => {
  it('AsAh vs KsKh on 2c7d9h', () => {
    const board = parseCards('2c7d9h');
    const hero = emptyRange();
    const villain = emptyRange();
    hero[combo('AsAh')] = 1;
    villain[combo('KsKh')] = 1;
    const fast = equityRangeVsRange(board, hero, villain);
    const slow = bruteForce(board, hero, villain);
    expect(fast.heroEquity).toBeCloseTo(slow.heroEquity, 12);
    // Kings need one of two kings in 990 runouts (or a rare straight/flush): aces win about 91%.
    expect(fast.heroEquity).toBeGreaterThan(0.88);
    expect(fast.heroEquity).toBeLessThan(0.94);
    const hv = handVsRange(board, parseCards('AsAh') as [Card, Card], villain);
    expect(hv.equity).toBeCloseTo(slow.heroEquity, 12);
  });

  it('symmetry: swapping ranges swaps equities', () => {
    const board = parseCards('Qs8d3c');
    const rng = mulberry32(5);
    const hero = randomRange(rng, 300, true);
    const villain = randomRange(rng, 500, true);
    const ab = equityRangeVsRange(board, hero, villain);
    const ba = equityRangeVsRange(board, villain, hero);
    expect(ab.heroEquity + ab.villainEquity).toBeCloseTo(1, 12);
    expect(ba.heroEquity).toBeCloseTo(ab.villainEquity, 12);
    expect(compareArrays(ab.heroCombo, ba.villainCombo, 1e-12)).toBe(0);
  });

  it('identical ranges split the pot', () => {
    const board = parseCards('Kd7c2h5s');
    const r = rangeFromClasses({ AA: 1, KQs: 1, '76s': 0.5, T9o: 0.25, '22': 1 });
    const res = equityRangeVsRange(board, r, r);
    expect(res.heroEquity).toBeCloseTo(0.5, 12);
  });

  it('card removal: blockers change compatible weight exactly', () => {
    // Villain holds only AA and KK. Hero AsKs blocks three of six AA and three of six KK combos.
    const board = parseCards('7c8d2h');
    const villain = rangeFromClasses({ AA: 1, KK: 1 });
    const hero = emptyRange();
    hero[combo('AsKs')] = 1;
    hero[combo('QcQd')] = 1;
    const fast = equityRangeVsRange(board, hero, villain);
    const slow = bruteForce(board, hero, villain);
    expect(compareArrays(fast.heroCombo, slow.heroCombo, 1e-12)).toBe(0);
    expect(compareArrays(fast.villainCombo, slow.villainCombo, 1e-12)).toBe(0);
    // A hero combo identical to a villain combo is incompatible with it but not with the rest.
    const h2 = emptyRange();
    h2[combo('AsAh')] = 1;
    const v2 = emptyRange();
    v2[combo('AsAh')] = 1;
    v2[combo('AcAd')] = 1;
    const r2 = equityRangeVsRange(board, h2, v2);
    expect(r2.heroCombo[combo('AsAh')]).toBeCloseTo(0.5, 1); // only AcAd is compatible: mostly a chop
    expect(Number.isNaN(r2.villainCombo[combo('AsAh')])).toBe(true); // no compatible hero combo
  });

  it('dead and zero-weight combos are NaN; bad boards throw', () => {
    const board = parseCards('As7d2c');
    const r = rangeFromClasses({ AA: 1, KK: 1 });
    const res = equityRangeVsRange(board, r, r);
    expect(Number.isNaN(res.heroCombo[combo('AsAh')])).toBe(true); // uses a board card
    expect(Number.isNaN(res.heroCombo[combo('QsQh')])).toBe(true); // weight 0
    expect(Number.isNaN(res.heroCombo[combo('AhAd')])).toBe(false);
    expect(() => equityRangeVsRange(parseCards('As7d'), r, r)).toThrow();
    expect(() => equityRangeVsRange(parseCards('As7dAs'), r, r)).toThrow();
    expect(() => handVsRange(parseCards('As7d2c'), parseCards('As2d') as [Card, Card], r)).toThrow();
  });

  it('handVsRange matches the per-combo sweep result', () => {
    const board = parseCards('Jh9c4d');
    const rng = mulberry32(77);
    const villain = randomRange(rng, 400, true);
    const hero = emptyRange();
    const holding = parseCards('Td8d') as [Card, Card];
    hero[comboIndex(holding[0], holding[1])] = 1;
    const sweep = equityRangeVsRange(board, hero, villain);
    const hv = handVsRange(board, holding, villain);
    expect(hv.equity).toBeCloseTo(sweep.heroCombo[comboIndex(holding[0], holding[1])], 12);
    expect(hv.equity).toBeCloseTo(sweep.heroEquity, 12);
    expect(hv.win + hv.tie).toBeLessThanOrEqual(1);
  });

  it('client falls back to the in-process sweep without Worker', async () => {
    const board = parseCards('Kh8s5c');
    const rng = mulberry32(3);
    const hero = randomRange(rng, 100, false);
    const villain = randomRange(rng, 200, true);
    const a = await client.equityRangeVsRange(board, hero, villain);
    const b = equityRangeVsRange(board, hero, villain);
    expect(a.heroEquity).toBe(b.heroEquity);
    expect(compareArrays(a.heroCombo, b.heroCombo, 0)).toBe(0);
    const h = await client.handVsRange(board, parseCards('AhKd') as [Card, Card], villain);
    expect(h.equity).toBe(handVsRange(board, parseCards('AhKd') as [Card, Card], villain).equity);
  });
});

describe('exact equity: speed', () => {
  /** A BTN-open-like range (~300 combos) and a BB-defence-like range (~600 weighted combos). */
  function realisticRanges(): { hero: Range; villain: Range } {
    const R = 'AKQJT98765432';
    const opener: Record<string, number> = {};
    const defend: Record<string, number> = {};
    for (let i = 0; i < 13; i++)
      for (let j = i; j < 13; j++) {
        const hi = R[i];
        const lo = R[j];
        const gap = j - i;
        if (i === j) {
          opener[hi + lo] = 1;
          defend[hi + lo] = j > 4 ? 1 : 0.6;
          continue;
        }
        const s = hi + lo + 's';
        const o = hi + lo + 'o';
        opener[s] = i <= 1 || (i <= 4 && gap <= 3) || gap <= 1 ? 1 : gap <= 3 ? 0.5 : 0;
        opener[o] = (i <= 1 && j <= 7) || (i <= 4 && j <= 5) ? 1 : 0;
        defend[s] = 0.9;
        defend[o] = j <= 8 ? 0.8 : gap <= 2 ? 0.5 : 0;
      }
    const hero = rangeFromClasses(opener);
    const villain = rangeFromClasses(defend);
    return { hero, villain };
  }

  it('flop and turn sweeps are fast', () => {
    const { hero, villain } = realisticRanges();
    console.log(`ranges: hero ${rangeSize(hero).toFixed(0)} combos, villain ${rangeSize(villain).toFixed(0)} combos`);
    const flops = ['Ks7d2c', 'Th9h8c', '5c5d5h', 'AhQh3h', 'Jd8s4c'];
    equityRangeVsRange(parseCards(flops[0]), hero, villain); // warm-up
    const t0 = performance.now();
    let eq = 0;
    for (const f of flops) eq += equityRangeVsRange(parseCards(f), hero, villain).heroEquity;
    const flopMs = (performance.now() - t0) / flops.length;
    const turns = ['Ks7d2c9h', 'Th9h8c2h', 'AhQh3h3c', 'Jd8s4cJc'];
    const t1 = performance.now();
    for (let k = 0; k < 5; k++) for (const t of turns) eq += equityRangeVsRange(parseCards(t), hero, villain).heroEquity;
    const turnMs = (performance.now() - t1) / (turns.length * 5);
    const t2 = performance.now();
    for (let k = 0; k < 20; k++) eq += handVsRange(parseCards('Ks7d2c'), parseCards('AhKh') as [Card, Card], villain).equity;
    const hvrMs = (performance.now() - t2) / 20;
    console.log(
      `range vs range: flop ${flopMs.toFixed(1)} ms, turn ${turnMs.toFixed(2)} ms; hand vs range flop ${hvrMs.toFixed(1)} ms`,
    );
    expect(eq).toBeGreaterThan(0);
    expect(flopMs).toBeLessThan(1000 * SLOW); // loose: the real number is logged above
  });
});
