import { describe, expect, it } from 'vitest';
import { parseCards } from '../src/core/cards';
import { COMBO_CARDS, NUM_COMBOS, comboIndex } from '../src/core/hands';
import { mulberry32 } from '../src/core/rng';
import { legalActions } from '../src/strategy/actions';
import { getStrategy } from '../src/strategy';
import { gradeAction } from '../src/strategy/grade';
import { explainPostflop } from '../src/strategy/postflop/explain';
import {
  clearSolutionCache,
  getSolution,
  getTurnSolution,
  heroReach,
  locateSpot,
  nodeAggregate,
  nodeArrays,
  nodeContextLocal,
  postflopActionsLocal,
  postflopStrategyLocal,
  type NodeRef,
} from '../src/strategy/postflop/engine';
import { DEFAULT_PARAMS } from '../src/strategy/postflop/params';
import { solveFlop, type TreeSolution } from '../src/strategy/postflop/solve';
import { flopActionIndex, solveTurn } from '../src/strategy/postflop/turn';
import type { Spot } from '../src/strategy/types';
import { rngFromString } from '../src/core/rng';
import { fullCurriculum } from '../src/spots/curriculum';
import { parseConceptKey } from '../src/spots/concepts';
import { generateSpot } from '../src/spots/generate';
import { flopSpot, turnSpot } from './postflop-helpers';

/*
 * The turn nodes of the postflop model: entering ranges from the solved flop, the barrel tree
 * (after a flop bet and call), the probe / delay pair (after the flop checks through), answers
 * from either player's point of view, and the caches.
 */

const FLOP = 'As7h2d';
const TURN = '4c';
const postflopHistory = (s: Spot) => s.history.filter((h) => h.street !== 'preflop');

/** One spot per node of each tree, with a hand from the range that reaches it. */
const LINES: { flopLine: string; turnLine: string[]; node: string }[] = [
  { flopLine: 'bet:small', turnLine: ['check'], node: 'turn_barrel' },
  { flopLine: 'bet:small', turnLine: ['check', 'bet:medium'], node: 'turn_bb_vs_barrel' },
  { flopLine: 'bet:small', turnLine: ['check', 'bet:medium', 'allin'], node: 'turn_ip_vs_xr' },
  { flopLine: 'x', turnLine: [], node: 'turn_bb_probe' },
  { flopLine: 'x', turnLine: ['bet:medium'], node: 'turn_ip_vs_probe' },
  { flopLine: 'x', turnLine: ['bet:medium', 'raise:3x'], node: 'turn_bb_probe' },
  { flopLine: 'x', turnLine: ['bet:medium', 'raise:3x', 'allin'], node: 'turn_ip_vs_probe' },
  { flopLine: 'x', turnLine: ['check'], node: 'turn_delay' },
  { flopLine: 'x', turnLine: ['check', 'bet:large'], node: 'turn_bb_vs_barrel' },
  { flopLine: 'x', turnLine: ['check', 'bet:medium', 'raise:3x'], node: 'turn_ip_vs_xr' },
  { flopLine: 'x', turnLine: ['check', 'bet:medium', 'raise:3x', 'allin'], node: 'turn_bb_vs_barrel' },
];

/** Entries of the side acting at a node, sampled from its reach there. */
function sampleHands(sol: TreeSolution, ref: NodeRef, count: number, seed: number): [number, number][] {
  const r = heroReach(sol, ref);
  const side = ref.level === 'root' || ref.level === 'xr' ? sol.ip : sol.bb;
  const live: number[] = [];
  for (let i = 0; i < side.n; i++) if (r[i] > 1e-6) live.push(i);
  const rng = mulberry32(seed);
  const out: [number, number][] = [];
  for (let t = 0; t < count && live.length; t++) {
    const i = live[Math.floor(rng() * live.length)];
    out.push([i, side.combo[i]]);
  }
  return out;
}

