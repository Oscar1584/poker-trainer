import { describe, expect, it } from 'vitest';
import { randomFlop } from '../src/core/board';
import { type Card, parseCards } from '../src/core/cards';
import { COMBO_CARDS } from '../src/core/hands';
import { type Rng, mulberry32, pickWeighted } from '../src/core/rng';
import { legalActions } from '../src/strategy/actions';
import { gradeAction } from '../src/strategy/grade';
import { explainPostflop } from '../src/strategy/postflop/explain';
import { getSolution, heroReach, postflopStrategyLocal } from '../src/strategy/postflop/engine';
import type { FlopSolution } from '../src/strategy/postflop/solve';
import type { Spot, StrategyResult } from '../src/strategy/types';
import { flopSpot } from './postflop-helpers';

/*
 * Consistency of the flop model over thousands of seeded spots (3 nodes x 3 matchups): every
 * answer is deterministic, has exactly one best action, frequencies that follow the EVs, grades
 * that agree with the best action, and an explanation that names the same best action and grade.
 * Plus poker sanity: the nuts never folds, a set on a dry board never folds to a c-bet, and a hand
 * with (almost) no equity never calls a large bet.
 */

type Seat = 'UTG' | 'HJ' | 'BTN';
const OPENERS: Seat[] = ['UTG', 'HJ', 'BTN'];

function sampleEntries(rng: Rng, w: Float64Array, count: number): number[] {
  const out: number[] = [];
  if (!w.some((x) => x > 0)) return out;
  for (let t = 0; t < count; t++) out.push(pickWeighted(rng, w));
  return out;
}

interface Case {
  spot: Spot;
  line: string[];
}

function casesFor(sol: FlopSolution, opener: Seat, board: Card[], rng: Rng): Case[] {
  const out: Case[] = [];
  const t = sol.tree;
  const add = (side: 'ip' | 'bb', entry: number, line: string[]) => {
    const [a, b] = COMBO_CARDS[sol[side].combo[entry]];
    out.push({ spot: flopSpot(opener, board, [a, b], line), line });
  };
  for (const i of sampleEntries(rng, heroReach(sol, { node: 'flop_cbet', k: -1, ai: -1 }), 50)) add('ip', i, []);
  t.ipActs.forEach((s, k) => {
    const B = t.bets[k];
    if (!B) return;
    for (const j of sampleEntries(rng, sol.bb.w, 30)) add('bb', j, [s.id]);
    B.bbActs.forEach((x, ai) => {
      if (!B.xr[ai]) return;
      for (const i of sampleEntries(rng, heroReach(sol, { node: 'flop_ip_vs_xr', k, ai }), 12)) add('ip', i, [s.id, x.id]);
    });
  });
  return out;
}

function finiteDeep(x: unknown, path = ''): string | null {
  if (typeof x === 'number') return Number.isFinite(x) ? null : path;
  if (Array.isArray(x)) {
    for (let i = 0; i < x.length; i++) {
      const p = finiteDeep(x[i], `${path}[${i}]`);
      if (p) return p;
    }
    return null;
  }
  if (x && typeof x === 'object') {
    for (const [k, v] of Object.entries(x)) {
      const p = finiteDeep(v, `${path}.${k}`);
      if (p) return p;
    }
  }
  return null;
}

function checkResult(spot: Spot, r: StrategyResult, rng: Rng): void {
  const legal = legalActions(spot);
  // Every legal action graded, nothing else.
  expect(r.actions.map((a) => a.id).sort()).toEqual(legal.map((l) => l.id).sort());
  // Exactly one best: the first action, with the highest EV and the highest frequency.
  expect(r.actions[0].id).toBe(r.bestId);
  const best = r.actions[0];
  for (const a of r.actions.slice(1)) {
    expect(a.ev).toBeLessThanOrEqual(best.ev);
    expect(a.freq).toBeLessThanOrEqual(best.freq + 1e-9);
  }
  expect(r.actions.reduce((s, a) => s + a.freq, 0)).toBeCloseTo(1, 6);
  // Sane magnitudes and no NaN anywhere.
  const bound = spot.pot + Math.max(...Object.values(spot.stacks).map((x) => x ?? 0));
  for (const a of r.actions) expect(Math.abs(a.ev)).toBeLessThanOrEqual(bound);
  expect(finiteDeep({ actions: r.actions, facts: r.facts, aggregates: r.aggregates })).toBeNull();
  // Grades: best = 0 loss, only the best action is 'best'.
  for (const a of r.actions) {
    const g = gradeAction(r, a.id, spot.pot);
    if (a.id === r.bestId) {
      expect(g.grade).toBe('best');
      expect(g.evLoss).toBe(0);
    } else expect(g.grade).not.toBe('best');
  }
  // Explanation for a random choice names the same best action and grade.
  const chosen = r.actions[Math.floor(rng() * r.actions.length)];
  const g = gradeAction(r, chosen.id, spot.pot);
  const e = explainPostflop(r, g, spot);
  expect(e.headline).toContain(`Best: ${best.label}.`);
  if (g.grade === 'best') expect(e.headline).toContain('You chose it');
  else expect(e.headline).toContain(`${g.grade} (-`);
  expect(e.short.length).toBeGreaterThanOrEqual(2);
  expect(e.short.length).toBeLessThanOrEqual(4);
  const text = [e.headline, ...e.short, ...e.detail, e.yourChoice, ...e.caveats].join(' ');
  expect(text).not.toMatch(/\{\w+\}|NaN|undefined/);
  expect(text).not.toMatch(/\b(10[1-9]|1[1-9]\d|[2-9]\d\d|\d{4,})%/); // no share above 100%
  expect(e.caveats.join(' ')).toContain('not solver output');
}

