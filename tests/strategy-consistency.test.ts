import { describe, expect, it } from 'vitest';
import { randomFlop } from '../src/core/board';
import { type Card, parseCards } from '../src/core/cards';
import { COMBO_CARDS } from '../src/core/hands';
import { type Rng, mulberry32, pickWeighted } from '../src/core/rng';
import { legalActions } from '../src/strategy/actions';
import { gradeAction } from '../src/strategy/grade';
import { explainPostflop } from '../src/strategy/postflop/explain';
import { getSolution, getTurnSolution, heroReach, type NodeRef, postflopStrategyLocal } from '../src/strategy/postflop/engine';
import type { FlopSolution, TreeSolution } from '../src/strategy/postflop/solve';
import type { Spot, StrategyResult } from '../src/strategy/types';
import templates from '../content/explanations/postflop.json';
import { flopSpot, turnSpot } from './postflop-helpers';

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

const TEMPLATE_KEYS = new Set(Object.keys((templates as { reasons: Record<string, string> }).reasons));

function checkResult(spot: Spot, r: StrategyResult, rng: Rng): void {
  // Every reason the model emits has a template (a missing one would silently drop the bullet).
  for (const reason of r.reasons) expect(TEMPLATE_KEYS.has(reason.key), reason.key).toBe(true);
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

// ---------------------------------------------------------------------------------------------
// Turn

interface TurnCase {
  spot: Spot;
  flopLine: string;
  turnLine: string[];
}

/** Seeded turn spots at every node of a solved turn tree, hands drawn from the reach there. */
function turnCasesFor(
  sol: TreeSolution,
  opener: Seat,
  flop: Card[],
  turn: Card,
  flopLine: string,
  rng: Rng,
  n: { root: number; resp: number; xr: number; jam: number },
  pick?: (reach: Float64Array, side: TreeSolution['ip']) => number[],
): TurnCase[] {
  const out: TurnCase[] = [];
  const t = sol.tree;
  const prefix = t.kind === 'probe' ? [] : ['check'];
  const add = (ref: NodeRef, line: string[], count: number) => {
    const side = ref.level === 'root' || ref.level === 'xr' ? sol.ip : sol.bb;
    const reach = heroReach(sol, ref);
    for (const i of pick ? pick(reach, side) : sampleEntries(rng, reach, count)) {
      const [a, b] = COMBO_CARDS[side.combo[i]];
      const turnLine = [...prefix, ...line];
      out.push({ spot: turnSpot(opener, flop, turn, [a, b], flopLine, turnLine), flopLine, turnLine });
    }
  };
  add({ node: t.nodes.root, k: -1, ai: -1, level: 'root' }, [], n.root);
  t.ipActs.forEach((s, k) => {
    const B = t.bets[k];
    if (!B) return;
    add({ node: t.nodes.resp, k, ai: -1, level: 'resp' }, [s.id], n.resp);
    B.bbActs.forEach((x, ai) => {
      const X = B.xr[ai];
      if (!X) return;
      add({ node: t.nodes.xr, k, ai, level: 'xr' }, [s.id, x.id], n.xr);
      if (X.jam) add({ node: t.nodes.jam, k, ai, level: 'jam' }, [s.id, x.id, 'allin'], n.jam);
    });
  });
  return out;
}

const TURN_NODES = ['turn_barrel', 'turn_bb_vs_barrel', 'turn_delay', 'turn_bb_probe', 'turn_ip_vs_probe', 'turn_ip_vs_xr'];

function randomTurn(rng: Rng, flop: Card[]): Card {
  for (;;) {
    const c = Math.floor(rng() * 52) as Card;
    if (!flop.includes(c)) return c;
  }
}

describe('turn model consistency (seeded random spots)', () => {
  it('1,500+ turn spots over 6 nodes x 3 openers: deterministic, one best, grades and explanations agree', () => {
    const rng = mulberry32(20261217);
    let count = 0;
    const perNode: Record<string, number> = {};
    const perOpener: Record<string, Set<string>> = {};
    for (const opener of OPENERS) {
      perOpener[opener] = new Set();
      for (let b = 0; b < 4; b++) {
        const flop = randomFlop(rng);
        const fs = getSolution(opener, flop);
        for (const flopLine of ['x', ...fs.tree.ipActs.filter((a) => a.action.kind === 'bet').map((a) => a.id)]) {
          const turn = randomTurn(rng, flop);
          const ts = getTurnSolution(opener, flop, flopLine, turn);
          const trees = [ts.barrel, ts.probe, ts.delay].filter((x): x is TreeSolution => !!x);
          for (const sol of trees) {
            for (const c of turnCasesFor(sol, opener, flop, turn, flopLine, rng, { root: 10, resp: 5, xr: 3, jam: 2 })) {
              const r1 = postflopStrategyLocal(c.spot);
              const r2 = postflopStrategyLocal(c.spot);
              expect(JSON.stringify(r2)).toBe(JSON.stringify(r1));
              checkResult(c.spot, r1, rng);
              expect(r1.facts.turnCard).toBeDefined();
              perNode[c.spot.node] = (perNode[c.spot.node] ?? 0) + 1;
              perOpener[opener].add(c.spot.node);
              count++;
            }
          }
        }
      }
    }
    console.log(`checked ${count} turn spots`, perNode);
    expect(count).toBeGreaterThanOrEqual(1500);
    for (const node of TURN_NODES) expect(perNode[node] ?? 0, node).toBeGreaterThan(20);
    for (const opener of OPENERS) expect(perOpener[opener].size, opener).toBe(6);
  }, 600000);

  it('the nuts never folds on the turn', () => {
    let checked = 0;
    for (const opener of OPENERS) {
      for (const [f, t, line] of [
        ['Kc7d2h', '9s', 'bet:small'],
        ['9h8h4c', '2h', 'x'],
        ['AsQs5d', 'Kd', 'bet:medium'],
        ['Th9c6d', '7s', 'x'],
      ] as const) {
        const flop = parseCards(f);
        const turn = parseCards(t)[0];
        const ts = getTurnSolution(opener, flop, line, turn);
        for (const sol of [ts.barrel, ts.probe, ts.delay]) {
          if (!sol) continue;
          let top = 0;
          for (let c = 0; c < 1326; c++) top = Math.max(top, sol.strengthNow[c]);
          const nuts = (reach: Float64Array, side: TreeSolution['ip']) => {
            const out: number[] = [];
            for (let i = 0; i < side.n; i++) if (reach[i] > 1e-6 && sol.strengthNow[side.combo[i]] === top) out.push(i);
            return out;
          };
          for (const c of turnCasesFor(sol, opener, flop, turn, line, mulberry32(3), { root: 0, resp: 0, xr: 0, jam: 0 }, nuts)) {
            if (c.turnLine.length === (sol.tree.kind === 'probe' ? 0 : 1)) continue; // root: nothing to fold
            const r = postflopStrategyLocal(c.spot);
            expect(r.bestId).not.toBe('fold');
            const fold = r.actions.find((a) => a.id === 'fold');
            if (fold) expect(fold.freq).toBe(0);
            checked++;
          }
        }
      }
    }
    console.log(`turn nut hands checked: ${checked}`);
    expect(checked).toBeGreaterThan(5);
  }, 600000);

  // With one card to come, a hand with at most 5% equity against the betting range cannot call a
  // bet of 60% of the pot or more (the price needs about 27%).
  it('a hand with (almost) no equity folds to a turn bet', () => {
    let checked = 0;
    for (const opener of OPENERS) {
      for (const [f, t] of [
        ['AhKhQh', '2c'],
        ['Ts9s8s', '7d'],
        ['KcKdQh', 'Qs'],
      ] as const) {
        const flop = parseCards(f);
        const turn = parseCards(t)[0];
        const ts = getTurnSolution(opener, flop, 'x', turn);
        const sol = ts.delay!;
        const k = sol.tree.ipActs.findIndex((a) => a.id === 'bet:large');
        for (let j = 0; j < sol.bb.n; j++) {
          const [x, y] = COMBO_CARDS[sol.bb.combo[j]];
          const r = postflopStrategyLocal(turnSpot(opener, flop, turn, [x, y], 'x', ['check', sol.tree.ipActs[k].id]));
          if ((r.facts.heroEquity as number) > 0.05) continue;
          expect(r.bestId).toBe('fold');
          expect(r.actions.find((a) => a.id === 'call')!.freq).toBe(0);
          checked++;
        }
      }
    }
    console.log(`near-zero-equity turn hands checked: ${checked}`);
    expect(checked).toBeGreaterThan(10);
  }, 600000);

  // A called all-in has no later betting: the call is right exactly when the equity against the
  // all-in range meets the price, and the text never says "you need X% but have only Y%" with Y >= X.
  it('facing a turn all-in, calls follow equity vs the price', () => {
    let checked = 0;
    for (const [opener, f, line, t] of [
      ['BTN', 'Kd7c2s', 'x', '4c'],
      ['UTG', 'As7h2d', 'bet:small', '8d'],
      ['HJ', 'Qh9h4c', 'bet:small', '4h'],
    ] as const) {
      const flop = parseCards(f);
      const turn = parseCards(t)[0];
      const ts = getTurnSolution(opener, flop, line, turn);
      for (const sol of [ts.barrel, ts.delay].filter((x): x is TreeSolution => !!x)) {
        const k = sol.tree.ipActs.findIndex((a) => a.id === 'bet:medium');
        const B = sol.tree.bets[k]!;
        const ai = B.bbActs.findIndex((a) => a.action.kind === 'allin');
        const reach = heroReach(sol, { node: sol.tree.nodes.xr, k, ai, level: 'xr' });
        const pre = sol.tree.kind === 'barrel' || sol.tree.kind === 'delay' ? ['check'] : [];
        for (let i = 0; i < sol.ip.n; i += 3) {
          if (!(reach[i] > 1e-6)) continue;
          const [x, y] = COMBO_CARDS[sol.ip.combo[i]];
          const spot = turnSpot(opener, flop, turn, [x, y], line, [...pre, 'bet:medium', 'allin']);
          const r = postflopStrategyLocal(spot);
          const eq = r.facts.heroEquity as number;
          const odds = r.facts.potOdds as number;
          const call = r.actions.find((a) => a.id === 'call')!;
          if (eq > odds + 0.01) expect(call.ev, `${x},${y}`).toBeGreaterThan(0);
          if (eq < odds - 0.01) expect(call.ev, `${x},${y}`).toBeLessThan(0);
          const e = explainPostflop(r, gradeAction(r, r.bestId, spot.pot), spot);
          const m = e.short.join(' ').match(/you need (\d+)% but have only (\d+)%/);
          if (m) expect(Number(m[2])).toBeLessThan(Number(m[1]));
          checked++;
        }
      }
    }
    console.log(`turn all-in calls checked: ${checked}`);
    expect(checked).toBeGreaterThan(30);
  }, 600000);

  // Turn ranges are narrow: a made hand with 75%+ equity against the other range is a value hand
  // whatever its rank in its own range, so equal hands are not split across groups by suit.
  it('strong made hands on the turn are grouped as value', () => {
    let checked = 0;
    for (const [opener, f, line, t] of [
      ['UTG', '8s6d5c', 'bet:large', '3c'],
      ['BTN', 'As7h2d', 'x', '4s'],
    ] as const) {
      const ts = getTurnSolution(opener, parseCards(f), line, parseCards(t)[0]);
      const sol = (ts.barrel ?? ts.delay)!;
      for (const side of [sol.ip, sol.bb])
        for (let i = 0; i < side.n; i++) {
          const made = !['ace_high', 'king_high', 'no_pair', 'board_plays'].includes(side.hc[i].made);
          if (side.group[i] === 3 || !made || side.eq[i] < 0.75) continue;
          expect(side.group[i], `${side.seat} ${side.combo[i]}`).toBe(0);
          checked++;
        }
    }
    expect(checked).toBeGreaterThan(20);
  }, 600000);

  // At the turn root the quoted equity "against the hands that call or raise" is against every
  // continuing hand: facing a 60% delayed bet the BB mostly raises all-in rather than calls.
  it('turn root text quotes equity against the whole continuing range', () => {
    const spot = turnSpot('UTG', 'AsKd5c', '4c', 'KcJh', 'x', ['check']);
    const r = postflopStrategyLocal(spot);
    const cont = (r.facts.eqVsCont as Record<string, number>)['bet:medium'];
    const call = (r.facts.eqVsCall as Record<string, number>)['bet:medium'];
    expect(cont).toBeLessThan(call);
    expect(r.facts.heroEquityVsContinue).toBeLessThan(0.7);
    const e = explainPostflop(r, gradeAction(r, 'bet:medium', spot.pot), spot);
    expect(e.yourChoice).toContain('call or raise');
  }, 600000);
});
