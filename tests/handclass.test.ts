import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { cardToString, parseCards } from '../src/core/cards';
import { categoryOf, classifyHand, type HandClass, handValue } from '../src/core/handclass';
import { mulberry32, randInt } from '../src/core/rng';
import { COMBO_CARDS, NUM_COMBOS } from '../src/core/hands';
import { SLOW } from './helpers/timing';

const require = createRequire(import.meta.url);
const phe = require('phe') as { evaluateCards: (cards: string[]) => number; handRank: (v: number) => number };

const hc = (hole: string, board: string): HandClass => classifyHand(parseCards(hole), parseCards(board));

describe('made hands', () => {
  it('counts only cards in the best suited straight window', () => {
    expect(hc('8s7s', '6s5s4s').holeCardsUsed).toBe(2);
    expect(hc('As2s', '3s4s5s2d').holeCardsUsed).toBe(2);
    expect(hc('9s3s', '8s7s6s5s').holeCardsUsed).toBe(1);
    expect(hc('9s8h', '8s7s6s5s').holeCardsUsed).toBe(1);
    expect(hc('2s3c', '9s8s7s6s5s').holeCardsUsed).toBe(0);
  });

  it('top pair kicker grading on an ace-high board', () => {
    expect(hc('AhKd', 'As7c2d')).toMatchObject({ made: 'top_pair', kicker: 'top', defaultGroup: 'value' });
    expect(hc('AhQd', 'As7c2d')).toMatchObject({ made: 'top_pair', kicker: 'good' });
    expect(hc('AhJd', 'As7c2d')).toMatchObject({ made: 'top_pair', kicker: 'good' });
    expect(hc('AhTd', 'As7c2d')).toMatchObject({ made: 'top_pair', kicker: 'weak', defaultGroup: 'medium' });
    expect(hc('Ah5d', 'As7c2d').kicker).toBe('weak');
    // with the king on board, the queen is the top kicker
    expect(hc('AhQd', 'AsKc5d')).toMatchObject({ made: 'top_pair', kicker: 'top' });
    expect(hc('AhJd', 'AsKc5d').kicker).toBe('good');
  });

  it('top pair kicker grading on a king-high board', () => {
    expect(hc('KhAd', 'Ks7c2d').kicker).toBe('top');
    expect(hc('KhQd', 'Ks7c2d').kicker).toBe('good');
    expect(hc('KhTd', 'Ks7c2d').kicker).toBe('weak');
    expect(hc('KhQd', 'Ks7c2d').label).toBe('top pair, good kicker');
  });

  it('second, third and bottom pair; pocket pairs', () => {
    expect(hc('7h6d', 'Ks7c2d').made).toBe('second_pair');
    expect(hc('2h3d', 'Ks7c2d').made).toBe('bottom_pair');
    expect(hc('5h3d', 'Ks9c7d5c').madeDetail).toBe('bottom pair');
    expect(hc('7h3d', 'Ks9c7d5c').madeDetail).toBe('third pair');
    expect(hc('9d9c', 'Ks7h2d')).toMatchObject({ made: 'pocket_pair_below_top', defaultGroup: 'medium' });
    expect(hc('5d5c', 'Ks7h2d')).toMatchObject({ made: 'pocket_pair_below_top', defaultGroup: 'weak' });
    expect(hc('3d3c', 'Ks7h4d')).toMatchObject({ made: 'underpair', defaultGroup: 'weak' });
    expect(hc('QdQc', 'Js7h2d')).toMatchObject({ made: 'overpair', defaultGroup: 'value' });
  });

  it('overpair and pairs on a paired board', () => {
    expect(hc('KdKc', '7s7h2d')).toMatchObject({ made: 'overpair', madeDetail: 'overpair (board paired)' });
    expect(hc('AdAc', '7s7h2d').made).toBe('overpair');
    expect(hc('9d9c', 'TsTh4d').made).toBe('pocket_pair_below_top');
    expect(hc('AdKc', '7s7h2d')).toMatchObject({ made: 'ace_high', defaultGroup: 'weak' });
    expect(hc('AdKc', '7s7h2d').draws).toContain('overcards');
    expect(hc('Qd9c', '7s7h2d').made).toBe('no_pair');
    // the hero's only pair is the board pair: not credited
    expect(hc('Qd9c', '7s7h2d').madeDetail).toContain('board paired');
  });

  it('top pair with the board paired is top pair, not two pair', () => {
    const r = hc('KhQd', 'Ks7c7d');
    expect(r).toMatchObject({ made: 'top_pair', kicker: 'good' });
    expect(r.madeDetail).toBe('top pair, good kicker (board paired)');
    expect(hc('7h6d', 'KsKc7d').made).toBe('second_pair');
  });

  it('sets, trips, full houses and quads', () => {
    expect(hc('7c7d', 'Ks7h2d')).toMatchObject({ made: 'set', madeDetail: 'middle set' });
    expect(hc('KcKd', 'Ks7h2d').madeDetail).toBe('top set');
    expect(hc('2c2h', 'Ks7h2d').madeDetail).toBe('bottom set');
    expect(hc('7d3c', '7s7h2d')).toMatchObject({ made: 'trips', kicker: 'weak' });
    expect(hc('Ad7c', '7s7h2d')).toMatchObject({ made: 'trips', kicker: 'top' });
    expect(hc('2d2c', '7s7h2d').made).toBe('full_house');
    expect(hc('7d2c', '7s7h2d').made).toBe('full_house');
    expect(hc('7d7c', '7s7h2d').made).toBe('quads');
    // trips on board: AK is just ace high with the best kicker
    expect(hc('AdKc', '7s7h7d').made).toBe('ace_high');
    expect(hc('QdQc', '7s7h7d').made).toBe('full_house');
  });

  it('two pair kinds and counterfeits', () => {
    expect(hc('Kd7c', 'Ks7h2d').madeDetail).toBe('top two pair');
    expect(hc('Kd2c', 'Ks7h2d').madeDetail).toBe('top and bottom pair');
    expect(hc('7d2c', 'Ks7h2d').madeDetail).toBe('bottom two pair');
    expect(hc('6d5c', '6s5h2d').made).toBe('two_pair');
    // a lower board pair does not counterfeit 65
    expect(hc('6d5c', '6s5h2d2c').made).toBe('two_pair');
    // a higher board pair does: the 5s no longer play, the hero is left with a pair of sixes
    expect(hc('6d5c', '6s5h2dKcKd')).toMatchObject({ made: 'second_pair', defaultGroup: 'medium' });
    // turn boards with four ranks: labels name both pairs
    expect(hc('Kd9c', 'Ks9h7d2c').madeDetail).toBe('top two pair');
    expect(hc('9d7c', 'Ks9h7d2c').madeDetail).toBe('second and third pair');
    expect(hc('Kd7c', 'Ks9h7d2c').madeDetail).toBe('top and third pair');
    expect(hc('Kd2c', 'Ks9h7d2c').madeDetail).toBe('top and bottom pair');
    expect(hc('7d2c', 'Ks9h7d2c').madeDetail).toBe('bottom two pair');
    // double-paired board above a pocket pair: counterfeited completely
    const c = hc('4s4c', '9s9h5d5c');
    expect(c.made).toBe('no_pair');
    expect(c.madeDetail).toContain('counterfeited');
  });

  it('straights: wheels, nut and non-nut, one-card straights', () => {
    expect(hc('5h4d', 'As3c2d')).toMatchObject({ made: 'straight', nutStraight: true });
    expect(hc('Ah4d', '5s3c2d')).toMatchObject({ made: 'straight', nutStraight: false });
    expect(hc('6h4d', '5s3c2d')).toMatchObject({ made: 'straight', nutStraight: true });
    const one = hc('Ts2c', '9s8h7d6c');
    expect(one).toMatchObject({ made: 'straight', holeCardsUsed: 1, nutStraight: false, defaultGroup: 'medium' });
    expect(one.madeDetail).toContain('one card');
    expect(hc('JsTc', '9s8h7d2c')).toMatchObject({ made: 'straight', nutStraight: true, holeCardsUsed: 2 });
    expect(hc('KcQc', 'AsJdTh3c')).toMatchObject({ made: 'straight', nutStraight: true });
    // a straight on a four-flush board is only medium
    expect(hc('Tc2d', '9s8s7s6s').defaultGroup).toBe('medium');
  });

  it('flushes: nut, high, low, one or two cards, paired boards', () => {
    expect(hc('Ah3h', 'Kh9h5c2h')).toMatchObject({ made: 'flush', flushGrade: 'nut', holeCardsUsed: 2 });
    const paired = hc('Ah3h', 'Kh9h5c5d2h');
    expect(paired).toMatchObject({ made: 'flush', flushGrade: 'nut', defaultGroup: 'value' });
    expect(paired.madeDetail).toContain('board paired');
    // with the ace on board, the king is the nut flush
    expect(hc('Kh3c', 'Ah9h5h2h').flushGrade).toBe('nut');
    expect(hc('Qh3c', 'Ah9h5h2h').flushGrade).toBe('high');
    const low = hc('4h3c', 'Kh9h7h2h');
    expect(low).toMatchObject({ made: 'flush', flushGrade: 'low', holeCardsUsed: 1, defaultGroup: 'medium' });
    // five-flush board with a lower card: the board plays
    expect(hc('2h3c', 'AhKhQh9h5h').made).toBe('board_plays');
    expect(hc('Jh3c', 'AhKhQh9h5h')).toMatchObject({ made: 'flush', flushGrade: 'nut' });
  });

  it('straight flush and the board playing', () => {
    expect(hc('9s8s', '7s6s5sKd').made).toBe('straight_flush');
    expect(hc('Ac2d', '5s6d7h8c9s').made).toBe('board_plays');
    expect(hc('Tc2d', '5s6d7h8c9s').made).toBe('straight');
  });

  it('high card', () => {
    expect(hc('AdQc', 'Ks7h2d').made).toBe('ace_high');
    expect(hc('KdQc', 'As7h2d').made).toBe('king_high');
    expect(hc('9d8c', 'As7h2d').made).toBe('no_pair');
  });
});

