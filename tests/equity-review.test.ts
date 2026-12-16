import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseCards, type Card } from '../src/core/cards';
import { evalHole, evaluate, evaluate5, evaluate7, fillBoardTable, handCategory, newBoardTable } from '../src/core/eval';
import { COMBO_CARDS, NUM_COMBOS, comboIndex } from '../src/core/hands';
import { emptyRange, rangeFromClasses, type Range } from '../src/core/range';
import { mulberry32, type Rng } from '../src/core/rng';
import { equityRangeVsRange, handVsRange } from '../src/equity/sweep';

// Extra adversarial checks of the evaluator and the exact equity sweep.
const phe = createRequire(import.meta.url)('phe') as { evaluateCardCodes(codes: number[]): number };

const combo = (s: string): number => {
  const [a, b] = parseCards(s);
  return comboIndex(a, b);
};
const hole = (s: string): [Card, Card] => parseCards(s) as [Card, Card];

/** Best five of seven with the (exhaustively checked) five-card evaluator. */
function bestOf(cards: number[]): number {
  let best = 0;
  const n = cards.length;
  for (let a = 0; a < n; a++)
    for (let b = a + 1; b < n; b++)
      for (let c = b + 1; c < n; c++)
        for (let d = c + 1; d < n; d++)
          for (let e = d + 1; e < n; e++) {
            const v = evaluate5(cards[a], cards[b], cards[c], cards[d], cards[e]);
            if (v > best) best = v;
          }
  return best;
}

describe('evaluator: dense 7-card subdecks', () => {
  // Restricting the deck to few ranks and suits makes flushes, straight flushes, wheels, full
  // houses and quads common, which uniform random deals rarely reach.
  const subdecks: [string, number[], number[]][] = [
    ['wheel ranks, two suits', [12, 0, 1, 2, 3, 4], [0, 1]],
    ['broadway, two suits', [8, 9, 10, 11, 12, 0], [2, 3]],
    ['middle ranks, three suits', [3, 4, 5, 6, 7], [0, 2, 3]],
    ['five ranks, all suits', [12, 11, 0, 1, 2], [0, 1, 2, 3]],
  ];
  for (const [name, ranks, suits] of subdecks) {
    it(`every 7-card hand from ${name} matches best-of-21 and the reference`, () => {
      const deck: number[] = [];
      for (const r of ranks) for (const s of suits) deck.push(r * 4 + s);
      const h = [0, 0, 0, 0, 0, 0, 0];
      let total = 0;
      let bad = 0;
      let flushes = 0;
      const t = newBoardTable();
      const n = deck.length;
      for (let a = 0; a < n; a++)
        for (let b = a + 1; b < n; b++)
          for (let c = b + 1; c < n; c++)
            for (let d = c + 1; d < n; d++)
              for (let e = d + 1; e < n; e++) {
                fillBoardTable([deck[a], deck[b], deck[c], deck[d], deck[e]], t);
                for (let f = 0; f < n; f++)
                  for (let g = f + 1; g < n; g++) {
                    if (f === a || f === b || f === c || f === d || f === e) continue;
                    if (g === a || g === b || g === c || g === d || g === e) continue;
                    h[0] = deck[a];
                    h[1] = deck[b];
                    h[2] = deck[c];
                    h[3] = deck[d];
                    h[4] = deck[e];
                    h[5] = deck[f];
                    h[6] = deck[g];
                    const v = evaluate7(h[0], h[1], h[2], h[3], h[4], h[5], h[6]);
                    total++;
                    if (total % 7 === 0 && v !== bestOf(h)) bad++;
                    if (v !== 7463 - phe.evaluateCardCodes(h)) bad++;
                    if (v !== evaluate(h)) bad++;
                    if (evalHole(t, deck[f], deck[g]) !== v) bad++;
                    if (handCategory(v) === 'flush' || handCategory(v) === 'straight_flush') flushes++;
                  }
              }
      expect(total).toBeGreaterThan(1000);
      expect(bad).toBe(0);
      if (suits.length <= 2) expect(flushes).toBeGreaterThan(0);
    });
  }

  it('categories of tricky hands', () => {
    expect(handCategory(evaluate(parseCards('Ah2h3h4h5h9h9c')))).toBe('straight_flush'); // wheel SF + flush
    expect(handCategory(evaluate(parseCards('6h2h3h4h5hAh')))).toBe('straight_flush'); // 6-high SF beats wheel SF
    expect(evaluate(parseCards('6h2h3h4h5hAh'))).toBeGreaterThan(evaluate(parseCards('Ah2h3h4h5h')));
    expect(handCategory(evaluate(parseCards('AsKsQsJsTs9s8s')))).toBe('straight_flush');
    expect(evaluate(parseCards('AsKsQsJsTs9s8s'))).toBe(7462);
    expect(handCategory(evaluate(parseCards('5c5d5h5sAcAdAh')))).toBe('quads');
    expect(evaluate(parseCards('5c5d5h5sAcAdAh'))).toBe(evaluate(parseCards('5c5d5h5sAc2d3h'))); // quads + trips: ace kicker
    // Wheel loses to six-high straight; ace-high straight beats king-high.
    expect(evaluate(parseCards('As2d3c4h5s'))).toBeLessThan(evaluate(parseCards('2d3c4h5s6d')));
    expect(evaluate(parseCards('AsKdQcJhTs'))).toBeGreaterThan(evaluate(parseCards('KdQcJhTs9d')));
    // Q-K-A-2-3 is not a straight.
    expect(handCategory(evaluate(parseCards('QsKdAc2h3s')))).toBe('high');
  });
});

