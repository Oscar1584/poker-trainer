import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import equity from '../content/ranges/30bb/preflop-equity.json';
import { parseCard } from '../src/core/cards';
import { ALL_CLASSES, CLASS_COMBOS, COMBO_CARDS } from '../src/core/hands';
import { RFI_SEATS, bbDefence, rfiChart, type RfiSeat } from '../src/core/rangedata';
import { hashString } from '../src/core/rng';
import { legalActions } from '../src/strategy/actions';
import { gradeAction } from '../src/strategy/grade';
import { getStrategy } from '../src/strategy/index';
import { evaluateBb, evaluateRfi, explainPreflop, openWidth, preflopStrategy } from '../src/strategy/preflop';
import type { Card } from '../src/core/cards';
import type { StrategyResult } from '../src/strategy/types';
import { buildPreflopSpot } from '../src/spots/generate';
import { SLOW } from './timing';

const RFI_ID = { raise: 'raise:open', fold: 'fold' } as const;
const BB_ID = { allin: 'allin', raise: 'raise:3bet', call: 'call', fold: 'fold' } as const;

const firstCombo = (hand: string): [Card, Card] => {
  const [a, b] = COMBO_CARDS[CLASS_COMBOS.get(hand)![0]];
  return [a, b];
};
const bb2 = (x: number) => (Math.round(x * 100) / 100).toFixed(2);
const cards = (s: string): [Card, Card] => [parseCard(s.slice(0, 2)), parseCard(s.slice(2, 4))];

function checkConsistency(res: StrategyResult, accepted: string[], best: string, pot: number) {
  expect(res.bestId).toBe(best);
  expect(res.source).toBe('chart');
  expect(res.facts.accepted).toEqual(accepted);
  const bestEv = res.actions[0].ev;
  expect(res.actions[0].id).toBe(best);
  for (const a of res.actions) {
    const g = gradeAction(res, a.id, pot);
    if (a.id === best) {
      expect(g.grade).toBe('best');
      expect(g.evLoss).toBe(0);
    } else if (accepted.includes(a.id)) {
      expect(g.grade).toBe('acceptable');
      expect(g.evLoss).toBeGreaterThan(0);
      expect(g.evLoss).toBeLessThanOrEqual(0.1);
    } else {
      expect(g.grade).toBe('mistake');
      expect(g.evLoss).toBeGreaterThanOrEqual(0.2 - 1e-9);
      expect(g.evLoss).toBeLessThan(10);
    }
    if (a.id !== best) expect(a.ev).toBeLessThan(bestEv);
  }
  // The displayed frequencies never put another action above the chart answer.
  const bf = res.actions.find((a) => a.id === best)!.freq;
  for (const a of res.actions) expect(a.freq).toBeLessThanOrEqual(bf + 1e-9);
  const fold = res.actions.find((a) => a.id === 'fold')!;
  expect(fold.ev).toBe(0);
}

describe('preflop equity table', () => {
  it('was built from the current range files', () => {
    const norm = (f: string) => readFileSync(join(__dirname, '..', 'content/ranges/30bb', f), 'utf8').replace(/\r\n/g, '\n');
    expect(equity.rangesHash.rfi).toBe(hashString(norm('rfi.csv')));
    expect(equity.rangesHash.bb).toBe(hashString(norm('bb_defence.csv')));
    expect(equity.classes).toEqual(ALL_CLASSES);
  });
  it('has sane equities', () => {
    const i = (h: string) => ALL_CLASSES.indexOf(h);
    for (const op of RFI_SEATS) {
      const t = equity.bb[op];
      expect(t.eq[i('AA')]).toBeGreaterThan(0.8);
      expect(t.eq[i('72o')]).toBeLessThan(0.33);
      expect(t.jamFold[i('72o')]).toBeLessThan(0.1); // a range that jams 72o gets called a lot
      expect(t.jamFold[i('AA')]).toBeGreaterThan(0.5);
    }
  });
});

