import { describe, expect, it } from 'vitest';
import { parseCards } from '../src/core/cards';
import { comboIndex, COMBO_CARDS, NUM_COMBOS } from '../src/core/hands';
import { bbCallingRange, openingRange } from '../src/core/rangedata';
import { mulberry32 } from '../src/core/rng';
import { prepareBoard, sweepPrepared } from '../src/equity/prepared';
import { legalActions } from '../src/strategy/actions';
import { freqsFromEvs, gradeAction } from '../src/strategy/grade';
import { getStrategy } from '../src/strategy';
import { nodeContext } from '../src/strategy/client';
import { explainPostflop } from '../src/strategy/postflop/explain';
import { getSolution, heroReach, nodeAggregate, postflopStrategyLocal } from '../src/strategy/postflop/engine';
import { postflopModel } from '../src/strategy/postflop/index';
import { bucketSweep, compactOrder, liveSet } from '../src/strategy/postflop/msweep';
import { extraRow, freqsInto, GROUPS, relativeShare, solveFlop } from '../src/strategy/postflop/solve';
import { generateSpot } from '../src/spots/generate';
import { flopSpot } from './postflop-helpers';

describe('bucket sweep', () => {
  for (const [seat, b] of [['BTN', 'As7h2d'], ['UTG', '8h6d5c'], ['HJ', 'Kc7d7h']] as const)
    it(`gives exact equities vs every bucket (${seat} ${b})`, () => {
      const prep = prepareBoard(parseCards(b));
      const ip = openingRange(seat);
      const bb = bbCallingRange(seat);
      const live = liveSet(prep, [ip, bb]);
      const co = compactOrder(prep, live);
      const n = live.n;
      const G = 5;
      const rng = mulberry32(11);
      const wI = new Float64Array(n);
      const wB = new Float64Array(n);
      const bI = new Int32Array(n).fill(-1);
      const bB = new Int32Array(n).fill(-1);
      for (let k = 0; k < n; k++) {
        const c = live.idx[k];
        if (ip[c] > 0) {
          wI[k] = ip[c];
          bI[k] = Math.floor(rng() * G);
        }
        if (bb[c] > 0) {
          wB[k] = bb[c];
          bB[k] = Math.floor(rng() * G);
        }
      }
      const s = bucketSweep(co, live, wI, bI, G, wB, bB, G);
      for (const g of [0, 3]) {
        // IP combos vs BB bucket g, and BB combos vs IP bucket g, against sweepPrepared.
        const vB = new Float64Array(NUM_COMBOS);
        const vI = new Float64Array(NUM_COMBOS);
        for (let k = 0; k < n; k++) {
          if (bB[k] === g) vB[live.idx[k]] = wB[k];
          if (bI[k] === g) vI[live.idx[k]] = wI[k];
        }
        const refIp = sweepPrepared(prep, ip, vB);
        const refBb = sweepPrepared(prep, bb, vI);
        let checked = 0;
        for (let k = 0; k < n; k++) {
          const c = live.idx[k];
          const [x, y] = COMBO_CARDS[c];
          const compat = (v: Float64Array) => {
            let t = 0;
            for (let j = 0; j < NUM_COMBOS; j++) {
              if (!(v[j] > 0)) continue;
              const [a, d] = COMBO_CARDS[j];
              if (a === x || a === y || d === x || d === y) continue;
              t += v[j];
            }
            return t;
          };
          if (bI[k] >= 0 && !Number.isNaN(refIp.heroCombo[c])) {
            expect(s.ip[k * G + g] / (compat(vB) * prep.runoutsPerPair)).toBeCloseTo(refIp.heroCombo[c], 9);
            checked++;
          }
          if (bB[k] >= 0 && !Number.isNaN(refBb.heroCombo[c]) && k % 7 === 0) {
            expect(s.bb[k * G + g] / (compat(vI) * prep.runoutsPerPair)).toBeCloseTo(refBb.heroCombo[c], 9);
            checked++;
          }
        }
        expect(checked).toBeGreaterThan(100);
      }
    });
});

