import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { cardsToString, cardToString, makeCard, parseCards, rankOf, suitOf } from '../src/core/cards';
import { CAT, categoryOf, classifyHand, handValue } from '../src/core/handclass';
import {
  ALL_CANONICAL_FLOPS,
  canonicalFlopKey,
  classifyFlop,
  classifyTurn,
  flopFeatures,
  randomFlop,
  straightHighOfMask,
  SUIT_PERMS,
} from '../src/core/board';
import { mulberry32, randInt } from '../src/core/rng';

const require = createRequire(import.meta.url);
const phe = require('phe') as { evaluateCards: (cards: string[]) => number };

function deal(rng: () => number, n: number): number[] {
  const deck = Array.from({ length: 52 }, (_, k) => k);
  const out: number[] = [];
  for (let k = 0; k < n; k++) out.push(deck.splice(randInt(rng, deck.length), 1)[0]);
  return out;
}

const mask = (cs: number[]): number => cs.reduce((m, c) => m | (1 << rankOf(c)), 0);
const suitCount = (cs: number[], s: number): number => cs.filter((c) => suitOf(c) === s).length;

/** Independent clean-outs count following the documented definition. */
function bruteOuts(hole: number[], board: number[]): number {
  const all = [...hole, ...board];
  const cat = categoryOf(handValue(all));
  if (cat >= CAT.FULL_HOUSE) return 0;
  const hasFlush = (cs: number[]) => [0, 1, 2, 3].some((s) => suitCount(cs, s) >= 5);
  const heroFlushNow = hasFlush(all);
  const fourFlushAgainst = [0, 1, 2, 3].some((s) => suitCount(board, s) >= 4 && suitCount(hole, s) === 0);
  let n = 0;
  for (let c = 0; c < 52; c++) {
    if (all.includes(c)) continue;
    const nb = [...board, c];
    const na = [...hole, ...nb];
    const s = suitOf(c);
    // flush out: hero makes a flush using a hole card
    const flushOut = !heroFlushNow && suitCount(na, s) >= 5 && suitCount(hole, s) >= 1;
    let straightOut = false;
    if (cat < CAT.STRAIGHT && !fourFlushAgainst) {
      const sh = straightHighOfMask(mask(na));
      if (sh >= 0 && sh > straightHighOfMask(mask(nb)) && !(mask(all) & (1 << rankOf(c)))) {
        const putsFour = suitCount(nb, s) >= 4 && !(suitCount(na, s) >= 5);
        if (!putsFour) straightOut = true;
      }
    }
    if (flushOut || straightOut) n++;
  }
  return n;
}

describe('review: outs vs brute force', () => {
  it('flop and turn', () => {
    const rng = mulberry32(777);
    const bad: string[] = [];
    for (let i = 0; i < 30000; i++) {
      const n = i % 2 ? 4 : 3;
      const cs = deal(rng, n + 2);
      const hole = cs.slice(0, 2);
      const board = cs.slice(2);
      const r = classifyHand(hole, board);
      const b = bruteOuts(hole, board);
      if (r.outs !== b && bad.length < 20) bad.push(`${cardsToString(hole)} ${cardsToString(board)} mine=${r.outs} brute=${b} ${r.label}`);
    }
    if (bad.length) console.log(bad.join('\n'));
    expect(bad).toEqual([]);
  });
});

describe('review: suit and order invariance', () => {
  it('classifyHand is invariant under suit relabelling and card order', () => {
    const rng = mulberry32(31337);
    const bad: string[] = [];
    for (let i = 0; i < 30000; i++) {
      const n = 3 + (i % 3);
      const cs = deal(rng, n + 2);
      const hole = cs.slice(0, 2);
      const board = cs.slice(2);
      const r = classifyHand(hole, board);
      const p = SUIT_PERMS[randInt(rng, 24)];
      const map = (c: number) => makeCard(rankOf(c), p[suitOf(c)]);
      const hole2 = hole.map(map).reverse();
      const board2 = board.map(map).reverse();
      const r2 = classifyHand(hole2, board2);
      if (JSON.stringify(r) !== JSON.stringify(r2) && bad.length < 20)
        bad.push(`${cardsToString(hole)} ${cardsToString(board)}\n  ${JSON.stringify(r)}\n  ${JSON.stringify(r2)}`);
    }
    if (bad.length) console.log(bad.join('\n'));
    expect(bad).toEqual([]);
  });
});

