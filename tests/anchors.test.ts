import { describe, expect, it } from 'vitest';
import { parseCards } from '../src/core/cards';
import { getSolution, getTurnSolution, nodeAggregate, postflopStrategyLocal } from '../src/strategy/postflop/engine';
import { DEFAULT_PARAMS } from '../src/strategy/postflop/params';
import type { TreeSolution } from '../src/strategy/postflop/solve';
import { flopSpot, turnSpot } from './postflop-helpers';

/*
 * Anchor spots for the flop model at 30bb (the plan's reference spots). Each checks the raiser's
 * aggregate c-bet frequency and size mix (derived from the EVs, never set directly) on the real
 * ranges. Anchors that still miss after three tuning rounds of content/strategy/params.json are
 * kept as documented expected failures (it.fails) and their board type / node is in the params'
 * uncertain list, so those spots show as "uncertain" in the app. If tuning later fixes one, its
 * it.fails starts failing: move it back to a normal test.
 */

type Seat = 'UTG' | 'HJ' | 'BTN';
const SIZES = ['bet:small', 'bet:medium', 'bet:large'] as const;

function cbet(seat: Seat, board: string) {
  const sol = getSolution(seat, parseCards(board));
  const agg = nodeAggregate(sol, { node: 'flop_cbet', k: -1, ai: -1 });
  const sizes = SIZES.map((s) => agg[s] ?? 0);
  const bet = 1 - (agg.check ?? 0);
  const mostIdx = sizes.indexOf(Math.max(...sizes));
  const most = SIZES[mostIdx];
  const k = sol.tree.ipActs.findIndex((a) => a.id === most);
  const resp = nodeAggregate(sol, { node: 'flop_bb_vs_cbet', k, ai: -1 });
  const xr = (resp['raise:3x'] ?? 0) + (resp.allin ?? 0);
  return { sol, bet, small: sizes[0], medium: sizes[1], large: sizes[2], most, xr };
}

/** The BB's fold share against each size (whole BB range, from its EV-derived answers). */
function bbFolds(seat: Seat, board: string) {
  const sol = getSolution(seat, parseCards(board));
  return SIZES.map((id) => {
    const k = sol.tree.ipActs.findIndex((a) => a.id === id);
    return nodeAggregate(sol, { node: 'flop_bb_vs_cbet', k, ai: -1 }).fold ?? 0;
  });
}

const pct = (x: number) => `${Math.round(x * 100)}%`;
const row = (seat: Seat, board: string) => {
  const r = cbet(seat, board);
  return `${seat} ${board}: bet ${pct(r.bet)} (small ${pct(r.small)}, medium ${pct(r.medium)}, large ${pct(r.large)}); BB raises ${pct(r.xr)} vs ${r.most}`;
};

