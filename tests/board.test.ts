import { describe, expect, it } from 'vitest';
import {
  ALL_CANONICAL_FLOPS,
  BOARD_TYPE_IDS,
  type BoardTypeId,
  boardTypeFrequencies,
  canonicalFlop,
  canonicalFlopKey,
  canonicalFlopsOfType,
  classifyFlop,
  classifyTurn,
  flopFeatures,
  randomFlop,
  randomRawFlopOfCanonical,
  SUIT_PERMS,
  straightDrawPairs,
  turnBoardFeatures,
} from '../src/core/board';
import { type Card, cardsToString, makeCard, parseCard, parseCards, rankOf, suitOf } from '../src/core/cards';
import { mulberry32 } from '../src/core/rng';
import boardTypes from '../content/boards/board-types.json';
import { SLOW } from './timing';

/** "A72r" style shorthand: r = rainbow, t = two-tone (first two cards suited), m = monotone. */
function flop(s: string): Card[] {
  if (s.length === 6) return parseCards(s);
  const ranks = s.slice(0, 3);
  const kind = s[3] ?? 'r';
  const suits = kind === 'm' ? 'hhh' : kind === 't' ? 'hhc' : 'shd';
  return parseCards(ranks[0] + suits[0] + ranks[1] + suits[1] + ranks[2] + suits[2]);
}

function allRawFlops(): Card[][] {
  const out: Card[][] = [];
  for (let a = 2; a < 52; a++) for (let b = 1; b < a; b++) for (let c = 0; c < b; c++) out.push([a, b, c]);
  return out;
}

describe('canonical flops', () => {
  it('has exactly 1755 canonical flops with weights summing to 22100', () => {
    expect(ALL_CANONICAL_FLOPS.length).toBe(1755);
    expect(ALL_CANONICAL_FLOPS.reduce((s, f) => s + f.weight, 0)).toBe(22100);
    expect(new Set(ALL_CANONICAL_FLOPS.map((f) => f.key)).size).toBe(1755);
  });

  it('weights match suit-pattern counts', () => {
    const w = (s: string): number => ALL_CANONICAL_FLOPS.find((f) => f.key === canonicalFlopKey(flop(s)))!.weight;
    expect(w('A72r')).toBe(24);
    expect(w('A72m')).toBe(4);
    expect(w('AhKs8h')).toBe(12);
    expect(w('7s7h2d')).toBe(12); // pair suits 6 ways x 2 kicker suits outside the pair
    expect(w('7s7h2h')).toBe(12); // kicker shares a suit with one of the pair
    expect(w('2s2h2d')).toBe(4);
  });

  it('canonical form is invariant to suit relabelling and card order', () => {
    const rng = mulberry32(7);
    for (let i = 0; i < 2000; i++) {
      const cards = randomFlop(rng);
      const p = SUIT_PERMS[i % 24];
      const moved = [cards[2], cards[0], cards[1]].map((c) => makeCard(rankOf(c), p[suitOf(c)]));
      expect(canonicalFlopKey(moved)).toBe(canonicalFlopKey(cards));
    }
    expect(cardsToString(canonicalFlop(parseCards('2dAh7c')))).toBe('As7h2d');
    expect(canonicalFlopKey(parseCards('AhKs8h'))).toBe(canonicalFlopKey(parseCards('AdKc8d')));
    expect(canonicalFlopKey(parseCards('AhKs8h'))).not.toBe(canonicalFlopKey(parseCards('AhKh8s')));
  });

  it('random raw flop of a canonical flop is uniform over its versions and avoids dead cards', () => {
    const canon = canonicalFlop(parseCards('AhKs8h'));
    const rng = mulberry32(42);
    const counts = new Map<string, number>();
    const N = 24000;
    for (let i = 0; i < N; i++) {
      const f = randomRawFlopOfCanonical(canon, rng)!;
      const k = [...f].sort((a, b) => b - a).join(',');
      counts.set(k, (counts.get(k) ?? 0) + 1);
      expect(canonicalFlopKey(f)).toBe(canonicalFlopKey(canon));
    }
    expect(counts.size).toBe(12);
    for (const n of counts.values()) expect(Math.abs(n - N / 12)).toBeLessThan(200);

    const dead = parseCards('AsAh');
    for (let i = 0; i < 500; i++) {
      const f = randomRawFlopOfCanonical(canon, rng, dead)!;
      expect(f.some((c) => dead.includes(c))).toBe(false);
    }
    expect(randomRawFlopOfCanonical(canonicalFlop(parseCards('AsAhAd')), rng, parseCards('AcAs'))).toBeNull();
  });

  it('randomFlop deals flops with natural frequencies, by type and around dead cards', () => {
    const rng = mulberry32(1);
    const freq = boardTypeFrequencies();
    const counts = Object.fromEntries(BOARD_TYPE_IDS.map((t) => [t, 0])) as Record<BoardTypeId, number>;
    const N = 40000;
    for (let i = 0; i < N; i++) counts[classifyFlop(randomFlop(rng))]++;
    for (const t of BOARD_TYPE_IDS) expect(Math.abs(counts[t] / N - freq[t])).toBeLessThan(0.006);

    for (const t of BOARD_TYPE_IDS) {
      for (let i = 0; i < 20; i++) {
        const dead = parseCards('AsKd');
        const f = randomFlop(rng, t, dead);
        expect(classifyFlop(f)).toBe(t);
        expect(f.some((c) => dead.includes(c))).toBe(false);
        expect(new Set(f).size).toBe(3);
      }
    }
  });
});

