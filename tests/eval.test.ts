import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { parseCards } from '../src/core/cards';
import {
  CATEGORIES,
  NUM_STRENGTHS,
  evalHole,
  evaluate,
  evaluate5,
  evaluate7,
  fillBoardTable,
  handCategory,
  newBoardTable,
  type HandCategory,
} from '../src/core/eval';
import { mulberry32 } from '../src/core/rng';

// Reference evaluator, used only here. Its card codes are rank * 4 + suit with deuce = 0, like ours
// (its suit letters are ordered differently, which cannot change any hand value).
// It returns 1 (royal flush) .. 7462 (7-5-4-3-2 offsuit): lower is better.
const phe = createRequire(import.meta.url)('phe') as { evaluateCardCodes(codes: number[]): number };
const ref = (cards: number[]): number => phe.evaluateCardCodes(cards);

const ev = (s: string): number => evaluate(parseCards(s));
const cat = (s: string): HandCategory => handCategory(ev(s));

/** Fill `out` with k distinct random cards. */
function deal(rng: () => number, out: number[], k: number): void {
  let used = 0n;
  for (let i = 0; i < k; ) {
    const c = Math.floor(rng() * 52);
    const bit = 1n << BigInt(c);
    if (used & bit) continue;
    used |= bit;
    out[i++] = c;
  }
}

describe('evaluator: all 2,598,960 five-card hands', () => {
  it('gives the textbook category counts, 7462 classes, and matches the reference exactly', () => {
    const counts = new Map<HandCategory, number>(CATEGORIES.map((c) => [c, 0]));
    const seen = new Uint8Array(NUM_STRENGTHS + 1);
    const catCount = new Int32Array(9);
    let mismatches = 0;
    let total = 0;
    const hand = [0, 0, 0, 0, 0];
    for (let a = 0; a < 52; a++)
      for (let b = a + 1; b < 52; b++)
        for (let c = b + 1; c < 52; c++)
          for (let d = c + 1; d < 52; d++)
            for (let e = d + 1; e < 52; e++) {
              const v = evaluate5(a, b, c, d, e);
              seen[v] = 1;
              total++;
              hand[0] = a;
              hand[1] = b;
              hand[2] = c;
              hand[3] = d;
              hand[4] = e;
              if (v !== 7463 - ref(hand)) mismatches++;
              catCount[CATEGORIES.indexOf(handCategory(v))]++;
            }
    CATEGORIES.forEach((c, i) => counts.set(c, catCount[i]));
    expect(total).toBe(2598960);
    expect(mismatches).toBe(0);
    expect(Object.fromEntries(counts)).toEqual({
      straight_flush: 40,
      quads: 624,
      full_house: 3744,
      flush: 5108,
      straight: 10200,
      trips: 54912,
      two_pair: 123552,
      pair: 1098240,
      high: 1302540,
    });
    let distinct = 0;
    for (let i = 1; i <= NUM_STRENGTHS; i++) distinct += seen[i];
    expect(distinct).toBe(7462);
    expect(seen[0]).toBe(0);
  });
});

