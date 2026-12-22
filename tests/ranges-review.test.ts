import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ALL_CLASSES, CLASS_COMBOS, COMBO_CARDS, COMBO_CLASS, NUM_COMBOS, classComboCount } from '../src/core/hands';
import { rankOf, suitOf } from '../src/core/cards';
import { rangeSize } from '../src/core/range';
import {
  BB_ACTIONS,
  RFI_ACTIONS,
  RFI_SEATS,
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
import { SLOW } from './helpers/timing';

const read = (name: string) => readFileSync(new URL(`../content/ranges/30bb/${name}`, import.meta.url), 'utf8');
const RFI_TEXT = read('rfi.csv');
const BB_TEXT = read('bb_defence.csv');

/** What a spreadsheet typically writes back: BOM, CRLF, no final newline. */
const asSpreadsheet = (t: string) => '﻿' + t.trimEnd().replace(/\n/g, '\r\n');

describe('CSV reader edge cases', () => {
  it('handles quotes, escaped quotes, quoted newlines and CRLF', () => {
    expect(parseCsv('a,b\r\n"x ""y""",2\r\n"multi\nline",3')).toEqual([
      { a: 'x "y"', b: '2' },
      { a: 'multi\nline', b: '3' },
    ]);
  });

  it('keeps a trailing empty field', () => {
    expect(parseCsv('a,b\n1,')).toEqual([{ a: '1', b: '' }]);
  });

  it('skips blank lines and rows of only commas (left behind by spreadsheets)', () => {
    expect(parseCsv('a,b\n\n1,2\n,\n  \n3,4\n,\n')).toEqual([
      { a: '1', b: '2' },
      { a: '3', b: '4' },
    ]);
  });

  it('rejects a row with the wrong number of fields', () => {
    expect(() => parseCsv('a,b\n1,2,3\n')).toThrow(/3 fields, expected 2/);
  });

  it('parses spreadsheet-saved files (BOM, CRLF, no final newline) to the same charts', () => {
    expect(parseRfiCsv(asSpreadsheet(RFI_TEXT))).toEqual(parseRfiCsv(RFI_TEXT));
    expect(parseBbDefenceCsv(asSpreadsheet(BB_TEXT))).toEqual(parseBbDefenceCsv(BB_TEXT));
  });
});

describe('parser validation', () => {
  const header = RFI_TEXT.split('\n')[0];
  const bbHeader = BB_TEXT.split('\n')[0];

  it('rejects duplicates, unknown seats, missing columns and bad actions in rfi.csv', () => {
    const dup = RFI_TEXT.replace('UTG,AKs,', 'UTG,AA,');
    expect(() => parseRfiCsv(dup)).toThrow(/duplicate UTG AA/);
    expect(() => parseRfiCsv(RFI_TEXT.replace('UTG,AA,', 'UTG+2,AA,'))).toThrow(/unknown seat/);
    expect(() => parseRfiCsv(RFI_TEXT.replace(header, header.replace('mix_raise', 'mix')))).toThrow(/missing column "mix_raise"/);
    expect(() => parseRfiCsv(RFI_TEXT.replace('UTG,AA,raise,raise,', 'UTG,AA,raise|fold,raise|fold,'))).toThrow(/exactly one/);
    expect(() => parseRfiCsv(RFI_TEXT.replace('UTG,AA,raise,raise,', 'UTG,AA,raise,,'))).toThrow(/unknown action ""/);
    expect(() => parseRfiCsv(RFI_TEXT.replace('UTG,AA,raise,raise,', 'UTG,AA,raise,raise|raise,'))).toThrow(/repeated/);
    expect(() => parseRfiCsv(RFI_TEXT.replace('UTG,AA,raise,raise,1.000', 'UTG,AA,raise,raise,1.5'))).toThrow(/bad frequency/);
    expect(() => parseRfiCsv(RFI_TEXT.replace('UTG,AA,raise,raise,1.000', 'UTG,AA,raise,raise,'))).toThrow(/bad frequency/);
    expect(() => parseRfiCsv(RFI_TEXT.replace('UTG,AA,raise,raise,1.000', 'UTG,AA,raise,raise,-0.1'))).toThrow(/bad frequency/);
    expect(() => parseRfiCsv(RFI_TEXT.replace('UTG,AA,raise', 'UTG,aa,raise'))).toThrow(/unknown hand/);
    expect(() => parseRfiCsv(RFI_TEXT.replace('UTG,AKs,', 'UTG,KAs,'))).toThrow(/unknown hand/);
    expect(() => parseRfiCsv(header + '\n')).toThrow(/no rows/);
    // A seat missing entirely.
    const noBtn = RFI_TEXT.split('\n').filter((l) => !l.startsWith('BTN,')).join('\n');
    expect(() => parseRfiCsv(noBtn)).toThrow(/no rows for BTN/);
  });

  it('accepts accepted lists in any order and stores them canonically', () => {
    const t = RFI_TEXT.replace('UTG,AA,raise,raise,', 'UTG,AA,raise,fold|raise,');
    expect(parseRfiCsv(t).get('UTG')!.get('AA')!.accepted).toEqual(['raise', 'fold']);
  });

  it('checks bb_defence.csv sums, flags and columns', () => {
    // 0.001 off is three-decimal rounding; 0.002 off is a typo.
    expect(() => parseBbDefenceCsv(BB_TEXT.replace('UTG,AA,0.000,1.000', 'UTG,AA,0.001,1.000'))).not.toThrow();
    expect(() => parseBbDefenceCsv(BB_TEXT.replace('UTG,AA,0.000,1.000', 'UTG,AA,0.002,1.000'))).toThrow(/sum/);
    expect(() => parseBbDefenceCsv(BB_TEXT.replace('UTG,AA,0.000,1.000,0.000,0.000,raise,raise,no', 'UTG,AA,0.000,1.000,0.000,0.000,raise,raise,maybe'))).toThrow(/verified/);
    expect(() => parseBbDefenceCsv(BB_TEXT.replace('UTG,AA,0.000,1.000,0.000,0.000,raise,raise', 'UTG,AA,0.000,1.000,0.000,0.000,call,raise'))).toThrow(/not in accepted/);
    expect(() => parseBbDefenceCsv(BB_TEXT.replace(bbHeader, bbHeader.replace('allin', 'jam')))).toThrow(/missing column "allin"/);
    expect(() => parseBbDefenceCsv(BB_TEXT.replace('UTG,AKs,', 'UTG,AA,'))).toThrow(/duplicate UTG AA/);
    const yes = parseBbDefenceCsv(BB_TEXT.replace('UTG,AA,0.000,1.000,0.000,0.000,raise,raise,no', 'UTG,AA,0.000,1.000,0.000,0.000,raise,raise,yes'));
    expect(yes.get('UTG')!.get('AA')!.verified).toBe(true);
  });
});

describe('ranges at combo level', () => {
  it('opening ranges give every combo of a class its class weight (suit isomorphic) and nothing else', () => {
    for (const seat of RFI_SEATS) {
      const r = openingRange(seat);
      const chart = rfiChart(seat);
      for (let ci = 0; ci < NUM_COMBOS; ci++) expect(r[ci], `${seat} combo ${ci}`).toBe(rfiWeight(chart.get(COMBO_CLASS[ci])!));
    }
  });

  it('class combos are 6 / 4 / 12 with the right suits, covering all 1326 combos once', () => {
    const seen = new Set<number>();
    for (const h of ALL_CLASSES) {
      const combos = CLASS_COMBOS.get(h)!;
      expect(combos.length).toBe(classComboCount(h));
      for (const ci of combos) {
        const [a, b] = COMBO_CARDS[ci];
        if (h.length === 2) expect(rankOf(a)).toBe(rankOf(b));
        else expect(suitOf(a) === suitOf(b)).toBe(h[2] === 's');
        seen.add(ci);
      }
    }
    expect(seen.size).toBe(NUM_COMBOS);
  });

  it('BB action ranges partition every combo: allin + raise + call + fold = 1', () => {
    for (const op of RFI_SEATS) {
      const [al, ra, ca, def, three] = [bbAllinRange(op), bbRaiseRange(op), bbCallingRange(op), bbDefendRange(op), bbThreeBetRange(op)];
      const chart = bbDefence(op);
      for (let ci = 0; ci < NUM_COMBOS; ci++) {
        const f = chart.get(COMBO_CLASS[ci])!.freqs;
        expect(al[ci] + ra[ci] + ca[ci] + f.fold).toBeCloseTo(1, 9);
        expect(def[ci]).toBeCloseTo(al[ci] + ra[ci] + ca[ci], 9);
        expect(three[ci]).toBeCloseTo(al[ci] + ra[ci], 9);
        expect(def[ci]).toBeGreaterThanOrEqual(0);
        expect(def[ci]).toBeLessThanOrEqual(1);
      }
    }
  });

  it('every accessor returns an independent copy and repeated calls agree', () => {
    for (const f of [openingRange, bbAllinRange, bbRaiseRange, bbCallingRange, bbDefendRange, bbThreeBetRange]) {
      const a = f('CO');
      const b = f('CO');
      expect(a).not.toBe(b);
      expect(Array.from(a)).toEqual(Array.from(b));
      a.fill(0.777);
      expect(f('CO')[0]).not.toBe(0.777);
    }
  });
});

describe('poker sanity of the data', () => {
  it('premiums always open and the worst hands never do', () => {
    for (const seat of RFI_SEATS) {
      const c = rfiChart(seat);
      for (const h of ['AA', 'KK', 'QQ', 'JJ', 'AKs', 'AKo']) expect(c.get(h)!.accepted, `${seat} ${h}`).toEqual(['raise']);
      for (const h of ['72o', '32o', '83o']) expect(c.get(h)!.accepted, `${seat} ${h}`).toEqual(['fold']);
    }
  });

  it('a RFI action of raise always has a raise-heavy or corrected/borderline reference mix', () => {
    for (const seat of RFI_SEATS)
      for (const [h, e] of rfiChart(seat)) {
        const borderline = e.accepted.length === 2;
        if (e.note === 'corrected' || borderline) continue;
        if (e.action === 'raise') expect(e.mixRaise, `${seat} ${h}`).toBeGreaterThanOrEqual(0.5);
        else expect(e.mixRaise, `${seat} ${h}`).toBeLessThanOrEqual(0.5);
      }
  });

  it('BB never folds pairs or suited hands (one known exception) and never folds AA-TT, AK', () => {
    for (const op of RFI_SEATS)
      for (const [h, e] of bbDefence(op)) {
        if (h.length === 3 && h[2] === 'o') continue;
        if (op === 'UTG+1' && h === '72s') continue;
        expect(e.freqs.fold, `${op} ${h}`).toBe(0);
      }
    for (const op of RFI_SEATS)
      for (const h of ['AA', 'KK', 'QQ', 'JJ', 'TT', 'AKs', 'AKo']) expect(bbDefence(op).get(h)!.freqs.fold).toBe(0);
  });

  it('BB defends wider against later openers (from UTG+1 on)', () => {
    const def = RFI_SEATS.map((op) => rangeSize(bbDefendRange(op)));
    for (let i = 2; i < def.length; i++) expect(def[i], RFI_SEATS[i]).toBeGreaterThan(def[i - 1]);
    // Jams widen monotonically as the opener's range widens.
    const jam = RFI_SEATS.map((op) => rangeSize(bbAllinRange(op)));
    for (let i = 1; i < jam.length; i++) expect(jam[i], RFI_SEATS[i]).toBeGreaterThan(jam[i - 1]);
  });

  it('action and accepted use only known actions in canonical order', () => {
    for (const seat of RFI_SEATS)
      for (const e of rfiChart(seat).values()) expect(e.accepted).toEqual(RFI_ACTIONS.filter((a) => e.accepted.includes(a)));
    for (const op of RFI_SEATS)
      for (const e of bbDefence(op).values()) {
        expect(e.accepted).toEqual(BB_ACTIONS.filter((a) => e.accepted.includes(a)));
        expect(e.accepted).toContain(e.action);
      }
  });
});

describe('performance', () => {
  it('parses both files and builds all ranges quickly', () => {
    const t0 = performance.now();
    for (let i = 0; i < 10; i++) {
      parseRfiCsv(RFI_TEXT);
      parseBbDefenceCsv(BB_TEXT);
    }
    const parseMs = (performance.now() - t0) / 10;
    const t1 = performance.now();
    for (let i = 0; i < 1000; i++) openingRange('BTN');
    const copyUs = ((performance.now() - t1) / 1000) * 1000;
    console.log(`parse both CSVs: ${parseMs.toFixed(2)} ms; cached range copy: ${copyUs.toFixed(1)} us`);
    expect(parseMs).toBeLessThan(50 * SLOW);
    expect(copyUs).toBeLessThan(200);
  });
});

describe('consistency across openers and kickers', () => {
  const RANKS = 'AKQJT98765432';
  const defend = (op: (typeof RFI_SEATS)[number], h: string) => 1 - bbDefence(op).get(h)!.freqs.fold;

  it('never requires a call vs a tighter opener where a wider opener must fold (known exceptions listed)', () => {
    // A wider opener means the BB has more equity, so a hand that must be called vs an earlier seat
    // can't be a pure fold vs a later one. Widened hands keep fold accepted, so there are no exceptions.
    const known = new Set<string>([]);
    const found: string[] = [];
    for (let i = 0; i < RFI_SEATS.length; i++)
      for (let j = i + 1; j < RFI_SEATS.length; j++)
        for (const h of ALL_CLASSES) {
          const tight = bbDefence(RFI_SEATS[i]).get(h)!.accepted;
          const wide = bbDefence(RFI_SEATS[j]).get(h)!.accepted;
          if (!tight.includes('fold') && wide.includes('fold') && !wide.includes('call')) found.push(`${RFI_SEATS[i]}<${RFI_SEATS[j]} ${h}`);
        }
    expect(found.filter((x) => !known.has(x))).toEqual([]);
    expect([...known].filter((x) => !found.includes(x)), 'stale known exception').toEqual([]);
  });

  it('defends at least as often vs a wider opener, within 10 points (known exceptions listed)', () => {
    // UTG 53o / 72s / 75o / 86o are defended more vs UTG than vs some later seats in the reference charts themselves.
    const known = new Set([
      'UTG>UTG+1 53o', 'UTG>UTG+1 72s', 'UTG>UTG+1 75o', 'UTG>UTG+1 86o',
      'UTG>LJ 53o', 'UTG>LJ 75o', 'UTG>LJ 86o', 'UTG>HJ 53o', 'UTG>HJ 75o', 'UTG>CO 53o',
    ]);
    const found: string[] = [];
    for (let i = 0; i < RFI_SEATS.length; i++)
      for (let j = i + 1; j < RFI_SEATS.length; j++)
        for (const h of ALL_CLASSES)
          if (defend(RFI_SEATS[i], h) > defend(RFI_SEATS[j], h) + 0.1) found.push(`${RFI_SEATS[i]}>${RFI_SEATS[j]} ${h}`);
    expect(found.filter((x) => !known.has(x))).toEqual([]);
  });

  it('a better kicker is never defended much less than a worse one in the same row', () => {
    for (const op of RFI_SEATS)
      for (const t of ['s', 'o'])
        for (let i = 0; i < RANKS.length; i++)
          for (let j = i + 1; j + 1 < RANKS.length; j++) {
            const hi = RANKS[i] + RANKS[j] + t;
            const lo = RANKS[i] + RANKS[j + 1] + t;
            expect(defend(op, lo), `${op} ${hi} vs ${lo}`).toBeLessThanOrEqual(defend(op, hi) + 0.2);
          }
  });

  it('BB action is fold exactly when the fold share is at least one half', () => {
    for (const op of RFI_SEATS)
      for (const [h, e] of bbDefence(op)) expect(e.action === 'fold', `${op} ${h}`).toBe(e.freqs.fold >= 0.5);
  });

  it('RFI notes are only "" or "corrected"', () => {
    // Borderline hands can have a pure reference mix (UTG A2s is 0 but accepts raise|fold), so only the note is checked.
    for (const seat of RFI_SEATS) for (const [h, e] of rfiChart(seat)) expect(['', 'corrected'], `${seat} ${h}`).toContain(e.note);
  });

  it('opening weights per seat match a hand count from first principles', () => {
    // 6 combos per pair, 4 per suited hand, 12 per offsuit hand; weights 1 / 0.5 / 0.
    for (const seat of RFI_SEATS) {
      let combos = 0;
      for (const [h, e] of rfiChart(seat)) combos += rfiWeight(e) * (h.length === 2 ? 6 : h[2] === 's' ? 4 : 12);
      expect(rangeSize(openingRange(seat))).toBeCloseTo(combos, 9);
    }
  });
});