describe('draws', () => {
  it('flush draws, nut flush draws and backdoors', () => {
    const fd = hc('QhJh', 'Ks7h2h');
    expect(fd.draws).toContain('flush_draw');
    expect(fd.outs).toBe(9);
    expect(fd.defaultGroup).toBe('draw');
    expect(hc('Ah5h', 'Ks7h2h').draws).toContain('nut_flush_draw');
    expect(hc('AhTc', 'Ks7h2h').draws).toEqual(expect.arrayContaining(['backdoor_flush_draw']));
    expect(hc('AhTc', 'Ks7h2h').outs).toBe(0);
    // two suited hole cards and one on board
    expect(hc('9h8h', 'Ks7c2h').draws).toContain('backdoor_flush_draw');
    // no backdoors on the turn
    expect(hc('AhTc', 'Ks7h2h3c').draws).not.toContain('backdoor_flush_draw');
  });

  it('draws on monotone flops', () => {
    const nfd = hc('As2c', 'Ks7s4s');
    expect(nfd.draws).toContain('nut_flush_draw');
    expect(nfd.oneCardFlushDraw).toBe(true);
    expect(nfd.outs).toBe(9);
    // the ace is on the board: the king is the nut flush draw
    expect(hc('KsQc', 'As9s4s').draws).toContain('nut_flush_draw');
    expect(hc('5s2c', 'As9s4s').draws).toContain('flush_draw');
    // open-ender with no spade: Js and 6s make four spades on board, so 6 clean outs
    const oe = hc('Td9c', '8s7s2s');
    expect(oe.draws).toContain('oesd');
    expect(oe.outs).toBe(6);
    expect(hc('QhJh', 'Ks7s4s').draws).not.toContain('flush_draw');
  });

  it('straight outs that put four of a suit on the turn board are not counted', () => {
    const r = hc('9c8d', 'Ts7s2sKd');
    expect(r.draws).toContain('oesd');
    expect(r.outs).toBe(6);
    // with the flush card in hand those cards count as flush outs instead
    const combo = hc('9s8d', 'Ts7s2sKd');
    expect(combo.draws).toEqual(expect.arrayContaining(['flush_draw', 'oesd', 'combo_draw']));
    expect(combo.outs).toBe(9 + 6);
  });

  it('no clean straight outs on a four-flush board without a card of the suit', () => {
    const r = hc('9c8d', 'Ts7s2s4s');
    expect(r.draws).toContain('oesd');
    expect(r.outs).toBe(0);
    expect(r.defaultGroup).toBe('air');
  });

  it('open-enders, double gutshots and gutshots', () => {
    expect(hc('9h8c', 'Ts7h2d')).toMatchObject({ outs: 8, defaultGroup: 'draw' });
    expect(hc('9h8c', 'Ts7h2d').draws).toContain('oesd');
    expect(hc('Jh8c', '9s7h5d').draws).toContain('double_gutshot');
    expect(hc('Jh8c', '9s7h5d').outs).toBe(8);
    expect(hc('8h6c', 'Ts7h4d').draws).toContain('double_gutshot');
    expect(hc('9h8c', 'Js7h2d')).toMatchObject({ outs: 4, defaultGroup: 'air' });
    expect(hc('9h8c', 'Js7h2d').draws).toContain('gutshot');
    // wheel draws: A-2-3-4 is one-ended
    expect(hc('Ah2c', '4s3h9d').draws).toContain('gutshot');
    expect(hc('5h2c', '4s3h9d').draws).toContain('oesd');
    // J-Q-K-A needs a ten only
    expect(hc('AhKc', 'QsJh4d').draws).toContain('gutshot');
  });

  it('flags draws to the low end of the straight', () => {
    const idiot = hc('6h5c', '9s8d2c');
    expect(idiot.draws).toContain('gutshot');
    expect(idiot.weakStraightDraw).toBe(true);
    expect(idiot.label).toContain('low end');
    const good = hc('JhTc', '8s7d2c');
    expect(good.draws).toContain('gutshot');
    expect(good.weakStraightDraw).toBe(false);
  });

  it('combo draws dedupe overlapping outs', () => {
    const r = hc('QsJs', 'Th9s3s');
    expect(r.draws).toEqual(expect.arrayContaining(['flush_draw', 'oesd', 'combo_draw', 'overcards']));
    expect(r.outs).toBe(15);
    const nfd = hc('AhKh', 'QhJh4c');
    expect(nfd.draws).toEqual(expect.arrayContaining(['nut_flush_draw', 'gutshot', 'combo_draw']));
    expect(nfd.outs).toBe(12);
  });

  it('backdoor straight draws (flop only)', () => {
    expect(hc('QdJc', 'Ks7c2h').draws).toContain('backdoor_straight_draw');
    expect(hc('Ah5c', 'Ks7h2h').draws).toContain('backdoor_straight_draw');
    expect(hc('QdJc', 'Ks7c2h4d').draws).not.toContain('backdoor_straight_draw');
    expect(hc('9h8c', 'Ts7h2d').draws).not.toContain('backdoor_straight_draw');
  });

  it('no draws on the river or with a made full house', () => {
    expect(hc('QsJs', 'Th9s3s2d4c').draws).toEqual([]);
    expect(hc('2d2c', '7s7h2d').draws).toEqual([]);
  });

  it('labels read like poker language', () => {
    expect(hc('Ah7h', 'As8h3h'.slice(0, 4) + '3c').label).toBe('top pair, weak kicker + backdoor flush draw');
    expect(hc('QsJs', 'Th9s3s').label).toBe('flush draw + open-ended straight draw + two overcards (combo draw)');
    expect(hc('9d9c', 'Ks7h2d').label).toBe('pocket pair below the top card');
  });

  it('groups at SPR ~4.5', () => {
    expect(hc('KhTh', 'Ks7h2h').defaultGroup).toBe('value'); // weak top pair + flush draw
    expect(hc('7h6h', 'Ks7h2h').defaultGroup).toBe('draw'); // second pair + flush draw
    expect(hc('AsKd', 'QsJh8c').defaultGroup).toBe('weak'); // ace high + gutshot
    expect(hc('KcKd', 'QhJh9h8h').defaultGroup).toBe('medium'); // overpair on a four-flush board
    // top pair or overpair with no card of the suit on a monotone flop or three-flush turn
    expect(hc('AdKc', 'Ks7s2s').defaultGroup).toBe('medium');
    expect(hc('AsKc', 'Ks7s2s').defaultGroup).toBe('value');
    expect(hc('QdQc', 'Js7s4s').defaultGroup).toBe('medium');
    expect(hc('AdKc', 'Ks7h2h9h').defaultGroup).toBe('medium');
    expect(hc('AdKc', 'Ks7h2c9h').defaultGroup).toBe('value');
    // sets and two pair stay value on wet boards
    expect(hc('7d7c', 'Ks7s2s').defaultGroup).toBe('value');
    expect(hc('KhKd', 'QhJh9h8h')).toMatchObject({ made: 'flush', flushGrade: 'high', defaultGroup: 'value' });
  });
});

