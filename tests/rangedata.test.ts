import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ALL_CLASSES, classComboCount } from '../src/core/hands';
import { rangeSize } from '../src/core/range';
import {
  BB_ACTIONS,
  type BbAction,
  type BbFreqs,
  RFI_SEATS,
  type RfiSeat,
  bbAllinRange,
  bbCallingRange,
  bbDefence,
  bbDefendRange,
  bbRaiseRange,
  bbThreeBetRange,
  openingRange,
  parseBbDefenceCsv,
  parseCsv,
  parseRfiCsv,
  rfiChart,
  rfiWeight,
} from '../src/core/rangedata';

const read = (name: string) => readFileSync(new URL(`../content/ranges/30bb/${name}`, import.meta.url), 'utf8');
const RFI = parseRfiCsv(read('rfi.csv'));
const BB = parseBbDefenceCsv(read('bb_defence.csv'));

/** Combo-weighted share of all 1326 combos, in percent. */
function pctOf(weight: (hand: string) => number): number {
  let s = 0;
  for (const h of ALL_CLASSES) s += weight(h) * classComboCount(h);
  return (s / 1326) * 100;
}

describe('rfi.csv', () => {
  it('has all 169 hands for each seat', () => {
    for (const seat of RFI_SEATS) {
      const c = RFI.get(seat)!;
      expect(c.size).toBe(169);
      for (const h of ALL_CLASSES) expect(c.has(h)).toBe(true);
    }
  });

  it('keeps the known corrections', () => {
    const e = (seat: RfiSeat, h: string) => RFI.get(seat)!.get(h)!;
    expect(e('UTG', '97s').action).toBe('fold');
    expect(e('LJ', '97s').action).toBe('fold');
    expect(e('HJ', '97s').action).toBe('raise');
    expect(e('LJ', '65s').action).toBe('fold');
    expect(e('HJ', '65s').action).toBe('raise');
    expect(e('UTG', 'A2s').accepted).toEqual(['raise', 'fold']);
    expect(e('UTG', 'KTo').action).toBe('fold');
    expect(e('UTG', 'KTo').accepted).toEqual(['fold']);
  });

  it('opens the expected share of hands per seat', () => {
    const expected: Record<RfiSeat, number> = { UTG: 17.65, 'UTG+1': 19.61, LJ: 23.83, HJ: 27.6, CO: 34.69, BTN: 46.15 };
    for (const seat of RFI_SEATS) {
      const c = RFI.get(seat)!;
      expect(pctOf((h) => rfiWeight(c.get(h)!))).toBeCloseTo(expected[seat], 1);
    }
  });

  it('nests from early to late seats, apart from known deliberate corrections', () => {
    // CO 65s is a borderline open (raise|fold, weight 0.5) while HJ 65s is a full raise after a correction.
    const knownExceptions = new Set(['HJ>CO 65s']);
    const found: string[] = [];
    for (let i = 0; i + 1 < RFI_SEATS.length; i++) {
      const a = RFI.get(RFI_SEATS[i])!;
      const b = RFI.get(RFI_SEATS[i + 1])!;
      for (const h of ALL_CLASSES)
        if (rfiWeight(a.get(h)!) > rfiWeight(b.get(h)!)) found.push(`${RFI_SEATS[i]}>${RFI_SEATS[i + 1]} ${h}`);
    }
    expect(found.filter((x) => !knownExceptions.has(x))).toEqual([]);
    // UTG is inside HJ, HJ inside BTN (strict check on full opens only).
    for (const [early, late] of [['UTG', 'HJ'], ['HJ', 'BTN']] as const)
      for (const h of ALL_CLASSES)
        if (RFI.get(early)!.get(h)!.action === 'raise') expect(rfiWeight(RFI.get(late)!.get(h)!), `${late} ${h}`).toBeGreaterThan(0);
  });

  it('builds opening ranges with raise = 1 and borderline = 0.5', () => {
    const utg = openingRange('UTG');
    expect(rangeSize(utg)).toBeCloseTo((17.65 / 100) * 1326, 0);
    expect(rfiChart('UTG').get('AA')!.action).toBe('raise');
    // A2s at UTG is borderline.
    const btn = openingRange('BTN');
    expect(rangeSize(btn)).toBeGreaterThan(rangeSize(utg));
    // Returned ranges are copies.
    utg[0] = 0.123;
    expect(openingRange('UTG')[0]).not.toBe(0.123);
  });
});