// ---------------------------------------------------------------------------------------------

function randomRange(rng: Rng, combos: number): Range {
  const r = emptyRange();
  for (let k = 0; k < combos; k++) r[Math.floor(rng() * NUM_COMBOS)] = 0.05 + 0.95 * rng();
  return r;
}

/** Permute suits of a card: perm[suit] = new suit. */
const permCard = (c: number, perm: number[]): number => (c & ~3) | perm[c & 3];
function permRange(r: Range, perm: number[]): Range {
  const out = emptyRange();
  for (let i = 0; i < NUM_COMBOS; i++) {
    if (r[i] === 0) continue;
    const [a, b] = COMBO_CARDS[i];
    out[comboIndex(permCard(a, perm), permCard(b, perm))] = r[i];
  }
  return out;
}

/** Naive hand vs range: every compatible villain combo, every runout, the reference evaluator. */
function bruteHand(board: Card[], x: Card, y: Card, villain: Range): { equity: number; win: number; tie: number } {
  const dead = [...board, x, y];
  const deck: number[] = [];
  for (let c = 0; c < 52; c++) if (!dead.includes(c)) deck.push(c);
  let win = 0;
  let tie = 0;
  let total = 0;
  for (let v = 0; v < NUM_COMBOS; v++) {
    if (!(villain[v] > 0)) continue;
    const [c, d] = COMBO_CARDS[v];
    if (dead.includes(c) || dead.includes(d)) continue;
    const live = deck.filter((k) => k !== c && k !== d);
    const runs: number[][] = [];
    if (board.length === 5) runs.push([]);
    else if (board.length === 4) for (const k of live) runs.push([k]);
    else for (let i = 0; i < live.length; i++) for (let j = i + 1; j < live.length; j++) runs.push([live[i], live[j]]);
    for (const run of runs) {
      const full = [...board, ...run];
      const rh = phe.evaluateCardCodes([...full, x, y]);
      const rv = phe.evaluateCardCodes([...full, c, d]);
      total += villain[v];
      if (rh < rv) win += villain[v];
      else if (rh === rv) tie += villain[v];
    }
  }
  return { equity: (win + tie / 2) / total, win: win / total, tie: tie / total };
}