describe('flop features', () => {
  it('reads suit pattern, pairing and ranks', () => {
    const f = flopFeatures(flop('AhKs8h'));
    expect(f.ranks).toEqual([12, 11, 6]);
    expect(f.highCard).toBe(12);
    expect(f.suitPattern).toBe('twotone');
    expect(f.broadwayCount).toBe(2);
    expect(f.wheelCount).toBe(1);
    expect(flopFeatures(flop('A72r')).suitPattern).toBe('rainbow');
    expect(flopFeatures(flop('A72m')).suitPattern).toBe('monotone');
    expect(flopFeatures(flop('7s7h2d')).paired).toBe(true);
    expect(flopFeatures(flop('2s2h2d')).trips).toBe(true);
    expect(flopFeatures(flop('K72r')).gaps).toEqual([6, 5]);
  });

  it('counts straights possible with two hole cards', () => {
    expect(flopFeatures(flop('987r')).straightsPossible).toBe(3);
    expect(flopFeatures(flop('865r')).straightsPossible).toBe(2);
    expect(flopFeatures(flop('K72r')).straightsPossible).toBe(0);
    expect(flopFeatures(flop('A54r')).straightsPossible).toBe(1);
    expect(flopFeatures(flop('AKQr')).straightsPossible).toBe(1);
    expect(flopFeatures(flop('7s7h6d')).straightsPossible).toBe(0);
  });

  it('measures straight-draw density', () => {
    expect(flopFeatures(flop('K72r')).straightDrawPairs).toBe(0);
    expect(flopFeatures(flop('987r')).straightDrawPairs).toBeGreaterThan(10);
    // 9-8-x: T7/76/JT give open-enders, 6x/Jx gutshot combos do not count
    expect(straightDrawPairs((1 << 7) | (1 << 6) | (1 << 0))).toBeGreaterThanOrEqual(3);
  });

  it('separates static from dynamic boards', () => {
    expect(flopFeatures(flop('K72r')).texture).toBe('static');
    expect(flopFeatures(flop('A72r')).texture).toBe('static');
    expect(flopFeatures(flop('7s7h2d')).texture).toBe('static');
    expect(flopFeatures(flop('K72t')).texture).toBe('dynamic');
    expect(flopFeatures(flop('987r')).texture).toBe('dynamic');
    expect(flopFeatures(flop('A54r')).texture).toBe('dynamic');
  });
});