describe('flop model consistency (seeded random spots)', () => {
  it('2,000+ spots: deterministic, one best, freqs from EVs, grades and explanations agree', () => {
    const rng = mulberry32(20261216);
    let count = 0;
    const perNode: Record<string, number> = {};
    for (const opener of OPENERS) {
      for (let b = 0; b < 4; b++) {
        const board = randomFlop(rng);
        const sol = getSolution(opener, board);
        for (const c of casesFor(sol, opener, board, rng)) {
          const r1 = postflopStrategyLocal(c.spot);
          const r2 = postflopStrategyLocal(c.spot);
          expect(JSON.stringify(r2)).toBe(JSON.stringify(r1));
          checkResult(c.spot, r1, rng);
          perNode[c.spot.node] = (perNode[c.spot.node] ?? 0) + 1;
          count++;
        }
      }
    }
    console.log(`checked ${count} spots`, perNode);
    expect(count).toBeGreaterThanOrEqual(2000);
    expect(Object.keys(perNode).length).toBe(3);
  }, 600000);

  it('the nuts never folds and never prefers folding', () => {
    for (const opener of OPENERS) {
      for (const b of ['Kc7d2h', '9h8h4c', 'AsQs5d', 'Th9c6d']) {
        const board = parseCards(b);
        const sol = getSolution(opener, board);
        let top = 0;
        for (let c = 0; c < 1326; c++) top = Math.max(top, sol.strengthNow[c]);
        let checked = 0;
        const lines: string[][] = [[], ['bet:small'], ['bet:medium'], ['bet:large'], ['bet:small', 'raise:3x'], ['bet:medium', 'allin'], ['bet:large', 'allin']];
        for (const line of lines) {
          const side = line.length === 1 ? sol.bb : sol.ip;
          for (let i = 0; i < side.n; i++) {
            if (sol.strengthNow[side.combo[i]] !== top) continue;
            const [x, y] = COMBO_CARDS[side.combo[i]];
            const spot = flopSpot(opener, board, [x, y], line);
            const r = postflopStrategyLocal(spot);
            expect(r.bestId).not.toBe('fold');
            const fold = r.actions.find((a) => a.id === 'fold');
            if (fold) expect(fold.freq).toBe(0);
            checked++;
          }
        }
        expect(checked).toBeGreaterThan(0);
      }
    }
  }, 600000);

  it('a set on a dry board never folds to a c-bet', () => {
    // Against a BTN open the BB's calling range holds no pocket pairs at 30bb (they are 3-bet or
    // jammed preflop), so sets are checked against UTG and HJ.
    let checked = 0;
    for (const opener of ['UTG', 'HJ'] as Seat[]) {
      for (const b of ['Kc7d2h', 'Qs8d3c', 'Jd6c2s']) {
        const board = parseCards(b);
        const sol = getSolution(opener, board);
        for (let j = 0; j < sol.bb.n; j++) {
          if (sol.bb.hc[j].made !== 'set') continue;
          const [x, y] = COMBO_CARDS[sol.bb.combo[j]];
          for (const size of ['bet:small', 'bet:medium', 'bet:large']) {
            const r = postflopStrategyLocal(flopSpot(opener, board, [x, y], [size]));
            expect(r.bestId).not.toBe('fold');
            expect(r.actions.find((a) => a.id === 'fold')!.freq).toBe(0);
            checked++;
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(20);
  }, 600000);

  // With two cards to come no flop hand has exactly 0% equity against a whole range; the weakest
  // hands have about 6-12%. A call of the large bet needs about 30% (times realisation), so every
  // hand at or below 12% must fold.
  it('a hand with (almost) no equity never calls a large bet', () => {
    let checked = 0;
    for (const opener of OPENERS) {
      for (const b of ['AhKhQh', 'Ts9s8s', 'KcKdKh']) {
        const board = parseCards(b);
        const sol = getSolution(opener, board);
        for (let j = 0; j < sol.bb.n; j++) {
          const [x, y] = COMBO_CARDS[sol.bb.combo[j]];
          const r = postflopStrategyLocal(flopSpot(opener, board, [x, y], ['bet:large']));
          if ((r.facts.heroEquity as number) > 0.12) continue;
          expect(r.bestId).toBe('fold');
          expect(r.actions.find((a) => a.id === 'call')!.freq).toBe(0);
          checked++;
        }
      }
    }
    console.log(`near-zero-equity hands checked: ${checked}`);
    expect(checked).toBeGreaterThan(10);
  }, 600000);
});