// Reference totals per chart before the 2.2x adjustment (percent of all combos).
const REFERENCE_TOTALS: Record<RfiSeat, BbFreqs> = {
  UTG: { allin: 0.99, raise: 4.87, call: 55.49, fold: 38.64 },
  'UTG+1': { allin: 1.99, raise: 6.33, call: 52.76, fold: 38.91 },
  LJ: { allin: 3.09, raise: 6.68, call: 54.04, fold: 36.2 },
  HJ: { allin: 4.95, raise: 6.12, call: 55.14, fold: 33.8 },
  CO: { allin: 7.73, raise: 6.52, call: 57.37, fold: 28.37 },
  BTN: { allin: 11.09, raise: 6.51, call: 59.69, fold: 22.71 },
};

// Call/fold of each widened hand before the 2.2x adjustment.
type CF = { call: number; fold: number };
const ORIGINAL: Record<RfiSeat, Record<string, CF>> = {
  UTG: { K5o: { call: 0.0, fold: 1.0 }, J8o: { call: 0.397, fold: 0.603 }, '75o': { call: 0.446, fold: 0.554 }, '53o': { call: 0.453, fold: 0.547 } },
  'UTG+1': {
    K5o: { call: 0.797, fold: 0.203 },
    K4o: { call: 0.0, fold: 1.0 },
    Q7o: { call: 0.0, fold: 1.0 },
    Q6o: { call: 0.2, fold: 0.8 },
    Q5o: { call: 0.0, fold: 1.0 },
    '97o': { call: 0.804, fold: 0.196 },
    '86o': { call: 0.452, fold: 0.548 },
    '72s': { call: 0.553, fold: 0.447 },
  },
  LJ: {
    K4o: { call: 0.795, fold: 0.205 },
    K3o: { call: 0.0, fold: 1.0 },
    K2o: { call: 0.0, fold: 1.0 },
    Q6o: { call: 0.5, fold: 0.451 },
    Q5o: { call: 0.0, fold: 1.0 },
    '86o': { call: 0.648, fold: 0.352 },
  },
  HJ: { K3o: { call: 0.348, fold: 0.599 }, K2o: { call: 0.0, fold: 1.0 }, Q5o: { call: 0.598, fold: 0.402 }, J7o: { call: 0.647, fold: 0.353 } },
  CO: {
    Q3o: { call: 0.199, fold: 0.801 },
    Q2o: { call: 0.0, fold: 1.0 },
    J6o: { call: 0.846, fold: 0.154 },
    J5o: { call: 0.0, fold: 1.0 },
    J4o: { call: 0.0, fold: 1.0 },
    '75o': { call: 0.599, fold: 0.401 },
  },
  BTN: { J4o: { call: 0.45, fold: 0.55 }, J3o: { call: 0.0, fold: 1.0 }, '64o': { call: 0.201, fold: 0.799 }, '53o': { call: 0.353, fold: 0.647 } },
};

/** Our-play rule: drop actions under 10%, renormalise; top action (ties within 0.02 go to the order allin, raise, call, fold);
 * accepted = every action with at least 35%. */
function ourPlay(f: BbFreqs): { action: BbAction; accepted: BbAction[] } {
  const kept = BB_ACTIONS.filter((a) => f[a] >= 0.1);
  const s = kept.reduce((t, a) => t + f[a], 0);
  const share = (a: BbAction) => f[a] / s;
  const best = Math.max(...kept.map(share));
  const action = kept.find((a) => share(a) >= best - 0.02)!;
  const accepted = kept.filter((a) => share(a) >= 0.35);
  return { action, accepted: accepted.includes(action) ? accepted : [action, ...accepted] };
}