describe('frequency rule', () => {
  it('freqsInto is identical to freqsFromEvs', () => {
    const rng = mulberry32(3);
    const out = new Float64Array(8);
    for (let t = 0; t < 2000; t++) {
      const n = 2 + Math.floor(rng() * 4);
      const evs = Array.from({ length: n }, () => (rng() - 0.3) * 10 * (rng() < 0.3 ? 0.01 : 1));
      if (rng() < 0.2) evs[1] = evs[0];
      const pot = 2 + rng() * 40;
      freqsInto(evs, n, pot, out, 2);
      const ref = freqsFromEvs(evs, pot);
      for (let a = 0; a < n; a++) expect(out[2 + a]).toBe(ref[a]);
    }
  });
});

describe('relative realisation (called pots)', () => {
  // One opponent bucket: E = wins, C = compatible weight.
  const one = (e: number, rh: number, ro: number) => relativeShare(Float64Array.of(e), Float64Array.of(1), 0, 1, null, rh, Float64Array.of(ro));
  it('splits the pot zero-sum: both shares add up to 1', () => {
    for (const [e, rh, ro] of [[0.3, 0.68, 1.05], [0.5, 0.6, 0.7], [0.85, 1.02, 0.95], [0.1, 0.85, 1.05]])
      expect(one(e, rh, ro) + one(1 - e, ro, rh)).toBeCloseTo(1, 12);
  });
  it('equals the plain equity when both realise alike, and moves towards the better realiser', () => {
    expect(one(0.37, 0.8, 0.8)).toBeCloseTo(0.37, 12);
    expect(one(0.37, 0.6, 1.0)).toBeLessThan(0.37);
    expect(one(0.37, 1.0, 0.6)).toBeGreaterThan(0.37);
  });
  it('weights opponent buckets by the given frequencies and is NaN with no weight left', () => {
    const E = Float64Array.of(0.2, 0.6);
    const C = Float64Array.of(1, 1);
    const ro = Float64Array.of(1, 0.7);
    expect(relativeShare(E, C, 0, 2, Float64Array.of(1, 0), 0.8, ro)).toBeCloseTo(one(0.2, 0.8, 1), 12);
    expect(relativeShare(E, C, 0, 2, Float64Array.of(0, 0), 0.8, ro)).toBeNaN();
  });
});