describe('preflop grades match the charts exactly', () => {
  for (const seat of RFI_SEATS) {
    it(`RFI ${seat}: all 169 hands`, () => {
      const chart = rfiChart(seat);
      for (const hand of ALL_CLASSES) {
        const e = chart.get(hand)!;
        const spot = buildPreflopSpot('pf_rfi', seat, firstCombo(hand));
        const res = preflopStrategy(spot);
        checkConsistency(res, e.accepted.map((a) => RFI_ID[a]), RFI_ID[e.action], spot.pot);
        expect(res.actions.map((a) => a.id).sort()).toEqual(legalActions(spot).map((l) => l.id).sort());
        if (e.accepted.length === 1) {
          expect(res.actions.find((a) => a.id === RFI_ID[e.action])!.freq).toBe(1);
        } else {
          expect(res.confidence).toBe('close');
        }
      }
    });
  }
  for (const opener of RFI_SEATS) {
    it(`BB vs ${opener}: all 169 hands`, () => {
      const chart = bbDefence(opener);
      for (const hand of ALL_CLASSES) {
        const e = chart.get(hand)!;
        const spot = buildPreflopSpot('pf_bb_vs_open', opener, firstCombo(hand));
        const res = preflopStrategy(spot);
        checkConsistency(res, e.accepted.map((a) => BB_ID[a]), BB_ID[e.action], spot.pot);
        expect(['standard', 'close']).toContain(res.confidence); // unverified ranges are never 'clear'
        if (res.confidence === 'close') expect(res.actions[0].ev - res.actions[1].ev).toBeLessThanOrEqual(0.1);
      }
    });
  }
  it('every combo of a class gets the same answer', () => {
    for (const hand of ['AKs', 'T9o', '55', 'K8s']) {
      const evs = CLASS_COMBOS.get(hand)!.map((ci) => preflopStrategy(buildPreflopSpot('pf_rfi', 'HJ', [...COMBO_CARDS[ci]] as [Card, Card])).actions.map((a) => a.ev).join());
      expect(new Set(evs).size).toBe(1);
    }
  });
});

describe('known hands', () => {
  it('AA opens from UTG: best, clear, about +2.75bb', () => {
    const res = preflopStrategy(buildPreflopSpot('pf_rfi', 'UTG', cards('AsAh')));
    expect(res.bestId).toBe('raise:open');
    expect(res.confidence).toBe('clear');
    const ev = res.actions.find((a) => a.id === 'raise:open')!.ev;
    expect(ev).toBeGreaterThanOrEqual(2.5);
    expect(ev).toBeLessThanOrEqual(3);
  });
  it('72o folds from every seat, clearly', () => {
    for (const seat of RFI_SEATS) {
      const res = preflopStrategy(buildPreflopSpot('pf_rfi', seat, cards('7c2d')));
      expect(res.bestId).toBe('fold');
      expect(res.confidence).toBe('clear');
    }
  });
  it('corrected RFI hands follow the corrected answer', () => {
    const expectBest = (seat: RfiSeat, hand: string, best: string) =>
      expect(preflopStrategy(buildPreflopSpot('pf_rfi', seat, firstCombo(hand))).bestId).toBe(best);
    expectBest('UTG', 'KTo', 'fold');
    expectBest('UTG+1', 'A2s', 'raise:open');
    expectBest('LJ', '76s', 'raise:open');
    expectBest('HJ', '65s', 'raise:open');
    expectBest('CO', 'J9o', 'fold');
    expectBest('BTN', 'Q2s', 'raise:open');
    // 98s UTG: fold, open also accepted; the reference mix (60% open) is not shown against the fold.
    const r = preflopStrategy(buildPreflopSpot('pf_rfi', 'UTG', firstCombo('98s')));
    expect(r.bestId).toBe('fold');
    expect(r.actions.find((a) => a.id === 'raise:open')!.freq).toBeLessThanOrEqual(0.5);
    expect(gradeAction(r, 'raise:open', 2.5).grade).toBe('acceptable');
  });
  it('BB near-ties show the chart action with the larger share (HJ 77)', () => {
    const r = preflopStrategy(buildPreflopSpot('pf_bb_vs_open', 'HJ', firstCombo('77')));
    expect(r.bestId).toBe('allin');
    const f = Object.fromEntries(r.actions.map((a) => [a.id, a.freq]));
    expect(f.allin).toBeGreaterThanOrEqual(f['raise:3bet']);
  });
  it('BB: AA 3-bets vs UTG, 72o folds, the price is 20.3%', () => {
    const aa = preflopStrategy(buildPreflopSpot('pf_bb_vs_open', 'UTG', cards('AsAh')));
    expect(aa.bestId).toBe('raise:3bet');
    const junk = preflopStrategy(buildPreflopSpot('pf_bb_vs_open', 'UTG', cards('7c2d')));
    expect(junk.bestId).toBe('fold');
    expect(junk.facts.potOdds).toBeCloseTo(0.2034, 3);
    // Jamming 72o is a big mistake, calling a small one.
    const g = (id: string) => gradeAction(junk, id, 4.7).evLoss;
    expect(g('allin')).toBeGreaterThan(g('call'));
    expect(g('allin')).toBeGreaterThan(1.5);
  });
  it('getStrategy dispatches preflop spots to the chart', async () => {
    const r = await getStrategy(buildPreflopSpot('pf_rfi', 'BTN', cards('KsQs')));
    expect(r.source).toBe('chart');
    expect(r.bestId).toBe('raise:open');
  });
  it('opening widths grow towards the button', () => {
    const w = RFI_SEATS.map((s) => openWidth(s));
    for (let i = 1; i < w.length; i++) expect(w[i]).toBeGreaterThan(w[i - 1]);
    expect(w[0]).toBeGreaterThan(0.1);
    expect(w[5]).toBeLessThan(0.7);
  });
  it('EVs per hand are cached and deterministic', () => {
    expect(evaluateRfi('HJ', 'A5s')).toBe(evaluateRfi('HJ', 'A5s'));
    expect(evaluateBb('BTN', 'K7o').evs).toEqual(evaluateBb('BTN', 'K7o').evs);
  });
});