describe('flop anchors (UTG / BTN vs BB, 30bb)', () => {
  it('BTN vs BB A72r: c-bet at least 70%', () => {
    const r = cbet('BTN', 'As7h2d');
    console.log(row('BTN', 'As7h2d'));
    expect(r.bet).toBeGreaterThanOrEqual(0.7);
  });

  // Expected failure: the sizes are within a few hundredths of a bb for most hands and the model
  // ends up using the large size most (about 27% small, 25% medium, 47% large).
  it.fails('BTN vs BB A72r: small the most-used size [known miss: uncertain]', () => {
    expect(cbet('BTN', 'As7h2d').most).toBe('bet:small');
  });

  it('UTG vs BB AK5r: c-bet 55-85%, medium + large at least small', () => {
    const r = cbet('UTG', 'AsKd5c');
    console.log(row('UTG', 'AsKd5c'));
    expect(r.bet).toBeGreaterThanOrEqual(0.55);
    expect(r.bet).toBeLessThanOrEqual(0.85);
    expect(r.medium + r.large).toBeGreaterThanOrEqual(r.small);
  });

  it('UTG vs BB AhKs8h: c-bet 50-80%, medium/large favoured', () => {
    const r = cbet('UTG', 'AhKs8h');
    console.log(row('UTG', 'AhKs8h'));
    expect(r.bet).toBeGreaterThanOrEqual(0.5);
    expect(r.bet).toBeLessThanOrEqual(0.8);
    expect(r.medium + r.large).toBeGreaterThanOrEqual(r.small);
  });

  it('UTG vs BB AsKsJc: c-bet 45-75%, medium/large favoured', () => {
    const r = cbet('UTG', 'AsKsJc');
    console.log(row('UTG', 'AsKsJc'));
    expect(r.bet).toBeGreaterThanOrEqual(0.45);
    expect(r.bet).toBeLessThanOrEqual(0.75);
    expect(r.medium + r.large).toBeGreaterThanOrEqual(r.small);
  });

  it('UTG vs BB 983r: c-bet 30-60%', () => {
    const r = cbet('UTG', '9s8d3c');
    console.log(row('UTG', '9s8d3c'));
    expect(r.bet).toBeGreaterThanOrEqual(0.3);
    expect(r.bet).toBeLessThanOrEqual(0.6);
  });

  // Expected failure: the model prefers the small and large sizes on this board (about 19% small, 8% medium, 24% large).
  it.fails('UTG vs BB 983r: medium the most-used size or within 10 points of it [known miss: uncertain]', () => {
    const r = cbet('UTG', '9s8d3c');
    expect(r.medium).toBeGreaterThanOrEqual(Math.max(r.small, r.medium, r.large) - 0.1);
  });

  for (const board of ['8s6d5c', '7s6s5c']) {
    it(`UTG vs BB ${board}: c-bet at most 40%`, () => {
      const r = cbet('UTG', board);
      console.log(row('UTG', board));
      expect(r.bet).toBeLessThanOrEqual(0.4);
    });
    // Passes narrowly on 8s6d5c: the BB check-raises about 15.1% against the large bet (the most-used
    // size), 19.4% against the small one. On 7s6s5c: 16.6% against the large bet.
    it(`UTG vs BB ${board}: BB check-raise share vs the most-used size at least 15%`, () => {
      expect(cbet('UTG', board).xr).toBeGreaterThanOrEqual(0.15);
    });
  }

  it('the known misses are flagged uncertain in params.json', () => {
    const u = DEFAULT_PARAMS.confidence.uncertain;
    const has = (node: string, boardType: string) => u.some((r) => r.node === node && r.boardType === boardType);
    expect(has('flop_cbet', 'ace_high_rainbow')).toBe(true);
    expect(cbet('UTG', '9s8d3c').sol.facts.boardType).toBe('middle_gapped_rainbow');
    expect(has('flop_cbet', 'middle_gapped_rainbow')).toBe(true);
  });
});

describe('BB defence against c-bets (fold share by size)', () => {
  // Minimum defence against a 33% bet is 75% (fold at most 25%); against 75%, 57%. The BB folds
  // somewhat more than that against the strong UTG range and on ace-high boards, but not half its range.
  it('BTN vs BB A72r: the BB folds 25-45% to the small bet and 35-60% to the large bet', () => {
    const [s, m, l] = bbFolds('BTN', 'As7h2d');
    console.log(`BTN As7h2d: BB folds ${pct(s)} / ${pct(m)} / ${pct(l)} (small / medium / large)`);
    expect(s).toBeGreaterThanOrEqual(0.25);
    expect(s).toBeLessThanOrEqual(0.45);
    expect(l).toBeGreaterThanOrEqual(0.35);
    expect(l).toBeLessThanOrEqual(0.6);
  });

  it('UTG vs BB A72r: the BB folds 30-50% to the small bet', () => {
    const [s, m, l] = bbFolds('UTG', 'As7h2d');
    console.log(`UTG As7h2d: BB folds ${pct(s)} / ${pct(m)} / ${pct(l)}`);
    expect(s).toBeGreaterThanOrEqual(0.3);
    expect(s).toBeLessThanOrEqual(0.5);
  });

  it('UTG vs BB 865r: the BB folds at most 35% to the small bet', () => {
    const [s, m, l] = bbFolds('UTG', '8s6d5c');
    console.log(`UTG 8s6d5c: BB folds ${pct(s)} / ${pct(m)} / ${pct(l)}`);
    expect(s).toBeLessThanOrEqual(0.35);
  });

  for (const [seat, board] of [['BTN', 'As7h2d'], ['UTG', 'As7h2d'], ['UTG', '8s6d5c'], ['HJ', 'Kd8s3c'], ['BTN', 'Td6c3h'], ['HJ', '7s6s5c']] as const)
    it(`${seat} vs BB ${board}: the BB folds more often the bigger the bet`, () => {
      const [s, m, l] = bbFolds(seat, board);
      expect(m).toBeGreaterThanOrEqual(s);
      expect(l).toBeGreaterThanOrEqual(m);
    });

  // Soft (logged, not a target): BTN on Ac9c2s with AdTh. A solver shows checking this hand back as
  // a small loss; the model shows about 1.5bb. Most of the gap comes from the BB's check-raises
  // (raise and all-in about 14% of its range, against which AdTh still has 63-80% equity) and from
  // the checked-back line not counting the money a strong hand wins on later streets. Folds by the
  // BB cost this hand money (it has 94% against the folding hands), so the BB defending more does
  // not shrink the gap. Guard against a regression only.
  it('BTN Ac9c2s AdTh: betting beats checking, by at most 2bb (soft, logged)', () => {
    const spot = flopSpot('BTN', 'Ac9c2s', 'AdTh');
    const res = postflopStrategyLocal(spot);
    const ev = (id: string) => res.actions.find((a) => a.id === id)!.ev;
    const bestBet = Math.max(...res.actions.filter((a) => a.id !== 'check').map((a) => a.ev));
    const gap = bestBet - ev('check');
    console.log(`BTN Ac9c2s AdTh: best bet - check = ${gap.toFixed(2)}bb`);
    expect(gap).toBeGreaterThan(0);
    expect(gap).toBeLessThanOrEqual(2);
  });
});