describe('postflop model', () => {
  const sol = getSolution('UTG', parseCards('AsKd5c'));

  it('uses the legal menus at 30bb (no 3x raise against the large bet)', () => {
    const t = sol.tree;
    expect(t.ipActs.map((a) => a.id)).toEqual(['check', 'bet:small', 'bet:medium', 'bet:large']);
    expect(t.pot0).toBeCloseTo(5.9, 6);
    expect(t.behind0).toBeCloseTo(26.8, 6);
    const ids = (k: number) => t.bets[k]!.bbActs.map((a) => a.id);
    expect(ids(1)).toEqual(['fold', 'call', 'raise:3x', 'allin']);
    expect(ids(2)).toEqual(['fold', 'call', 'raise:3x', 'allin']);
    expect(ids(3)).toEqual(['fold', 'call', 'allin']);
    expect(t.bets[1]!.xr[2]!.ipActs.map((a) => a.id)).toEqual(['fold', 'call', 'allin']);
    expect(t.bets[1]!.xr[3]!.ipActs.map((a) => a.id)).toEqual(['fold', 'call']);
  });

  it('is deterministic', () => {
    const a = solveFlop('HJ', parseCards('Jh8d2c'));
    const b = solveFlop('HJ', parseCards('Jh8d2c'));
    expect(Array.from(a.cbet.ev)).toEqual(Array.from(b.cbet.ev));
    expect(Array.from(a.bbVs[1]!.freq)).toEqual(Array.from(b.bbVs[1]!.freq));
  });

  it('spot EVs match the solved arrays for every node', () => {
    const rng = mulberry32(9);
    const lines: string[][] = [[], ['bet:small'], ['bet:large'], ['bet:medium', 'raise:3x'], ['bet:small', 'allin']];
    for (const line of lines) {
      const side = line.length === 1 ? sol.bb : sol.ip;
      for (let t = 0; t < 12; t++) {
        const i = Math.floor(rng() * side.n);
        const [x, y] = COMBO_CARDS[side.combo[i]];
        const spot = flopSpot('UTG', 'AsKd5c', [x, y], line);
        const r = postflopStrategyLocal(spot);
        let arr;
        if (line.length === 0) arr = sol.cbet;
        else {
          const k = sol.tree.ipActs.findIndex((a) => a.id === line[0]);
          if (line.length === 1) arr = sol.bbVs[k]!;
          else arr = sol.ipVsXr[k][sol.tree.bets[k]!.bbActs.findIndex((a) => a.id === line[1])]!;
        }
        const L = arr.acts.length;
        arr.acts.forEach((a, o) => expect(r.actions.find((e) => e.id === a.id)!.ev).toBeCloseTo(arr.ev[i * L + o], 3));
      }
    }
  });

  it('exact rows for hands outside the range match the stored rows', () => {
    for (const i of [0, 17, 101]) {
      const c = sol.ip.combo[i];
      const x = extraRow(sol, 'ip', c);
      for (let g = 0; g < sol.ip.Gopp; g++) {
        expect(x.E[g]).toBeCloseTo(sol.ip.E[i * sol.ip.Gopp + g], 9);
        expect(x.C[g]).toBeCloseTo(sol.ip.C[i * sol.ip.Gopp + g], 9);
      }
      expect(x.group).toBe(sol.ip.group[i]);
    }
    // A hand UTG never opens (72o) still gets an answer.
    const r = postflopStrategyLocal(flopSpot('UTG', 'AsKd5c', '7d2h'));
    expect(r.facts.heroInRange).toBe(false);
    expect(r.actions.length).toBe(4);
  });

  it('hand groups follow strength and draws', () => {
    const s = getSolution('BTN', parseCards('Th9h4c'));
    const grp = (h: string) => {
      const [a, b] = parseCards(h);
      const i = s.ip.loc[comboIndex(a, b)];
      return GROUPS[s.ip.group[i]];
    };
    expect(grp('TsTd')).toBe('value');
    expect(grp('Ah5h')).toBe('draw'); // nut flush draw, no pair
    expect(grp('QsJd')).toBe('draw'); // open-ender
    expect(grp('6s5s')).toBe('air');
  });

  it('facts are consistent', async () => {
    const spot = flopSpot('UTG', 'AsKd5c', 'AhQc');
    const r = await getStrategy(spot);
    const f = r.facts;
    expect(f.rangeEquity!.hero + f.rangeEquity!.villain).toBeCloseTo(1, 2);
    expect(f.rangeEquity!.hero).toBeGreaterThan(0.6);
    expect(f.nutShare!.hero).toBeGreaterThan(f.nutShare!.villain);
    expect(f.heroHandGroup).toBe('value');
    expect(f.boardType).toBe('ace_high_rainbow');
    expect(f.boardTypeName).toBe('Ace-high, dry');
    expect(f.spr).toBeCloseTo(26.8 / 5.9, 1);
    const cats = (f.categories as { hero: Record<string, number> }).hero;
    expect(Object.values(cats).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 2);
    expect(Object.keys(r.aggregates!.villainResponse!)).toEqual(['bet:small', 'bet:medium', 'bet:large']);
    const agg = r.aggregates!.heroRange!;
    expect(Object.values(agg).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 2);
    // Display: grids with weights, action shares and hit shares.
    expect(r.display!.hero!.classes.AKo.actions).toBeDefined();
    expect(r.display!.villain!.classes.A5s?.hit).toBeDefined();
  });

  it('BB facing a bet gets pot odds and the raiser answers to a raise', async () => {
    const spot = flopSpot('UTG', 'AsKd5c', 'Kh9h', ['bet:medium']);
    const r = await getStrategy(spot);
    expect(r.facts.potOdds).toBeCloseTo(spot.toCall / (spot.pot + spot.toCall), 2);
    expect(r.aggregates!.villainResponse!['raise:3x']).toBeDefined();
    const g = gradeAction(r, 'fold', spot.pot);
    const e = explainPostflop(r, g, spot);
    expect(e.short.length).toBeGreaterThanOrEqual(2);
    expect(e.short.length).toBeLessThanOrEqual(4);
    expect(e.caveats[0]).toContain('not solver output');
    expect(e.detail.join(' ')).not.toMatch(/\{\w+\}/);
  });

  it('nodeContext: ranges reaching each node', async () => {
    const board = parseCards('AsKd5c');
    const c0 = await postflopModel.nodeContext({ depth: 30, opener: 'UTG', board, node: 'flop_cbet', postflopHistory: [{ street: 'flop', seat: 'BB', action: { kind: 'check' } }] });
    expect(c0.heroSeat).toBe('UTG');
    expect(Object.values(c0.heroActionFreqs).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 6);
    const live = c0.heroGroups.filter((g, i) => c0.heroRange[i] > 0 && g !== '').length;
    expect(live).toBe(c0.heroRange.filter((x) => x > 0).length);
    const bet = legalActions(flopSpot('UTG', board, 'QhQd')).find((a) => a.id === 'bet:medium')!;
    const hist = [{ street: 'flop' as const, seat: 'BB' as const, action: { kind: 'check' as const } }, { street: 'flop' as const, seat: 'UTG' as const, action: bet.action }];
    const c1 = await nodeContext({ depth: 30, opener: 'UTG', board, node: 'flop_bb_vs_cbet', postflopHistory: hist });
    expect(c1.heroSeat).toBe('BB');
    // The BB's range is its whole calling range; the raiser's range is the part that bets this size.
    const bbR = bbCallingRange('UTG');
    for (let c = 0; c < NUM_COMBOS; c++) if (c1.heroRange[c] > 0) expect(c1.heroRange[c]).toBeCloseTo(bbR[c], 9);
    const s = getSolution('UTG', board);
    const ref = { node: 'flop_bb_vs_cbet' as const, k: 2, ai: -1 };
    expect(heroReach(s, ref).length).toBe(s.bb.n);
    expect(nodeAggregate(s, ref)).toEqual(c1.heroActionFreqs);
    const ipR = openingRange('UTG');
    let tot = 0;
    for (let c = 0; c < NUM_COMBOS; c++) {
      expect(c1.villainRange[c]).toBeLessThanOrEqual(ipR[c] + 1e-12);
      tot += c1.villainRange[c];
    }
    expect(tot).toBeGreaterThan(0);
  });

  it('the spot generator deals flop spots through the model', async () => {
    const rng = mulberry32(42);
    for (const concept of ['flop_cbet|BTNvBB|ace_high_rainbow|value', 'flop_bb_vs_cbet|UTGvBB|king_high_rainbow|medium', 'flop_ip_vs_xr|HJvBB|middle_connected_rainbow|value']) {
      const g = await generateSpot({ concept, rng, model: postflopModel });
      expect(g.handGroup).toBe(concept.split('|')[3]);
      const r = await getStrategy(g.spot);
      expect(r.node).toBe(g.spot.node);
      expect(r.facts.heroHandGroup).toBe(g.handGroup);
      expect(r.actions.length).toBe(legalActions(g.spot).length);
    }
  }, 120000);
});