describe('preflop explanations', () => {
  it('agree with the grade, quote real numbers and leave no placeholder unfilled', () => {
    let n = 0;
    for (const node of ['pf_rfi', 'pf_bb_vs_open'] as const)
      for (const seat of RFI_SEATS)
        for (const hand of ALL_CLASSES) {
          const spot = buildPreflopSpot(node, seat, firstCombo(hand));
          const res = preflopStrategy(spot);
          for (const a of res.actions) {
            const g = gradeAction(res, a.id, spot.pot);
            const ex = explainPreflop(res, g, spot);
            n++;
            const all = [ex.headline, ...ex.short, ...ex.detail, ex.yourChoice, ...ex.caveats];
            for (const s of all) expect(s, `${node} ${seat} ${hand} ${a.id}: ${s}`).not.toMatch(/\{\w+\}|undefined|NaN/);
            expect(ex.short.length).toBeGreaterThanOrEqual(2);
            expect(ex.short.length).toBeLessThanOrEqual(4);
            expect(ex.headline.toLowerCase()).toContain(g.grade === 'best' ? 'you chose it' : g.grade);
            if (g.grade !== 'best') expect(ex.headline).toContain(bb2(g.evLoss));
            expect(ex.caveats).toContain('Chart answer; bb loss is a rough estimate.');
            if (node === 'pf_bb_vs_open') {
              expect(ex.caveats).toContain('BB defence ranges are unverified.');
              expect(ex.detail.join(' ')).toContain('20.3%');
            } else expect(ex.detail.join(' ')).toContain(`${seat} opens about`);
            expect(ex.rule).toBeTruthy();
            expect(ex.short.join(' ')).not.toContain('%');
            if (g.grade === 'mistake') expect(ex.yourChoice).toContain(bb2(g.evLoss));
          }
        }
    expect(n).toBe(6 * 169 * 2 + 6 * 169 * 4);
  });
  it('explains an action shown at 35% that is still graded a mistake (HJ JTs call)', () => {
    const spot = buildPreflopSpot('pf_bb_vs_open', 'HJ', firstCombo('JTs'));
    const res = preflopStrategy(spot);
    const g = gradeAction(res, 'call', spot.pot);
    expect(g.grade).toBe('mistake');
    const ex = explainPreflop(res, g, spot);
    expect(ex.detail.join(' ')).toMatch(/35% cut-off/);
  });
  it('argues size against size when the wrong re-raise is chosen', () => {
    let n = 0;
    for (const op of RFI_SEATS)
      for (const hand of ALL_CLASSES) {
        const spot = buildPreflopSpot('pf_bb_vs_open', op, firstCombo(hand));
        const res = preflopStrategy(spot);
        const other = res.bestId === 'allin' ? 'raise:3bet' : res.bestId === 'raise:3bet' ? 'allin' : null;
        if (!other) continue;
        const g = gradeAction(res, other, spot.pot);
        if (g.grade !== 'mistake') continue;
        const ex = explainPreflop(res, g, spot);
        expect(ex.yourChoice, `${op} ${hand}`).toMatch(/stack-to-pot ratio/);
        expect(ex.yourChoice).not.toMatch(/you have only|seeing a flop/);
        n++;
      }
    expect(n).toBeGreaterThan(50);
  });
  it('BB call maths in the explanation reproduces the displayed call EV', () => {
    let n = 0;
    for (const op of RFI_SEATS)
      for (const hand of ALL_CLASSES) {
        const spot = buildPreflopSpot('pf_bb_vs_open', op, firstCombo(hand));
        const res = preflopStrategy(spot);
        const r = res.reasons.find((x) => x.key === 'bb_call_math' || x.key === 'bb_call_math_implied');
        if (!r) continue;
        const v = r.vars as Record<string, string | number>;
        const implied = r.key === 'bb_call_math_implied' ? Number(v.implied) : 0;
        const calc = (Number(v.eq) / 100) * (Number(v.realisation) / 100) * Number(v.pot) - Number(v.toCall) + implied;
        const shown = res.actions.find((a) => a.id === 'call')!.ev;
        expect(Math.abs(calc - shown), `${op} ${hand}`).toBeLessThan(0.08);
        expect(Math.abs(Number(String(v.evCall).replace('+', '')) - shown)).toBeLessThan(0.006);
        n++;
      }
    expect(n).toBeGreaterThan(400);
    // AQo vs UTG: the implied-odds term is spelled out.
    const aq = preflopStrategy(buildPreflopSpot('pf_bb_vs_open', 'UTG', firstCombo('AQo')));
    expect(aq.reasons.some((x) => x.key === 'bb_call_math_implied')).toBe(true);
  });
  it('a low-frequency chart action graded a mistake says why (UTG AQo 3-bet)', () => {
    const spot = buildPreflopSpot('pf_bb_vs_open', 'UTG', firstCombo('AQo'));
    const res = preflopStrategy(spot);
    const g = gradeAction(res, 'raise:3bet', spot.pot);
    expect(g.grade).toBe('mistake');
    expect(explainPreflop(res, g, spot).yourChoice).toMatch(/about 5% of the time, but only answers played at least 35%.*call/);
  });
  it('a hand one step above the edge is not called comfortably inside, nor clear (HJ A9o)', () => {
    const spot = buildPreflopSpot('pf_rfi', 'HJ', firstCombo('A9o'));
    const res = preflopStrategy(spot);
    expect(res.confidence).toBe('standard');
    const ex = explainPreflop(res, gradeAction(res, 'raise:open', spot.pot), spot);
    expect(ex.short.join(' ')).toContain('close to the edge: HJ opens offsuit aces down to A8o');
    const far = buildPreflopSpot('pf_rfi', 'HJ', firstCombo('AJo'));
    expect(explainPreflop(preflopStrategy(far), gradeAction(preflopStrategy(far), 'raise:open', far.pot), far).short.join(' ')).toContain('comfortably inside');
  });
  it('names the range edge concretely', () => {
    const spot = buildPreflopSpot('pf_rfi', 'UTG', firstCombo('K7s'));
    const ex = explainPreflop(preflopStrategy(spot), gradeAction(preflopStrategy(spot), 'raise:open', 2.5), spot);
    expect(ex.short.join(' ')).toContain('UTG opens suited kings only down to K8s');
    expect(ex.yourChoice).toMatch(/Opening loses about 0\.\d\dbb: K7s is outside the UTG range/);
  });
});