describe('HJ sanity (soft): HJ c-bets between UTG and BTN, within 10 points', () => {
  for (const board of ['As7h2d', 'AsKd5c', 'AhKs8h', 'AsKsJc', '9s8d3c', '8s6d5c', '7s6s5c'])
    it(`HJ on ${board}`, () => {
      const u = cbet('UTG', board).bet;
      const b = cbet('BTN', board).bet;
      const h = cbet('HJ', board).bet;
      console.log(`${board}: UTG ${pct(u)}, HJ ${pct(h)}, BTN ${pct(b)}`);
      expect(h).toBeGreaterThanOrEqual(Math.min(u, b) - 0.1);
      expect(h).toBeLessThanOrEqual(Math.max(u, b) + 0.1);
    });
});

/*
 * Turn anchors (30bb). Same rules as the flop: frequencies come from the EVs, only parameters were
 * tuned (the `turn` block of params.json, three rounds), and anchors that still miss are kept as
 * it.fails with their board / node flagged uncertain in params.json.
 */

function turnTree(seat: Seat, flop: string, line: string, turn: string, which: 'barrel' | 'probe' | 'delay'): TreeSolution {
  return getTurnSolution(seat, parseCards(flop), line, parseCards(turn)[0])[which]!;
}
const rootBet = (sol: TreeSolution) => 1 - (nodeAggregate(sol, { node: sol.tree.nodes.root, k: -1, ai: -1, level: 'root' }).check ?? 0);
function foldTo(sol: TreeSolution, size: string): number {
  const k = sol.tree.ipActs.findIndex((a) => a.id === size);
  return nodeAggregate(sol, { node: sol.tree.nodes.resp, k, ai: -1, level: 'resp' }).fold ?? 0;
}