describe('cross-check against phe', () => {
  // phe ranks: 0 straight flush ... 8 high card. Ours: 8 straight flush ... 0 high card.
  const CAT_OF_MADE: Record<string, number> = {
    straight_flush: 8,
    quads: 7,
    full_house: 6,
    flush: 5,
    straight: 4,
    set: 3,
    trips: 3,
    two_pair: 2,
  };

  it('hand values agree with phe on category and order (5, 6 and 7 cards)', () => {
    const rng = mulberry32(2024);
    for (const n of [5, 6, 7]) {
      let prev: { mine: number; theirs: number } | null = null;
      for (let i = 0; i < 15000; i++) {
        const deck = Array.from({ length: 52 }, (_, k) => k);
        const cards: number[] = [];
        for (let k = 0; k < n; k++) cards.push(deck.splice(randInt(rng, deck.length), 1)[0]);
        const mine = handValue(cards);
        const theirs = phe.evaluateCards(cards.map(cardToString));
        expect(categoryOf(mine)).toBe(8 - phe.handRank(theirs));
        if (prev) expect(Math.sign(mine - prev.mine)).toBe(Math.sign(prev.theirs - theirs));
        prev = { mine, theirs };
      }
    }
  });

  it('made kinds match the evaluated category on random deals', () => {
    const rng = mulberry32(99);
    for (let i = 0; i < 20000; i++) {
      const deck = Array.from({ length: 52 }, (_, k) => k);
      const n = 3 + (i % 3);
      const cards: number[] = [];
      for (let k = 0; k < n + 2; k++) cards.push(deck.splice(randInt(rng, deck.length), 1)[0]);
      const r = classifyHand(cards.slice(0, 2), cards.slice(2));
      const cat = 8 - phe.handRank(phe.evaluateCards(cards.map(cardToString)));
      if (r.made in CAT_OF_MADE) expect(cat).toBe(CAT_OF_MADE[r.made]);
      if (['overpair', 'top_pair', 'second_pair', 'bottom_pair', 'underpair', 'pocket_pair_below_top'].includes(r.made))
        expect([1, 2]).toContain(cat);
      if (r.made === 'board_plays') expect(cat).toBeGreaterThanOrEqual(4);
      if (n === 5) expect(r.draws).toEqual([]);
      expect(r.label.length).toBeGreaterThan(0);
      expect(r.outs).toBeGreaterThanOrEqual(0);
      expect(r.outs).toBeLessThanOrEqual(21);
    }
  });
});

describe('performance', () => {
  it('classifies every combo on many flops and turns quickly', () => {
    const rng = mulberry32(5);
    const boards: number[][] = [];
    for (let i = 0; i < 200; i++) {
      const deck = Array.from({ length: 52 }, (_, k) => k);
      const b: number[] = [];
      for (let k = 0; k < (i % 2 ? 4 : 3); k++) b.push(deck.splice(randInt(rng, deck.length), 1)[0]);
      boards.push(b);
    }
    let count = 0;
    const t0 = performance.now();
    for (const b of boards) {
      for (let ci = 0; ci < NUM_COMBOS; ci++) {
        const [x, y] = COMBO_CARDS[ci];
        if (b.includes(x) || b.includes(y)) continue;
        classifyHand([x, y], b);
        count++;
      }
    }
    const ms = performance.now() - t0;
    console.log(`classifyHand: ${count} hands in ${ms.toFixed(0)} ms (${((ms / count) * 1000).toFixed(1)} µs/hand, ${(ms / boards.length).toFixed(1)} ms per board)`);
    expect(ms / boards.length).toBeLessThan(100 * SLOW);
  });
});