describe('turn model', () => {
  for (const opener of ['UTG', 'BTN'] as const)
    it(`menus match legalActions at every turn node, for either player (${opener})`, () => {
      for (const l of LINES) {
        const probe = turnSpot(opener, FLOP, TURN, 'KcQc', l.flopLine, l.turnLine);
        expect(probe.node).toBe(l.node);
        const { sol, ref } = locateSpot(opener, probe.board, probe.history);
        expect(ref.node).toBe(l.node);
        for (const [, c] of sampleHands(sol, ref, 3, 5)) {
          const [x, y] = COMBO_CARDS[c];
          const spot = turnSpot(opener, FLOP, TURN, [x, y], l.flopLine, l.turnLine);
          const r = postflopStrategyLocal(spot);
          expect(r.actions.map((a) => a.id).sort()).toEqual(legalActions(spot).map((a) => a.id).sort());
          expect(r.bestId).toBe(r.actions[0].id);
          expect(r.actions.reduce((s, a) => s + a.freq, 0)).toBeCloseTo(1, 6);
          expect(r.facts.turnCard).toBe(TURN);
          // The cheap per-combo path gives the same numbers.
          const a = postflopActionsLocal(spot);
          expect(a.bestId).toBe(r.bestId);
          expect(a.actions).toEqual(r.actions);
        }
      }
    }, 120000);

  it('is deterministic: solving twice gives identical arrays, and answers survive a cache reset', () => {
    const board = parseCards(FLOP);
    const f1 = solveFlop('BTN', board, 30, DEFAULT_PARAMS);
    const f2 = solveFlop('BTN', board, 30, DEFAULT_PARAMS);
    for (const line of ['bet:small', 'x']) {
      const a = solveTurn(f1, line, parseCards(TURN)[0]);
      const b = solveTurn(f2, line, parseCards(TURN)[0]);
      for (const key of ['barrel', 'delay', 'probe'] as const) {
        const x = a[key];
        const y = b[key];
        expect(!!x).toBe(!!y);
        if (!x || !y) continue;
        expect(Array.from(x.cbet.ev)).toEqual(Array.from(y.cbet.ev));
        expect(Array.from(x.cbet.freq)).toEqual(Array.from(y.cbet.freq));
        x.bbVs.forEach((v, k) => v && expect(Array.from(v.freq)).toEqual(Array.from(y.bbVs[k]!.freq)));
      }
    }
    const spot = turnSpot('BTN', FLOP, TURN, 'Kh7c', 'x', ['check']);
    const r1 = JSON.stringify(postflopStrategyLocal(spot));
    clearSolutionCache();
    expect(JSON.stringify(postflopStrategyLocal(spot))).toBe(r1);
  }, 120000);

  it('spot EVs equal the solved arrays at every node', () => {
    for (const l of LINES) {
      const probe = turnSpot('HJ', FLOP, TURN, 'KcQc', l.flopLine, l.turnLine);
      const { sol, ref } = locateSpot('HJ', probe.board, probe.history);
      const arr = nodeArrays(sol, ref);
      const L = arr.acts.length;
      for (const [i, c] of sampleHands(sol, ref, 6, 7)) {
        const [x, y] = COMBO_CARDS[c];
        const r = postflopStrategyLocal(turnSpot('HJ', FLOP, TURN, [x, y], l.flopLine, l.turnLine));
        arr.acts.forEach((a, o) => {
          const e = r.actions.find((z) => z.id === a.id)!;
          expect(e.ev).toBeCloseTo(arr.ev[i * L + o], 3);
          expect(e.freq).toBeCloseTo(arr.freq[i * L + o], 3);
        });
      }
    }
  }, 120000);

  it('entering ranges are the flop range times the frequency of the flop action taken', () => {
    const board = parseCards(FLOP);
    const turn = parseCards(TURN)[0];
    const fs = getSolution('UTG', board);
    for (const flopLine of ['bet:small', 'bet:large', 'x']) {
      const turnLine = flopLine === 'x' ? [] : ['check'];
      const spot = turnSpot('UTG', FLOP, TURN, 'QhQd', flopLine, turnLine);
      const ctx = nodeContextLocal({ depth: 30, opener: 'UTG', board: spot.board, node: spot.node, postflopHistory: postflopHistory(spot) });
      // Raiser: flop weight x frequency of its flop action; the BB: flop weight x its call share.
      const k = flopActionIndex(fs, flopLine);
      const L = fs.cbet.acts.length;
      const raiser = flopLine === 'x' ? ctx.villainRange : ctx.heroRange;
      const bb = flopLine === 'x' ? ctx.heroRange : ctx.villainRange;
      let checked = 0;
      for (let i = 0; i < fs.ip.n; i++) {
        const c = fs.ip.combo[i];
        const [x, y] = COMBO_CARDS[c];
        const want = x === turn || y === turn ? 0 : fs.ip.w[i] * fs.cbet.freq[i * L + k];
        expect(raiser[c]).toBeCloseTo(want, 9);
        checked++;
      }
      if (flopLine !== 'x') {
        const arr = fs.bbVs[k]!;
        const La = arr.acts.length;
        const call = arr.acts.findIndex((a) => a.id === 'call');
        for (let j = 0; j < fs.bb.n; j++) {
          const c = fs.bb.combo[j];
          const [x, y] = COMBO_CARDS[c];
          expect(bb[c]).toBeCloseTo(x === turn || y === turn ? 0 : fs.bb.w[j] * arr.freq[j * La + call], 9);
        }
      } else {
        // Checked through: the BB's whole flop range (dead cards removed).
        for (let j = 0; j < fs.bb.n; j++) {
          const [x, y] = COMBO_CARDS[fs.bb.combo[j]];
          expect(bb[fs.bb.combo[j]]).toBeCloseTo(x === turn || y === turn ? 0 : fs.bb.w[j], 9);
        }
      }
      expect(checked).toBeGreaterThan(100);
      // Hero frequencies at the node sum to one and the turn card is dead in both ranges.
      expect(Object.values(ctx.heroActionFreqs).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 6);
      for (let c = 0; c < NUM_COMBOS; c++) {
        const [x, y] = COMBO_CARDS[c];
        if (x === turn || y === turn || board.includes(x) || board.includes(y)) {
          expect(ctx.heroRange[c]).toBe(0);
          expect(ctx.villainRange[c]).toBe(0);
        }
      }
    }
  }, 120000);

  it('ranges further down the turn tree shrink with the actions taken', () => {
    const base = turnSpot('BTN', FLOP, TURN, 'QhQd', 'bet:small', ['check']);
    const c0 = nodeContextLocal({ depth: 30, opener: 'BTN', board: base.board, node: 'turn_barrel', postflopHistory: postflopHistory(base) });
    const s1 = turnSpot('BTN', FLOP, TURN, 'QhQd', 'bet:small', ['check', 'bet:medium']);
    const c1 = nodeContextLocal({ depth: 30, opener: 'BTN', board: s1.board, node: 'turn_bb_vs_barrel', postflopHistory: postflopHistory(s1) });
    let t0 = 0;
    let t1 = 0;
    for (let c = 0; c < NUM_COMBOS; c++) {
      // The raiser's range facing the BB = its turn_barrel range x its medium-bet frequency.
      expect(c1.villainRange[c]).toBeLessThanOrEqual(c0.heroRange[c] + 1e-12);
      t0 += c0.heroRange[c];
      t1 += c1.villainRange[c];
    }
    // Within a street, the ranges behind earlier actions use the averaged strategies the solve ends
    // with (the opponent models the EVs use), as on the flop; entering ranges use final frequencies.
    const ts = getTurnSolution('BTN', parseCards(FLOP), 'bet:small', parseCards(TURN)[0]);
    const sol = ts.barrel!;
    const k = sol.tree.ipActs.findIndex((a) => a.id === 'bet:medium');
    let want = 0;
    for (let i = 0; i < sol.ip.n; i++) want += sol.ip.w[i] * sol.ipModel.bet[k][sol.ip.bucket[i]];
    expect(t1).toBeCloseTo(want, 9);
    expect(t1 / t0).toBeGreaterThan(0);
    expect(c1.heroSeat).toBe('BB');
    expect(c0.heroSeat).toBe('BTN');
  });

  it('hands outside the range still get an answer, flagged out of range', () => {
    // UTG never opens 72o; the BB never calls the flop with 32o here after a large bet.
    const r = postflopStrategyLocal(turnSpot('UTG', 'KsQd5c', '8h', '7d2h', 'bet:small', ['check']));
    expect(r.facts.heroInRange).toBe(false);
    expect(r.actions.length).toBeGreaterThan(1);
    const e = explainPostflop(r, gradeAction(r, r.actions[1].id, 9), turnSpot('UTG', 'KsQd5c', '8h', '7d2h', 'bet:small', ['check']));
    expect(e.detail.join(' ')).toContain('not normally in');
  });

  it('rejects turn lines after a called flop check-raise with a clear error', () => {
    const spot = flopSpot('UTG', FLOP, 'QhQd', ['bet:small', 'raise:3x']);
    const history = [...spot.history, { street: 'flop' as const, seat: 'UTG' as const, action: { kind: 'call' as const } }];
    const board = [...spot.board, parseCards(TURN)[0]];
    expect(() => locateSpot('UTG', board, history)).toThrow(/check-raise/);
  });

  it('facts, display and the explanation describe the turn', async () => {
    const spot = turnSpot('BTN', FLOP, TURN, 'AdTh', 'bet:small', ['check']);
    const r = await getStrategy(spot);
    const f = r.facts as Record<string, unknown>;
    expect(f.turnTag).toBe('straight_completes');
    expect(typeof f.turnTagName).toBe('string');
    const tr = f.turnRangeEquity as { hero: number; villain: number };
    expect(tr.hero + tr.villain).toBeCloseTo(1, 2);
    expect(f.flopLine).toBe('bet:small');
    expect(r.facts.spr).toBeGreaterThan(1.5);
    expect(r.facts.spr).toBeLessThan(3);
    expect(Object.keys(r.display!.hero!.classes).length).toBeGreaterThan(10);
    const e = explainPostflop(r, gradeAction(r, 'check', spot.pot), spot);
    expect(e.short.length).toBeGreaterThanOrEqual(2);
    expect(e.short.length).toBeLessThanOrEqual(4);
    expect(e.detail.join(' ')).toContain('4c turn');
    expect(e.short[0]).toContain('4\u2663');
    expect(e.rule).toBeTruthy();
    expect(e.caveats.join(' ')).toContain('river is not played out');
    expect([e.headline, ...e.short, ...e.detail].join(' ')).not.toMatch(/\{\w+\}|NaN|undefined/);
  });

  it('the BB at the probe node sees what the raiser does if it checks', () => {
    const spot = turnSpot('UTG', '8s6d5c', '2h', '9d7d', 'x', []);
    const r = postflopStrategyLocal(spot);
    const ifCheck = r.facts.ifCheck as Record<string, number>;
    expect(Object.values(ifCheck).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 2);
    const ts = getTurnSolution('UTG', parseCards('8s6d5c'), 'x', parseCards('2h')[0]);
    const agg = nodeAggregate(ts.delay!, { node: 'turn_delay', k: -1, ai: -1, level: 'root' });
    expect(ifCheck.check).toBeCloseTo(agg.check, 3);
  });

  it('each tree knows its nodes and players', () => {
    const ts = getTurnSolution('HJ', parseCards(FLOP), 'x', parseCards(TURN)[0]);
    expect(ts.probe!.tree.first).toBe('BB');
    expect(ts.probe!.tree.resp).toBe('HJ');
    expect(ts.probe!.checkInto).toBe(ts.delay);
    expect(ts.delay!.tree.first).toBe('HJ');
    expect(ts.delay!.respReach).not.toBeNull();
    expect(ts.barrel).toBeNull();
    const tb = getTurnSolution('HJ', parseCards(FLOP), 'bet:large', parseCards(TURN)[0]);
    expect(tb.barrel!.tree.nodes.root).toBe('turn_barrel');
    expect(tb.probe).toBeNull();
    // After a flop bet and call only an all-in raise is left for the BB.
    for (const B of tb.barrel!.tree.bets) if (B) expect(B.bbActs.some((a) => a.id === 'raise:3x')).toBe(false);
  });

  it('per-combo action frequencies for the villain (full-hand mode)', () => {
    // Both players' answers at a turn node, from the same solve: each combo's frequencies sum to 1.
    for (const [hero, cards, line] of [
      ['BB', 'Kd8d', ['check', 'bet:medium']],
      ['UTG', 'AhJh', ['check']],
    ] as const) {
      const spot = turnSpot('UTG', '8s6d5c', '2h', cards, 'x', [...line]);
      expect(spot.hero).toBe(hero);
      const a = postflopActionsLocal(spot);
      expect(a.actions.reduce((s, x) => s + x.freq, 0)).toBeCloseTo(1, 6);
    }
    expect(comboIndex(parseCards('Kd')[0], parseCards('8d')[0])).toBeGreaterThanOrEqual(0);
  });

  it('keeps the turn cache bounded', () => {
    clearSolutionCache();
    const board = parseCards('Qc8d3h');
    const turns = '2c4c5c6c7c9cTcJcKcAc2d4d5d6d7d9dTdJdKdAd2s4s5s6s7s'.match(/../g)!.map((t) => parseCards(t)[0]);
    const first = getTurnSolution('BTN', board, 'bet:small', turns[0]);
    for (const t of turns.slice(1)) getTurnSolution('BTN', board, 'bet:small', t);
    // 25 turns: the first one is evicted (cache of 24), so asking again solves a new object.
    expect(getTurnSolution('BTN', board, 'bet:small', turns[0])).not.toBe(first);
    expect(getTurnSolution('BTN', board, 'bet:small', turns[24])).toBe(getTurnSolution('BTN', board, 'bet:small', turns[24]));
  }, 300000);

  it('the spot generator deals every trained turn node through the real model', async () => {
    const model = { nodeContext: async (req: Parameters<typeof nodeContextLocal>[0]) => nodeContextLocal(req) };
    for (const node of ['turn_barrel', 'turn_bb_vs_barrel', 'turn_delay', 'turn_bb_probe', 'turn_ip_vs_probe']) {
      const keys = fullCurriculum().filter((k) => parseConceptKey(k).node === node);
      expect(keys.length, node).toBeGreaterThan(0);
      const rng = rngFromString(`turn-real-${node}`);
      for (let t = 0; t < 3; t++) {
        const key = keys[Math.floor(rng() * keys.length)];
        const g = await generateSpot({ concept: key, rng, model });
        expect(g.spot.node).toBe(node);
        expect(g.spot.board.length).toBe(4);
        const r = await getStrategy(g.spot);
        expect(r.actions.map((a) => a.id).sort()).toEqual(legalActions(g.spot).map((a) => a.id).sort());
        const e = explainPostflop(r, gradeAction(r, r.bestId, g.spot.pot), g.spot);
        expect([e.headline, ...e.short, ...e.detail].join(' ')).not.toMatch(/\{\w+\}|NaN|undefined/);
      }
    }
  }, 300000);

  it('the flop all-in over a check-raise is answerable (BB facing it, full-hand mode)', () => {
    const sol = getSolution('UTG', parseCards('8s6d5c'));
    const k = sol.tree.ipActs.findIndex((a) => a.id === 'bet:small');
    const ai = sol.tree.bets[k]!.bbActs.findIndex((a) => a.id === 'raise:3x');
    const arr = sol.bbVsJam[k][ai]!;
    expect(arr).toBeTruthy();
    const L = arr.acts.length;
    let checked = 0;
    for (const j of [0, 7, 31, 90]) {
      const [x, y] = COMBO_CARDS[sol.bb.combo[j]];
      const spot = flopSpot('UTG', '8s6d5c', [x, y], ['bet:small', 'raise:3x', 'allin']);
      expect(spot.node).toBe('flop_bb_vs_cbet');
      expect(spot.hero).toBe('BB');
      const r = postflopStrategyLocal(spot);
      expect(r.actions.map((a) => a.id).sort()).toEqual(legalActions(spot).map((a) => a.id).sort());
      arr.acts.forEach((a, o) => expect(r.actions.find((z) => z.id === a.id)!.ev).toBeCloseTo(arr.ev[j * L + o], 3));
      checked++;
    }
    expect(checked).toBe(4);
  });
});