describe('exact equity: adversarial cases', () => {
  it('turn draw counts textbook outs: 10 outs of 44 against a set', () => {
    // 6h5h vs KsKd on Kh9h2c7s. Hero wins with 7 safe hearts (not 2h/7h, which fill villain up)
    // and the three non-heart eights (8h is already a heart out): 10 / 44.
    const board = parseCards('Kh9h2c7s');
    const villain = emptyRange();
    villain[combo('KsKd')] = 1;
    const r = handVsRange(board, hole('6h5h'), villain);
    expect(r.equity).toBeCloseTo(10 / 44, 12);
    expect(r.tie).toBe(0);
    const hero = emptyRange();
    hero[combo('6h5h')] = 1;
    expect(equityRangeVsRange(board, hero, villain).heroEquity).toBeCloseTo(10 / 44, 12);
  });

  it('flop draw: two-card runouts exactly match counted outs', () => {
    // 9h8h vs AsAd on Ah7h2c: hero needs a heart flush (not pairing the board into a villain boat)
    // or a straight. Compare to brute force, and sanity-check the textbook ~30-40% range.
    const board = parseCards('Ah7h2c');
    const villain = emptyRange();
    villain[combo('AsAd')] = 1;
    const r = handVsRange(board, hole('9h8h'), villain);
    const b = bruteHand(board, ...hole('9h8h'), villain);
    expect(r.equity).toBeCloseTo(b.equity, 12);
    expect(r.equity).toBeGreaterThan(0.2);
    expect(r.equity).toBeLessThan(0.45);
  });

  it('wheel straights and split pots on the river', () => {
    const board = parseCards('Ah2d3c4s9h');
    const villain = emptyRange();
    villain[combo('5c6c')] = 1; // six-high straight
    villain[combo('5d5h')] = 1; // wheel
    // 5s Kd: wheel; ties 5d5h, loses to 5c6c (and 5c6c has 5c: compatible).
    const r = handVsRange(board, hole('5sKd'), villain);
    expect(r.win).toBe(0);
    expect(r.tie).toBeCloseTo(0.5, 12);
    expect(r.equity).toBeCloseTo(0.25, 12);
  });

  it('a royal flush on board chops every combo', () => {
    const board = parseCards('AsKsQsJsTs');
    const rng = mulberry32(11);
    const res = equityRangeVsRange(board, randomRange(rng, 400), randomRange(rng, 400));
    expect(res.heroEquity).toBeCloseTo(0.5, 12);
    for (let i = 0; i < NUM_COMBOS; i++) if (!Number.isNaN(res.heroCombo[i])) expect(res.heroCombo[i]).toBeCloseTo(0.5, 12);
  });

  it('full ranges vs full ranges are exactly 0.5 on a flop', () => {
    const all = emptyRange().fill(1);
    const res = equityRangeVsRange(parseCards('Td6s6c'), all, all);
    expect(res.heroEquity).toBeCloseTo(0.5, 12);
    expect(res.villainEquity).toBeCloseTo(0.5, 12);
  });

  it('suit isomorphism: permuting suits of board and both ranges changes nothing', () => {
    const rng = mulberry32(2024);
    for (const boardStr of ['Ah7h2c', 'Ts9s8s', 'Kd7c2h5s', 'Qc8c4c3d2c']) {
      const board = parseCards(boardStr);
      const hero = randomRange(rng, 250);
      const villain = randomRange(rng, 450);
      const base = equityRangeVsRange(board, hero, villain);
      const perm = [2, 0, 3, 1];
      const pb = board.map((c) => permCard(c, perm));
      const pr = equityRangeVsRange(pb, permRange(hero, perm), permRange(villain, perm));
      expect(pr.heroEquity).toBeCloseTo(base.heroEquity, 10);
      for (let i = 0; i < NUM_COMBOS; i++) {
        const [a, b] = COMBO_CARDS[i];
        const j = comboIndex(permCard(a, perm), permCard(b, perm));
        const x = base.heroCombo[i];
        const y = pr.heroCombo[j];
        expect(Number.isNaN(x)).toBe(Number.isNaN(y));
        if (!Number.isNaN(x)) expect(Math.abs(x - y)).toBeLessThan(1e-10);
      }
    }
  });

  it('scaling a range by a constant does not change any equity', () => {
    const rng = mulberry32(8);
    const board = parseCards('Jc9d3s');
    const hero = randomRange(rng, 200);
    const villain = randomRange(rng, 300);
    const base = equityRangeVsRange(board, hero, villain);
    const scaled = equityRangeVsRange(board, hero.map((w) => w * 7.5), villain.map((w) => w * 0.01));
    expect(scaled.heroEquity).toBeCloseTo(base.heroEquity, 12);
    for (let i = 0; i < NUM_COMBOS; i++)
      if (!Number.isNaN(base.heroCombo[i])) expect(Math.abs(scaled.heroCombo[i] - base.heroCombo[i])).toBeLessThan(1e-10);
  });

  it('negative and NaN weights are treated as zero, inputs are not mutated', () => {
    const board = parseCards('8s7s2d');
    const rng = mulberry32(31);
    const hero = randomRange(rng, 200);
    const villain = randomRange(rng, 200);
    const clean = equityRangeVsRange(board, hero, villain);
    const h2 = hero.slice();
    h2[combo('AcAd')] = -1;
    h2[combo('KcKd')] = NaN;
    const copy = h2.slice();
    const dirty = equityRangeVsRange(board, h2, villain);
    expect(dirty.heroEquity).toBeCloseTo(clean.heroEquity, 12);
    expect(Object.is(h2[combo('KcKd')], NaN)).toBe(true);
    for (let i = 0; i < NUM_COMBOS; i++) expect(Object.is(h2[i], copy[i])).toBe(true);
  });

  it('handVsRange matches brute force with weights and blockers on flop, turn and river', () => {
    const rng = mulberry32(404);
    const cases: [string, string][] = [
      ['QhJh4c', 'AhTh'],
      ['5s5d9c', 'Ac5c'],
      ['Ks7d2c9h', '7c7h'],
      ['3c4c5c6dKh', '2c7c'],
    ];
    for (const [b, h] of cases) {
      const board = parseCards(b);
      const villain = randomRange(rng, board.length === 3 ? 40 : 300);
      // Include combos that share a card with hero so card removal is exercised.
      const [x, y] = hole(h);
      for (let c = 0; c < 52; c++) if (c !== x && c !== y && !board.includes(c)) villain[comboIndex(x, c)] = 0.5;
      const fast = handVsRange(board, [x, y], villain);
      const slow = bruteHand(board, x, y, villain);
      expect(Math.abs(fast.equity - slow.equity)).toBeLessThan(1e-12);
      expect(Math.abs(fast.win - slow.win)).toBeLessThan(1e-12);
      expect(Math.abs(fast.tie - slow.tie)).toBeLessThan(1e-12);
    }
  });

  it('is deterministic', () => {
    const rng = mulberry32(1);
    const board = parseCards('Ad8c8h');
    const hero = randomRange(rng, 300);
    const villain = randomRange(rng, 300);
    const a = equityRangeVsRange(board, hero, villain);
    const b = equityRangeVsRange(board, hero, villain);
    expect(a.heroEquity).toBe(b.heroEquity);
    for (let i = 0; i < NUM_COMBOS; i++) expect(Object.is(a.heroCombo[i], b.heroCombo[i])).toBe(true);
  });

  it('a range with every combo blocked returns NaN instead of throwing', () => {
    const board = parseCards('AsAhAd');
    const hero = emptyRange();
    hero[combo('AcKc')] = 1;
    const villain = rangeFromClasses({ AA: 1 }); // all AA combos use a board ace
    const res = equityRangeVsRange(board, hero, villain);
    expect(Number.isNaN(res.heroEquity)).toBe(true);
    expect(Number.isNaN(handVsRange(board, hole('KcKd'), villain).equity)).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// The real client/worker round trip, with an in-memory Worker that structured-clones messages and
// honours transfer lists (a transferred buffer is detached on the sending side).

type Listener = ((e: { data: unknown }) => void) | null;

class FakeWorker {
  static created = 0;
  static messages = 0;
  onmessage: Listener = null;
  onerror: ((e: { message: string }) => void) | null = null;
  private scope: { onmessage: Listener; postMessage: (m: unknown, t?: Transferable[]) => void };
  private ready: Promise<void>;
  constructor(_url: URL, _opts: unknown) {
    this.scope = {
      onmessage: null,
      postMessage: (m, t = []) => {
        const data = structuredClone(m, { transfer: t });
        queueMicrotask(() => this.onmessage?.({ data }));
      },
    };
    FakeWorker.created++;
    vi.stubGlobal('self', this.scope);
    this.ready = import('../src/equity/worker').then(() => undefined);
  }
  postMessage(m: unknown, t: Transferable[] = []): void {
    FakeWorker.messages++;
    const data = structuredClone(m, { transfer: t });
    void this.ready.then(() => this.scope.onmessage?.({ data }));
  }
  terminate(): void {}
}

describe('equity client through a worker', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('round-trips both calls, leaves inputs intact and matches the sweep', async () => {
    vi.resetModules();
    vi.stubGlobal('Worker', FakeWorker);
    const client = await import('../src/equity/client');
    const rng = mulberry32(17);
    const board = parseCards('Kh8s5c');
    const hero = randomRange(rng, 150);
    const villain = randomRange(rng, 250);
    const heroCopy = hero.slice();
    const [a, h, bad] = await Promise.allSettled([
      client.equityRangeVsRange(board, hero, villain),
      client.handVsRange(board, hole('AhKd'), villain),
      client.equityRangeVsRange(parseCards('Kh8s'), hero, villain),
    ]);
    expect(hero.length).toBe(NUM_COMBOS); // not detached
    for (let i = 0; i < NUM_COMBOS; i++) expect(Object.is(hero[i], heroCopy[i])).toBe(true);
    const direct = equityRangeVsRange(board, hero, villain);
    expect(a.status).toBe('fulfilled');
    const ra = (a as PromiseFulfilledResult<Awaited<ReturnType<typeof client.equityRangeVsRange>>>).value;
    expect(ra.heroEquity).toBe(direct.heroEquity);
    expect(ra.heroCombo).toBeInstanceOf(Float64Array);
    expect(ra.heroCombo.length).toBe(NUM_COMBOS);
    for (let i = 0; i < NUM_COMBOS; i++) expect(Object.is(ra.heroCombo[i], direct.heroCombo[i])).toBe(true);
    expect(h.status).toBe('fulfilled');
    expect((h as PromiseFulfilledResult<{ equity: number }>).value.equity).toBe(
      handVsRange(board, hole('AhKd'), villain).equity,
    );
    expect(bad.status).toBe('rejected');
    expect(FakeWorker.created).toBe(1); // one shared worker, really used
    expect(FakeWorker.messages).toBe(3);
    client.terminateEquityWorker();
  });
});