describe('evaluator: random 6- and 7-card hands vs the reference', () => {
  it('matches the reference strength on 6-card hands', () => {
    const rng = mulberry32(6);
    const h = [0, 0, 0, 0, 0, 0];
    let bad = 0;
    for (let i = 0; i < 200_000; i++) {
      deal(rng, h, 6);
      if (evaluate(h) !== 7463 - ref(h)) bad++;
    }
    expect(bad).toBe(0);
  });

  it('agrees on win/lose/tie for 1,000,000 hand pairs sharing a board (and on exact strength)', () => {
    const rng = mulberry32(12345);
    const cards = [0, 0, 0, 0, 0, 0, 0, 0, 0];
    const h1 = [0, 0, 0, 0, 0, 0, 0];
    const h2 = [0, 0, 0, 0, 0, 0, 0];
    const table = newBoardTable();
    let cmpBad = 0;
    let exactBad = 0;
    let arrayBad = 0;
    let holeBad = 0;
    let ties = 0;
    for (let i = 0; i < 1_000_000; i++) {
      deal(rng, cards, 9); // 5 board cards, then two hole-card pairs
      for (let j = 0; j < 5; j++) h1[j] = h2[j] = cards[j];
      h1[5] = cards[5];
      h1[6] = cards[6];
      h2[5] = cards[7];
      h2[6] = cards[8];
      const [b0, b1, b2, b3, b4] = cards;
      const m1 = evaluate7(b0, b1, b2, b3, b4, cards[5], cards[6]);
      const m2 = evaluate7(b0, b1, b2, b3, b4, cards[7], cards[8]);
      const r1 = ref(h1);
      const r2 = ref(h2);
      if (Math.sign(m1 - m2) !== Math.sign(r2 - r1)) cmpBad++;
      if (m1 !== 7463 - r1 || m2 !== 7463 - r2) exactBad++;
      if (evaluate(h1) !== m1 || evaluate(h2) !== m2) arrayBad++;
      if (i % 10 === 0) {
        fillBoardTable(cards, table);
        if (evalHole(table, cards[5], cards[6]) !== m1 || evalHole(table, cards[7], cards[8]) !== m2) holeBad++;
      }
      if (m1 === m2) ties++;
    }
    expect(cmpBad).toBe(0);
    expect(exactBad).toBe(0);
    expect(arrayBad).toBe(0);
    expect(holeBad).toBe(0);
    expect(ties).toBeGreaterThan(10_000); // board-plays and kicker ties were exercised
  });

  it('board-table fast path matches evaluate7 on every holding for many boards', () => {
    const rng = mulberry32(99);
    const board = [0, 0, 0, 0, 0];
    const t = newBoardTable();
    let bad = 0;
    for (let n = 0; n < 300; n++) {
      deal(rng, board, 5);
      fillBoardTable(board, t);
      for (let x = 0; x < 52; x++)
        for (let y = 0; y < x; y++) {
          if (board.includes(x) || board.includes(y)) continue;
          if (evalHole(t, x, y) !== evaluate7(board[0], board[1], board[2], board[3], board[4], x, y)) bad++;
        }
    }
    expect(bad).toBe(0);
  });
});