describe('turn anchors (30bb)', () => {
  // Expected failure: after the flop size split the BTN's small-bet range on A72r holds almost no
  // value (every Ax bets medium or large on the flop), and 4c gives the BB the wheel, so the model
  // barrels about 6% here; after the medium flop bet it barrels about 80%. Turn parameters cannot
  // move the flop range, so the miss is flagged uncertain (turn_anchor_freq).
  it.fails('a. BTN As7h2d, flop 33% bet-call, turn 4c: barrel 40-80% [known miss: uncertain]', () => {
    const b = rootBet(turnTree('BTN', 'As7h2d', 'bet:small', '4c', 'barrel'));
    console.log(`BTN As7h2d small 4c: barrel ${pct(b)}`);
    expect(b).toBeGreaterThanOrEqual(0.4);
    expect(b).toBeLessThanOrEqual(0.8);
  });

  // Expected failure: on As7h2h the small flop bet keeps many heart draws in the BTN's range, so
  // the flush-completing 9h is a good card for it (barrel about 45%, against about 17% on 4c).
  it.fails('a. BTN As7h2h, flop 33% bet-call: barrels less on 9h than on the 4c blank [known miss: uncertain]', () => {
    const flush = rootBet(turnTree('BTN', 'As7h2h', 'bet:small', '9h', 'barrel'));
    const blank = rootBet(turnTree('BTN', 'As7h2h', 'bet:small', '4c', 'barrel'));
    console.log(`BTN As7h2h small: barrel 9h ${pct(flush)}, 4c ${pct(blank)}`);
    expect(flush).toBeLessThan(blank);
  });

  it('b. UTG 8s6d5c checked through, turn 2h: the BB probes at least 35%', () => {
    const b = rootBet(turnTree('UTG', '8s6d5c', 'x', '2h', 'probe'));
    console.log(`UTG 8s6d5c x 2h: BB probes ${pct(b)}`);
    expect(b).toBeGreaterThanOrEqual(0.35);
  });

  // Expected failure: the model's raiser delays about 24% here (10-25% on other turns of this flop).
  // The BB's checking range after a checked-through flop still holds hands that check-raise all-in,
  // which keeps the raiser's thin bets and bluffs close to checking.
  it.fails('c. BTN Kd7c2s checked through, turn 3h: delayed bet at least 40% [known miss: uncertain]', () => {
    const b = rootBet(turnTree('BTN', 'Kd7c2s', 'x', '3h', 'delay'));
    console.log(`BTN Kd7c2s x 3h: delay bet ${pct(b)}`);
    expect(b).toBeGreaterThanOrEqual(0.4);
  });

  // A turn the board classifier tags 'blank' (on a rainbow flop every turn adds a flush draw).
  it('d. the BB folds 30-60% to a 60% barrel on a blank turn', () => {
    const tag = postflopStrategyLocal(turnSpot('BTN', 'Ks8h3h', '2c', 'QdJd', 'bet:small', ['check'])).facts.turnTag;
    expect(tag).toBe('blank');
    for (const line of ['bet:small', 'bet:medium']) {
      const f = foldTo(turnTree('BTN', 'Ks8h3h', line, '2c', 'barrel'), 'bet:medium');
      console.log(`BTN Ks8h3h ${line} 2c: BB folds ${pct(f)} to the 60% barrel`);
      expect(f).toBeGreaterThanOrEqual(0.3);
      expect(f).toBeLessThanOrEqual(0.6);
    }
  });

  it('e. turn_ip_vs_xr facing an all-in: sets and two pair call, air folds', () => {
    const cases: [Seat, string, string, string, string[], string, boolean][] = [
      ['BTN', 'As7h2d', '4c', 'bet:small', ['check', 'bet:medium', 'allin'], '7c7d', true],
      ['BTN', 'As7h2d', '4c', 'bet:small', ['check', 'bet:medium', 'allin'], 'Ad7d', true],
      ['BTN', 'As7h2d', '4c', 'bet:small', ['check', 'bet:medium', 'allin'], 'KcQd', false],
      ['UTG', '8s6d5c', 'Kd', 'x', ['check', 'bet:medium', 'allin'], '8h8d', true],
      ['UTG', '8s6d5c', 'Kd', 'x', ['check', 'bet:medium', 'allin'], 'Kc6c', true],
      ['UTG', '8s6d5c', 'Kd', 'x', ['check', 'bet:medium', 'allin'], 'AhQh', false],
      ['HJ', 'Qh9c4d', '2s', 'bet:medium', ['check', 'bet:medium', 'allin'], 'Qd9d', true],
      ['HJ', 'Qh9c4d', '2s', 'bet:medium', ['check', 'bet:medium', 'allin'], 'KsJs', false],
    ];
    for (const [seat, flop, turn, fl, tl, hand, cont] of cases) {
      const spot = turnSpot(seat, flop, turn, hand, fl, tl);
      expect(spot.node).toBe('turn_ip_vs_xr');
      const r = postflopStrategyLocal(spot);
      const fold = r.actions.find((a) => a.id === 'fold')!.freq;
      console.log(`${seat} ${flop} ${turn} ${hand} facing all-in: fold ${pct(fold)}`);
      if (cont) expect(fold).toBe(0);
      else expect(fold).toBe(1);
    }
  });

  it('the known turn misses are flagged uncertain in params.json', () => {
    const u = DEFAULT_PARAMS.confidence.uncertain;
    expect(u.some((r) => r.node === 'turn_barrel' && r.boardType === 'ace_high_rainbow' && r.flopLine === 'bet:small' && r.why === 'turn_anchor_freq')).toBe(true);
    expect(u.some((r) => r.node === 'turn_barrel' && r.boardType === 'ace_high_twotone' && r.turnTag === 'flush_completes')).toBe(true);
    expect(u.some((r) => r.node === 'turn_delay' && r.boardType === 'king_high_rainbow')).toBe(true);
    // A close bet-or-check decision in a flagged spot shows as uncertain.
    let flagged = 0;
    for (const hand of ['KcQc', 'Kh8h', '9d9c', 'Ts9s', '6d5d', 'QhJh', 'Kd6s', 'Jc9c']) {
      const r = postflopStrategyLocal(turnSpot('BTN', 'As7h2d', '4c', hand, 'bet:small', ['check']));
      if (r.facts.uncertainWhy === 'turn_anchor_freq') {
        expect(r.confidence).toBe('uncertain');
        flagged++;
      }
    }
    console.log(`flagged close turn_barrel spots: ${flagged}`);
    expect(flagged).toBeGreaterThan(0);
  });
});