describe('preflop timing', () => {
  it('evaluates all 2028 chart decisions quickly', () => {
    const t0 = performance.now();
    for (const seat of RFI_SEATS) for (const hand of ALL_CLASSES) preflopStrategy(buildPreflopSpot('pf_bb_vs_open', seat, firstCombo(hand)));
    const ms = performance.now() - t0;
    console.log(`preflopStrategy x1014 (BB, warm caches after the grading tests): ${ms.toFixed(0)} ms`);
    expect(ms).toBeLessThan(2000 * SLOW);
  });
});

it('counts combinations removed by one or two aces', () => {
  for (const [hand, remaining] of [['AsKd', '3'], ['AsAd', '1']]) {
    const s = buildPreflopSpot('pf_bb_vs_open', 'BTN', cards(hand));
    const r = preflopStrategy(s);
    expect(explainPreflop(r, gradeAction(r, 'fold', s.pot), s).short.join(' ')).toContain('from 6 to ' + remaining);
  }
});

it('compares the opening and calling ranges when a big blind shove is a mistake', () => {
  const s = buildPreflopSpot('pf_bb_vs_open', 'UTG', cards('7c2d'));
  const r = preflopStrategy(s);
  const explain = (id: string) => explainPreflop(r, gradeAction(r, id, s.pot), s).short.join(' ');
  expect(explain('allin')).toMatch(/28bb.*4.7bb.*opening range.*call a shove/);
  expect(explain('call')).not.toContain('28bb');
});