describe('evaluator: edge cases', () => {
  it('wheel straight and wheel straight flush', () => {
    expect(cat('Ah2c3d4s5h')).toBe('straight');
    expect(ev('Ah2c3d4s5h')).toBeLessThan(ev('2c3d4s5h6c')); // wheel is the lowest straight
    expect(cat('Ah2h3h4h5h')).toBe('straight_flush');
    expect(ev('Ah2h3h4h5h')).toBeLessThan(ev('2h3h4h5h6h'));
    expect(ev('Ah2h3h4h5h')).toBeGreaterThan(ev('AcAdAhAs2c')); // still beats quads
    expect(ev('AsKsQsJsTs')).toBe(NUM_STRENGTHS);
    expect(ev('7c5d4h3s2c')).toBe(1);
    // Six-high straight beats the wheel when both are possible in seven cards.
    expect(ev('Ah2c3d4s5h6c9d')).toBe(ev('2c3d4s5h6c'));
    // A straight flush hidden inside a bigger flush.
    expect(cat('2h3h4h5h6hKhAh')).toBe('straight_flush');
  });

  it('board plays: both players tie', () => {
    const board = 'AsKsQdJcTh';
    expect(ev(board + '2c3d')).toBe(ev(board + '4h5h'));
    expect(ev('7c7d7h7sKd' + '2c3d')).toBe(ev('7c7d7h7sKd' + '4h5h'));
    expect(ev('7c7d7h7sKd' + 'Ac3d')).toBeGreaterThan(ev('7c7d7h7sKd' + 'Qh5h'));
  });

  it('counterfeited two pair', () => {
    // On a T-T-Q-Q-x board every hand has queens and tens; only the kicker matters.
    const board = 'TcTdQhQs2c';
    // 5-6 has two pair (QQ TT) with a 6 kicker; A-3 plays QQ TT with an ace kicker.
    expect(ev(board + '5h6h')).toBeLessThan(ev(board + 'Ah3d'));
    expect(cat(board + '5h6h')).toBe('two_pair');
    // 33 on a TTQQ board: three pairs, the third pair is just a kicker.
    expect(ev(board + '3h3d')).toBe(ev(board + '3c2d'));
    // Two trips make a full house with the lower trips as the pair.
    expect(cat('AcAdAhKcKdKh2s')).toBe('full_house');
    expect(ev('AcAdAhKcKdKh2s')).toBe(ev('AcAdAhKcKd'));
    // Quads with trips: the kicker is the best other rank.
    expect(ev('9c9d9h9sKcKdKh')).toBe(ev('9c9d9h9sKc'));
    // Three pairs: kicker is the best of the third pair and the single card.
    expect(ev('AcAdKcKdQcQd2h')).toBe(ev('AcAdKcKdQh'));
  });

  it('flush over straight, full house over flush', () => {
    expect(ev('2h5h9hJhKh')).toBeGreaterThan(ev('9cTdJhQsKc'));
    expect(ev('Kh9h5h2hJh' + 'Td')).toBe(ev('Kh9h5h2hJh'));
    expect(ev('9h9c9dJhJc2h3h')).toBeGreaterThan(ev('AhKh9h5h2h'));
    expect(cat('2h5h9hJhKh')).toBe('flush');
  });

  it('kicker ties and kicker wins', () => {
    const board = 'AsKd8c5h2d';
    // A-Q vs A-J on this board: both one pair of aces, kickers K-Q-8 vs K-J-8.
    expect(ev(board + 'AcQh')).toBeGreaterThan(ev(board + 'AhJh'));
    // A-3 vs A-4: fifth card is the 8, so they tie.
    expect(ev(board + 'Ac3h')).toBe(ev(board + 'Ah4c'));
    // Pair with kickers where only three play.
    expect(ev('QcQd9h7s4c3d2h')).toBe(ev('QcQd9h7s4c'));
    // Two pair kicker
    expect(ev('JcJd8c8d' + 'Ah' + '2c3c')).toBeGreaterThan(ev('JcJd8c8d' + 'Kh' + '2c3c'));
  });

  it('category boundaries', () => {
    expect(handCategory(1277)).toBe('high');
    expect(handCategory(1278)).toBe('pair');
    expect(handCategory(4137)).toBe('pair');
    expect(handCategory(4138)).toBe('two_pair');
    expect(handCategory(4996)).toBe('trips');
    expect(handCategory(5854)).toBe('straight');
    expect(handCategory(5864)).toBe('flush');
    expect(handCategory(7141)).toBe('full_house');
    expect(handCategory(7297)).toBe('quads');
    expect(handCategory(7453)).toBe('straight_flush');
    expect(handCategory(7462)).toBe('straight_flush');
  });
});

describe('evaluator: speed', () => {
  it('evaluates seven-card hands fast', () => {
    const N = 1 << 20;
    const rng = mulberry32(7);
    const hands = new Int32Array(N * 7);
    const h = [0, 0, 0, 0, 0, 0, 0];
    for (let i = 0; i < N; i++) {
      deal(rng, h, 7);
      hands.set(h, i * 7);
    }
    let sum = 0;
    const run = (): number => {
      const t0 = performance.now();
      for (let i = 0, o = 0; i < N; i++, o += 7)
        sum += evaluate7(hands[o], hands[o + 1], hands[o + 2], hands[o + 3], hands[o + 4], hands[o + 5], hands[o + 6]);
      return performance.now() - t0;
    };
    run();
    run();
    const ms = Math.min(run(), run(), run());
    const perSec = N / (ms / 1000);
    console.log(`evaluate7: ${(perSec / 1e6).toFixed(1)}M hands/s (${ms.toFixed(1)} ms for ${N})`);

    const board = [0, 0, 0, 0, 0];
    const t = newBoardTable();
    const t0 = performance.now();
    let holes = 0;
    for (let n = 0; n < 2000; n++) {
      deal(rng, board, 5);
      fillBoardTable(board, t);
      for (let x = 1; x < 52; x++) for (let y = 0; y < x; y++) {
        sum += evalHole(t, x, y);
        holes++;
      }
    }
    const ms2 = performance.now() - t0;
    console.log(`board table + evalHole: ${((holes / ms2) / 1000).toFixed(1)}M holdings/s incl. table builds`);
    expect(sum).toBeGreaterThan(0);
    expect(perSec).toBeGreaterThan(2e6); // loose: CI machines vary; the real figure is logged
  });
});