describe('board types', () => {
  const expected: [string, BoardTypeId][] = [
    ['A72r', 'ace_high_rainbow'],
    ['AK5r', 'ace_high_rainbow'],
    ['A98r', 'ace_high_rainbow'],
    ['A72t', 'ace_high_twotone'],
    ['AhKs8h', 'ace_high_twotone'],
    ['A54r', 'ace_wheel'],
    ['A32t', 'ace_wheel'],
    ['A65r', 'ace_high_rainbow'],
    ['AsKsJc', 'three_broadway'],
    ['AKQr', 'three_broadway'],
    ['AsQhTd', 'three_broadway'],
    ['QsJhTd', 'three_broadway'],
    ['A98t', 'ace_high_twotone'],
    ['AT9r', 'ace_high_rainbow'],
    ['K72r', 'king_high_rainbow'],
    ['KQ5r', 'king_high_rainbow'],
    ['K72t', 'king_high_twotone'],
    ['KhQh9c', 'high_connected'],
    ['KhQhJc', 'three_broadway'],
    ['KsQhJd', 'three_broadway'],
    ['KsTh9d', 'high_connected'],
    ['QsJh8d', 'high_connected'],
    ['QsTh9d', 'high_connected'],
    ['Q87r', 'queen_high_rainbow'],
    ['Q83r', 'queen_high_rainbow'],
    ['Q83t', 'queen_high_twotone'],
    ['Q98r', 'high_connected'],
    ['J72r', 'jack_ten_high_rainbow'],
    ['T52t', 'jack_ten_high_twotone'],
    ['JT9r', 'middle_connected_rainbow'],
    ['T98t', 'middle_connected_twotone'],
    ['983r', 'middle_gapped_rainbow'],
    ['962t', 'middle_gapped_twotone'],
    ['732r', 'middle_gapped_rainbow'],
    ['J98r', 'middle_connected_rainbow'],
    ['6s5h2d', 'low_connected'],
    ['AhKhQh', 'monotone_high'],
    ['7s6s6h', 'paired_low'],
    ['865r', 'middle_connected_rainbow'],
    ['7s6s5c', 'middle_connected_twotone'],
    ['987m', 'monotone_low'],
    ['543r', 'low_connected'],
    ['642t', 'low_connected'],
    ['2s2h2d', 'trips'],
    ['AsAhAd', 'trips'],
    ['7s7h2d', 'paired_low'],
    ['9s9h8d', 'paired_low'],
    ['KsKh5d', 'paired_high'],
    ['As3h3d', 'paired_high'],
    ['Ks7h7d', 'paired_high'],
    ['QsQh4d', 'paired_middle'],
    ['Ts9h9d', 'paired_middle'],
    ['AhTh4h', 'monotone_high'],
    ['QhJhTh', 'monotone_high'],
    ['JhTh4h', 'monotone_low'],
  ];
  it.each(expected)('%s -> %s', (s, type) => {
    expect(classifyFlop(flop(s))).toBe(type);
  });

  it('classifies every raw flop, consistently with its canonical flop', () => {
    const seen = new Set<BoardTypeId>();
    for (const f of allRawFlops()) {
      const t = classifyFlop(f);
      expect(BOARD_TYPE_IDS).toContain(t);
      seen.add(t);
      expect(classifyFlop([f[1], f[2], f[0]])).toBe(t);
    }
    for (const c of ALL_CANONICAL_FLOPS) expect(c.type).toBe(classifyFlop(c.cards));
    expect(seen.size).toBe(BOARD_TYPE_IDS.length);
    // equal canonical key => equal type
    const typeByKey = new Map<number, BoardTypeId>();
    for (const f of allRawFlops()) {
      const k = canonicalFlopKey(f);
      const t = classifyFlop(f);
      if (typeByKey.has(k)) expect(typeByKey.get(k)).toBe(t);
      else typeByKey.set(k, t);
    }
  });

  it('every type has a decent share of flops (distribution report)', () => {
    const freq = boardTypeFrequencies();
    const lines = BOARD_TYPE_IDS.map(
      (t) =>
        `${t.padEnd(26)} ${(freq[t] * 100).toFixed(2).padStart(5)}%  ${String(Math.round(freq[t] * 22100)).padStart(5)} raw  ${String(canonicalFlopsOfType(t).length).padStart(4)} canonical`,
    );
    console.log('Board type distribution (raw-flop frequency):\n' + lines.join('\n'));
    expect(Object.values(freq).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 10);
    for (const t of BOARD_TYPE_IDS) {
      if (t === 'trips') expect(freq[t]).toBeCloseTo(52 / 22100, 10);
      else expect(freq[t]).toBeGreaterThanOrEqual(0.015);
      expect(freq[t]).toBeLessThan(0.1);
    }
    expect(canonicalFlopsOfType('trips').length).toBe(13);
  });

  it('classifyFlop is fast', () => {
    const flops = allRawFlops();
    const t0 = performance.now();
    let n = 0;
    for (let rep = 0; rep < 5; rep++) for (const f of flops) n += classifyFlop(f).length;
    const ms = (performance.now() - t0) / 5;
    console.log(`classifyFlop over 22100 raw flops: ${ms.toFixed(1)} ms`);
    expect(n).toBeGreaterThan(0);
    expect(ms).toBeLessThan(200 * SLOW);
  });
});