describe('review: canonical flops exhaustive', () => {
  it('weights equal the number of raw flops per canonical key', () => {
    const count = new Map<number, number>();
    for (let a = 0; a < 52; a++)
      for (let b = 0; b < a; b++)
        for (let c = 0; c < b; c++) {
          const k = canonicalFlopKey([a, b, c]);
          count.set(k, (count.get(k) ?? 0) + 1);
        }
    expect(count.size).toBe(1755);
    for (const f of ALL_CANONICAL_FLOPS) expect(count.get(f.key)).toBe(f.weight);
  });

  it('randomFlop is uniform over raw flops of a type around dead cards', () => {
    const rng = mulberry32(4242);
    const dead = parseCards('As');
    const counts = new Map<string, number>();
    const N = 49000;
    for (let i = 0; i < N; i++) {
      const f = randomFlop(rng, 'trips', dead);
      const k = [...f].sort((x, y) => x - y).join(',');
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    expect(counts.size).toBe(49);
    for (const n of counts.values()) expect(Math.abs(n - N / 49)).toBeLessThan(150);
  });
});

describe('review: hand values', () => {
  it('7-card values sort the same way as phe (ties included)', () => {
    const rng = mulberry32(8080);
    const rows: { mine: number; theirs: number }[] = [];
    for (let i = 0; i < 60000; i++) {
      const cs = deal(rng, 5 + (i % 3));
      rows.push({ mine: handValue(cs), theirs: phe.evaluateCards(cs.map(cardToString)) });
    }
    rows.sort((x, y) => x.mine - y.mine);
    for (let i = 1; i < rows.length; i++) {
      const a = rows[i - 1];
      const b = rows[i];
      if (a.mine === b.mine) expect(b.theirs).toBe(a.theirs);
      else expect(b.theirs).toBeLessThan(a.theirs); // phe: lower is better
    }
  });

  it('short hands (1-4 cards) order by pair / two pair / trips / quads and kickers', () => {
    const v = (s: string) => handValue(parseCards(s));
    expect(v('AsKd') > v('AsQd')).toBe(true);
    expect(v('2s2d') > v('AsKd')).toBe(true);
    expect(v('2s2d3c3h') > v('AsAdKc')).toBe(true);
    expect(v('2s2d2c') > v('AsAdKcKh')).toBe(true);
    expect(v('2s2d2c2h') > v('AsAdAc')).toBe(true);
    expect(v('AsAdKc') > v('AsAdQc')).toBe(true);
    expect(v('AsAdAcKh') > v('AsAdAcQh')).toBe(true);
    expect(categoryOf(v('5s4s3s2s'))).toBe(CAT.HIGH);
    expect(categoryOf(v('As5s4s3s2s'))).toBe(CAT.STRAIGHT_FLUSH);
    expect(v('6s5s4s3s2s') > v('As5s4s3s2s')).toBe(true);
    // 7 cards: two trips make a full house with the higher trips on top
    expect(v('7s7d7c2s2d2cAh')).toBe(v('7s7d7c2s2dKhQh'));
  });
});

describe('review: labels and groups', () => {
  const hc = (h: string, b: string) => classifyHand(parseCards(h), parseCards(b));
  it('names the fourth pair on five distinct river ranks', () => {
    expect(hc('9c2c', 'AhKhQh9h5c').madeDetail).toBe('fourth pair');
    expect(hc('Qc9c', 'AhKhQh9h5c').madeDetail).toBe('third and fourth pair');
    expect(hc('Qc5d', 'AhKhQh9h5c').madeDetail).toBe('third and bottom pair');
    expect(hc('Kc9c', 'AhKhQh9h5c').madeDetail).toBe('second and fourth pair');
    expect(hc('9c5d', 'AhKhQh9h5c').madeDetail).toBe('bottom two pair');
  });

  it('a made straight with a flush draw is not grouped as a draw', () => {
    expect(hc('Ad5d', '9s8s7d6d')).toMatchObject({ made: 'straight', defaultGroup: 'value' });
    expect(hc('5d2d', '9s8s7d6d')).toMatchObject({ made: 'straight', defaultGroup: 'value' });
    expect(hc('5c2c', '9s8s7d6d')).toMatchObject({ made: 'straight', defaultGroup: 'medium' });
  });
});

describe('review: board types and turns', () => {
  it('classifyFlop and flopFeatures ignore card order', () => {
    for (const f of ALL_CANONICAL_FLOPS) {
      const [a, b, c] = f.cards;
      expect(classifyFlop([c, a, b])).toBe(f.type);
      expect(flopFeatures([b, c, a])).toEqual(flopFeatures([a, b, c]));
    }
  });

  it('turn tags are suit-isomorphic', () => {
    const rng = mulberry32(5150);
    for (let i = 0; i < 5000; i++) {
      const cs = deal(rng, 4);
      const p = SUIT_PERMS[randInt(rng, 24)];
      const map = (c: number) => makeCard(rankOf(c), p[suitOf(c)]);
      expect(classifyTurn(cs.slice(0, 3).map(map).reverse(), map(cs[3]))).toEqual(classifyTurn(cs.slice(0, 3), cs[3]));
    }
  });
});