describe('bb_defence.csv', () => {
  it('has all 169 hands per opener, frequencies summing to 1', () => {
    for (const op of RFI_SEATS) {
      const c = BB.get(op)!;
      expect(c.size).toBe(169);
      for (const h of ALL_CLASSES) {
        const e = c.get(h)!;
        const sum = BB_ACTIONS.reduce((t, a) => t + e.freqs[a], 0);
        expect(Math.abs(sum - 1)).toBeLessThan(1e-9);
        // The README tells you to set verified=yes once a chart is checked, so the test must not pin it.
        expect(typeof e.verified).toBe('boolean');
      }
    }
  });

  it('matches the reference totals within 0.5pp before the 2.2x adjustment', () => {
    for (const op of RFI_SEATS) {
      const c = BB.get(op)!;
      const before = (h: string): BbFreqs => {
        const f = { ...c.get(h)!.freqs };
        const o = ORIGINAL[op][h];
        if (o) Object.assign(f, o);
        return f;
      };
      for (const a of BB_ACTIONS) {
        const measured = pctOf((h) => before(h)[a]);
        expect(Math.abs(measured - REFERENCE_TOTALS[op][a]), `${op} ${a}: ${measured.toFixed(2)} vs ${REFERENCE_TOTALS[op][a]}`).toBeLessThan(0.5);
      }
    }
  });

  it('only widens a few hands, moving a limited share from fold to call', () => {
    for (const op of RFI_SEATS) {
      const c = BB.get(op)!;
      const widened = ALL_CLASSES.filter((h) => c.get(h)!.note === 'widened for 2.2x');
      expect(widened.sort()).toEqual(Object.keys(ORIGINAL[op]).sort());
      expect(widened.length).toBeLessThanOrEqual(8);
      for (const h of ALL_CLASSES) expect(['', 'widened for 2.2x']).toContain(c.get(h)!.note);
      for (const h of widened) {
        const f = c.get(h)!.freqs;
        const o = ORIGINAL[op][h];
        const gainedCall = f.call - o.call;
        const lostFold = o.fold - f.fold;
        expect(gainedCall, `${op} ${h}`).toBeGreaterThan(0.04);
        expect(gainedCall, `${op} ${h}`).toBeLessThanOrEqual(0.5);
        expect(Math.abs(gainedCall - lostFold), `${op} ${h}`).toBeLessThan(0.003);
        // offsuit or suited trash only: never a pair, never touching the raise/all-in shares
        expect(h.length).toBe(3);
      }
      // The defend share grows by at most 2.5% of hands.
      const added = pctOf((h) => (ORIGINAL[op][h] ? c.get(h)!.freqs.call - ORIGINAL[op][h].call : 0));
      expect(added).toBeGreaterThan(0);
      expect(added).toBeLessThan(2.5);
    }
  });

  it('derives action and accepted from the frequencies (widened hands accept the before/after union)', () => {
    const ORDER: BbAction[] = ['allin', 'raise', 'call', 'fold'];
    for (const op of RFI_SEATS)
      for (const [h, e] of BB.get(op)!) {
        const want = ourPlay(e.freqs);
        expect(e.action, `${op} ${h}`).toBe(want.action);
        const o = ORIGINAL[op][h];
        if (e.note === 'widened for 2.2x' && o) {
          const before = ourPlay({ ...e.freqs, call: o.call, fold: o.fold }).accepted;
          expect(e.accepted, `${op} ${h}`).toEqual(ORDER.filter((a) => before.includes(a) || want.accepted.includes(a)));
        } else expect(e.accepted, `${op} ${h}`).toEqual(want.accepted);
      }
  });

  it('spot checks a few cells', () => {
    const utg = BB.get('UTG')!;
    expect(utg.get('AA')!.action).toBe('raise');
    expect(utg.get('96o')!.action).toBe('fold');
    expect(utg.get('54o')!.action).toBe('call');
    expect(utg.get('TT')!.accepted).toEqual(['allin', 'raise']);
    const btn = BB.get('BTN')!;
    expect(btn.get('J3o')!.action).toBe('fold');
    expect(btn.get('22')!.action).toBe('allin');
  });

  it('builds BB ranges from the frequencies', () => {
    for (const op of RFI_SEATS) {
      const call = rangeSize(bbCallingRange(op));
      const raise = rangeSize(bbRaiseRange(op));
      const allin = rangeSize(bbAllinRange(op));
      expect(rangeSize(bbThreeBetRange(op))).toBeCloseTo(raise + allin, 6);
      expect(rangeSize(bbDefendRange(op))).toBeCloseTo(call + raise + allin, 6);
      expect((call / 1326) * 100).toBeCloseTo(pctOf((h) => bbDefence(op).get(h)!.freqs.call), 6);
    }
    // Later openers get defended wider.
    expect(rangeSize(bbDefendRange('BTN'))).toBeGreaterThan(rangeSize(bbDefendRange('UTG')));
  });
});

describe('bundled data and parsers', () => {
  it('bundled CSVs parse to the same charts as the files on disk', () => {
    for (const seat of RFI_SEATS) {
      expect(rfiChart(seat)).toEqual(RFI.get(seat));
      expect(bbDefence(seat)).toEqual(BB.get(seat));
    }
  });

  it('rejects malformed rows', () => {
    const rfi = read('rfi.csv');
    expect(() => parseRfiCsv(rfi.replace('UTG,AA,raise', 'UTG,AX,raise'))).toThrow(/unknown hand/);
    expect(() => parseRfiCsv(rfi.replace('UTG,AA,raise,raise', 'UTG,AA,raise,fold'))).toThrow(/not in accepted/);
    expect(() => parseRfiCsv(rfi.split('\n').slice(0, -2).join('\n'))).toThrow(/168 hands/);
    const bb = read('bb_defence.csv');
    expect(() => parseBbDefenceCsv(bb.replace('UTG,AA,0.000,1.000', 'UTG,AA,0.100,1.000'))).toThrow(/sum/);
    expect(parseCsv('a,b\n"x,1",2\n')).toEqual([{ a: 'x,1', b: '2' }]);
  });
});