describe('board-types.json content', () => {
  const types = boardTypes.types;
  it('has exactly the board type ids, in order', () => {
    expect(types.map((t) => t.id)).toEqual([...BOARD_TYPE_IDS]);
  });
  it('every type has a name, description, 2-4 notes and examples of its own type', () => {
    for (const t of types) {
      expect(t.name.length).toBeGreaterThan(3);
      expect(t.description.length).toBeGreaterThan(20);
      expect(t.notes.length).toBeGreaterThanOrEqual(2);
      expect(t.notes.length).toBeLessThanOrEqual(4);
      expect(t.examples.length).toBeGreaterThanOrEqual(2);
      for (const ex of t.examples) expect(classifyFlop(parseCards(ex))).toBe(t.id);
    }
  });
  it('is plain teaching content with no references or links', () => {
    const text = JSON.stringify(boardTypes).toLowerCase();
    for (const bad of ['http', 'www.', 'book', 'coach', 'course', 'according to']) expect(text).not.toContain(bad);
  });
});

describe('turn classification', () => {
  const tags = (f: string, t: string) => classifyTurn(parseCards(f), parseCard(t));

  it('blanks', () => {
    expect(tags('Ks7h2d', '3c').tags).toContain('blank');
    expect(tags('Ks7h2d', '3c').tags).toContain('low_card');
    expect(tags('As8h3d', 'Jc').tags).toEqual(['blank', 'broadway']);
  });
  it('overcards and aces', () => {
    expect(tags('Ks7h2d', 'Ac').tags).toEqual(expect.arrayContaining(['overcard', 'ace', 'broadway']));
    expect(tags('Ks7h2d', 'Ac').tags).not.toContain('blank');
    expect(tags('9s6h2d', 'Qc').tags).toEqual(expect.arrayContaining(['overcard', 'broadway']));
    expect(tags('Ts5h2d', 'Jc').tags).toContain('overcard');
  });
  it('board pairs with position', () => {
    expect(tags('Ks7h2d', 'Kc')).toEqual({ tags: ['board_pair'], pairs: 'top' });
    expect(tags('Ks7h2d', '7c').pairs).toBe('middle');
    expect(tags('Ks7h2d', '2c').pairs).toBe('bottom');
    expect(tags('Ks7h2d', '2c').tags).not.toContain('low_card');
  });
  it('flush changes', () => {
    expect(tags('Ks7h2h', '9h').tags).toContain('flush_completes');
    expect(tags('Ks7h2d', '9h').tags).toContain('flush_draw_appears');
    expect(tags('Ks7h2h', '9c').tags).not.toContain('flush_draw_appears');
    expect(tags('Kh7h2h', '9h').tags).toContain('four_flush');
  });
  it('straight changes', () => {
    expect(tags('9s6h2d', '7c').tags).toEqual(expect.arrayContaining(['straight_completes', 'straight_draw_heavy']));
    expect(tags('Ks7h2d', '8c').tags).not.toContain('straight_completes');
    expect(tags('Ts9h3d', '8c').tags).toContain('straight_completes');
    expect(tags('9s8h7d', '6c').tags).toContain('four_straight');
    expect(tags('Ks7h2d', 'Qc').tags).not.toContain('straight_completes');
    expect(tags('Ks7h2d', '8c').tags).toContain('blank');
  });
  it('turn board features', () => {
    const f = turnBoardFeatures(parseCards('Kh7h2h9h'));
    expect(f.fourFlush).toBe(true);
    expect(f.flushPossible).toBe(true);
    const g = turnBoardFeatures(parseCards('9s8h7d6c'));
    expect(g.fourStraight).toBe(true);
    expect(g.straightsPossible).toBeGreaterThan(2);
    const h = turnBoardFeatures(parseCards('KsKh7s7c'));
    expect(h.twoPair).toBe(true);
    expect(h.flushDraws).toBe(1);
    expect(turnBoardFeatures(parseCards('Ks7h2d3c')).paired).toBe(false);
  });
});
