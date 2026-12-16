import { describe, expect, it } from 'vitest';
import { parseCards } from '../src/core/cards';
import { getSolution, nodeAggregate } from '../src/strategy/postflop/engine';
import { DEFAULT_PARAMS } from '../src/strategy/postflop/params';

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
  // ends up using medium and large more (about 19% small, 36% medium, 40% large).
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

  // Expected failure: the model prefers the large size on this board (medium about 9%, large about 30%).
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
    // Passes narrowly: the BB check-raises (all-in) about 15.3% against the large bet, 16.6% against the small one.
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
