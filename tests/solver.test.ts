import { existsSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { canonicalFlop } from '../src/core/board';
import { cardToString, parseCards } from '../src/core/cards';
import { rngFromString } from '../src/core/rng';
import { clearSolvedDecks, makeDeck, solvedDeck } from '../src/spots/solved';
import { actionKind, gradeAction, kindFreq } from '../src/strategy/grade';
import { explainPostflop } from '../src/strategy/postflop/explain';
import type { CoachFacts } from '../src/strategy/solver/coachfacts';
import { strategyAny } from '../src/strategy/postflop/router';
import { locate, solverActions, solverNodeContext, solverStrategy } from '../src/strategy/solver/answer';
import { canonicalPerms, inversePerm, permCard } from '../src/strategy/solver/suits';
import { setSolverLoader, solverIndex } from '../src/strategy/solver/store';
import { flopSpot, turnSpot } from './postflop-helpers';
import type { Spot, StrategyResult } from '../src/strategy/types';

// A small real data set: BTN vs BB on AsJh4d, its flop decisions and the 7d turn after the flop
// checks through ('x') or a 33% c-bet is called ('s').
const DIR = 'tests/fixtures/solver';
const fixtureLoader = async (path: string): Promise<ArrayBuffer | null> => {
  const p = `${DIR}/${path}`;
  if (!existsSync(p)) return null;
  const raw = readFileSync(p);
  const b = path.endsWith('.gz') ? gunzipSync(raw) : raw;
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
};

beforeAll(() => setSolverLoader(fixtureLoader));
afterAll(() => setSolverLoader(null));

describe('suit mapping', () => {
  it('maps every suit version of a flop to the same canonical flop', () => {
    const { canon } = canonicalPerms(parseCards('AsJh4d'));
    expect(canon).toBe('AsJh4d');
    for (const f of ['AhJs4c', 'AdJc4h', 'AcJd4s']) {
      const r = canonicalPerms(parseCards(f));
      expect(r.canon).toBe(canon);
      for (const p of r.perms) expect(parseCards(f).map((c) => permCard(c, p)).sort()).toEqual(canonicalFlop(parseCards(f)).slice().sort());
    }
  });

  it('inverts permutations', () => {
    for (let p = 0; p < 24; p++) for (let c = 0; c < 52; c++) expect(permCard(permCard(c, p), inversePerm(p))).toBe(c);
  });

  it('finds every permutation of a flop with interchangeable suits', () => {
    // As7s4h: the two suits not on the board can swap, so two permutations reach the canonical form.
    expect(canonicalPerms(parseCards('Ac7c4d')).perms.length).toBe(2);
    expect(canonicalPerms(parseCards('AsJh4d')).perms.length).toBe(1);
  });
});

describe('solver answers', () => {
  it('answers the c-bet spot from the solver, with the same numbers in every suit version', async () => {
    const a = await solverStrategy(flopSpot('BTN', 'AsJh4d', 'JcTc'));
    const b = await solverStrategy(flopSpot('BTN', 'AhJs4c', 'JdTd'));
    expect(a?.source).toBe('solver');
    expect(b?.actions).toEqual(a?.actions);
    expect(b?.display).toEqual(a?.display);
    const ids = a!.actions.map((x) => x.id).sort();
    expect(ids).toEqual(['bet:large', 'bet:small', 'check']);
    // Best: among the options within 0.02bb of the top EV, the one the solver plays most.
    expect(a!.bestId).toBe(a!.actions[0].id);
    const top = Math.max(...a!.actions.map((x) => x.ev));
    const near = a!.actions.filter((x) => x.ev >= top - 0.02);
    expect(near).toContain(a!.actions[0]);
    expect(a!.actions[0].freq).toBe(Math.max(...near.map((x) => x.freq)));
    expect(a!.actions.reduce((s, x) => s + x.freq, 0)).toBeCloseTo(1, 1);
    // Range-level facts: the raiser's range has the edge on an ace-high board.
    const re = a!.facts.rangeEquity as { hero: number; villain: number };
    expect(re.hero).toBeGreaterThan(0.55);
    const agg = a!.aggregates!.heroRange!;
    expect(Object.values(agg).reduce((s, x) => s + x, 0)).toBeCloseTo(1, 2);
  });

  it('answers the BB facing a c-bet and the raiser facing a check-raise', async () => {
    const bb = await solverStrategy(flopSpot('BTN', 'AsJh4d', 'KcJc', ['bet:small']));
    expect(bb?.source).toBe('solver');
    expect(bb!.actions.map((x) => x.id)).toContain('raise:3x');
    const xr = await solverStrategy(flopSpot('BTN', 'AsJh4d', 'KdKh', ['bet:small', 'raise:3x']));
    expect(xr?.source).toBe('solver');
    expect(xr!.actions.map((x) => x.id).sort()).toEqual(['allin', 'call', 'fold']);
    expect(xr!.actions.find((x) => x.id === 'fold')!.ev).toBe(0);
  });

  it('answers turn spots on a stored turn card and not on others', async () => {
    const barrel = await solverStrategy(turnSpot('BTN', 'AsJh4d', '7d', 'QcQd', 'bet:small', ['check']));
    expect(barrel?.source).toBe('solver');
    const probe = await solverStrategy(turnSpot('BTN', 'AsJh4d', '7d', 'Tc9c', 'x', []));
    expect(probe?.node).toBe('turn_bb_probe');
    expect(await solverStrategy(turnSpot('BTN', 'AsJh4d', '2c', 'QcQd', 'bet:small', ['check']))).toBeNull();
    // A turn line whose flop file is not in the fixture (the 75% c-bet called).
    expect(await solverStrategy(turnSpot('BTN', 'AsJh4d', '7d', 'QcQd', 'bet:large', ['check']))).toBeNull();
  });

  it("explains the answer in words: the hand's job and why the other plays are worse", async () => {
    const T = (spot: Spot, r: StrategyResult, id: string) => explainPostflop(r, gradeAction(r, id, spot.pot), spot);
    const noHoles = (e: ReturnType<typeof explainPostflop>) => {
      expect([e.headline, ...e.short, e.rule ?? '', ...e.detail, e.yourChoice, ...e.caveats].join(' ')).not.toMatch(/\{\w+\}|NaN|undefined/);
      // Teach the numbers in context. Leave action frequencies in the details.
      expect(e.rule).toBeTruthy();
      expect(e.short.join(' ')).not.toMatch(/in the mix|largely unchanged|chance to win immediately|% of the time|\u2014/i);
    };
    // Top pair, top kicker: a value bet; checking gives worse hands a free card and is a mistake.
    const ak = flopSpot('BTN', 'AsJh4d', 'AcKd');
    const rak = (await solverStrategy(ak))!;
    expect(rak.facts.handRole).toBe('value');
    expect(rak.confidence).toBe('clear');
    const chk = T(ak, rak, 'check');
    expect(gradeAction(rak, 'check', ak.pot).grade).toBe('mistake');
    // The grade already shows the cost. Use this space to teach what checking misses.
    expect(chk.short.join(' ')).toMatch(/call/i);
    expect(chk.short.join(' ')).not.toMatch(/\d+bb|% equity/i);
    // Right answer: no cost line, and the same spot always reads the same.
    const right = T(ak, rak, rak.bestId);
    expect(right.short[0]).not.toMatch(/costs|gives up/);
    expect(T(ak, rak, rak.bestId)).toEqual(right);
    noHoles(chk);
    // No pair, no real draw: a bet that folds out better hands is a bluff.
    const bl = flopSpot('BTN', 'AsJh4d', '6h5h');
    const rbl = (await solverStrategy(bl))!;
    expect(rbl.facts.handRole).toBe('bluff');
    noHoles(T(bl, rbl, rbl.bestId));
    // The BB with second pair against a small bet: too good to fold.
    const bb = flopSpot('BTN', 'AsJh4d', 'Jc9c', ['bet:small']);
    const rbb = (await solverStrategy(bb))!;
    expect(rbb.bestId).toBe('call');
    const fold = T(bb, rbb, 'fold');
    expect(fold.short.join(' ')).toMatch(/small|cheap|wide/i);
    noHoles(fold);
    // Every option of every answered spot in the fixture renders without gaps.
    for (const hand of ['KcQd', '9c9d', '4c4h', 'QcJd', 'Td9d']) {
      const s = flopSpot('BTN', 'AsJh4d', hand);
      const r = await solverStrategy(s);
      if (r) for (const a of r.actions) noHoles(T(s, r, a.id));
    }
  });

  it('teaches the value sizing trade-off when betting is clear but both sizes are common', async () => {
    const spot = flopSpot('BTN', 'AsJh4d', 'AcKc');
    const r = (await solverStrategy(spot))!;
    expect(r.confidence).toBe('clear');
    for (const id of ['bet:small', 'bet:large']) {
      expect(r.actions.find((a) => a.id === id)!.freq).toBeGreaterThan(0.45);
      const e = explainPostflop(r, gradeAction(r, id, spot.pot), spot);
      expect(e.rule).toMatch(/worse hands.*pay more/i);
      expect(e.detail.join(' ')).toMatch(/79% equity.*call or raise/i);
      expect(e.headline).toContain('Bet 33% or 75%');
      expect(e.short.join(' ')).toMatch(/four/i);
      expect(e.detail.join(' ')).toMatch(/59%.*33%.*67%.*75%.*83%/);
      expect(e.caveats.join(' ')).toMatch(/all sizes/i);
      expect(e.headline).not.toContain('-0.00bb');
    }
  });

  it('explains checking against the size actually chosen, including a shove', async () => {
    const s = turnSpot('BTN', 'AsJh4d', '7d', 'QcQd', 'bet:small', ['check']);
    const r = (await solverStrategy(s))!;
    expect(r.bestId).toBe('check');
    for (const a of r.actions.filter((a) => a.id !== 'check')) {
      const e = explainPostflop(r, gradeAction(r, a.id, s.pot), s);
      const size = a.id === 'allin' ? 'all-in' : a.label.split(' ')[1];
      expect(e.short.join(' ').toLowerCase()).toContain(size);
      const equity = (r.facts.eqVsCont as Record<string, number>)[a.id];
      expect(e.detail.join(' ')).toContain(`${Math.round(equity * 100)}% equity`);
    }
  });

  it('distinguishes raw pot odds from the value of a call with betting left', async () => {
    const s = flopSpot('BTN', 'AsJh4d', '6h5h', ['bet:small', 'raise:3x']);
    const r = (await solverStrategy(s))!;
    const e = explainPostflop(r, gradeAction(r, 'call', s.pot), s);
    expect(e.detail.join(' ')).toContain('0.06bb');
    expect(e.rule).toMatch(/later|next street/i);
  });

  it('does not confuse a break-even call with equity barely covering the price', async () => {
    const s = flopSpot('BTN', 'AsJh4d', '6h5h', ['bet:small']);
    const r = (await solverStrategy(s))!;
    // Reproduce the rounded call EV and equity seen with QcJd on Ks7h3s.
    r.bestId = 'fold';
    r.facts.heroEquity = 0.342;
    r.actions.find((a) => a.id === 'call')!.ev = 0;
    const e = explainPostflop(r, gradeAction(r, 'fold', s.pot), s);
    expect(e.detail.join(' ')).toMatch(/34%.*20%.*0.00bb/);
    expect(e.short[0] + e.rule).not.toMatch(/close to|barely covers/i);
  });

  it('shows the extra risk and the break-even fold rates for a pure bluff', async () => {
    const s = flopSpot('BTN', 'AsJh4d', '6h5h');
    const r = (await solverStrategy(s))!;
    const e = explainPostflop(r, gradeAction(r, r.bestId, s.pot), s);
    expect(e.detail.join(' ')).toContain('2.48bb');
    expect(e.detail.join(' ')).toMatch(/pure bluff.*33%.*25%.*75%.*43%/i);
  });

  it('reads the betting line before explaining what can still be in the range', async () => {
    const text = async (s: Spot) => {
      const r = await strategyAny(s);
      return explainPostflop(r, gradeAction(r, r.bestId, s.pot), s).short.join(' ');
    };
    const paid = await text(turnSpot('BTN', 'AsJh4d', '7d', 'QcQd', 'bet:small', ['check']));
    const free = await text(turnSpot('BTN', 'AsJh4d', '7d', 'Tc9c', 'x', []));
    const raised = await text(flopSpot('BTN', 'AsJh4d', 'KdKh', ['bet:small', 'raise:3x']));
    expect(paid).toContain('BB called your 1.95bb flop bet');
    expect(paid).not.toContain('checked through');
    expect(free).toContain('flop checked through');
    expect(free).not.toContain('called your');
    expect(raised).toContain('BB check-raised');
    expect(raised).not.toContain('checked through');
    const jam = await text(flopSpot('BTN', 'AsJh4d', 'JcTc', ['bet:small', 'raise:3x', 'allin']));
    expect(jam).toContain('BTN shoved over your check-raise');
    expect(jam).not.toContain('BB check-raised your');
  });

  it('teaches protection and the stack left after a turn call', () => {
    const s = turnSpot('HJ', 'AhAc3h', 'Ks', 'As9h', 'bet:small', ['check', 'bet:large']);
    const r: StrategyResult = {
      node: s.node, spotId: s.id, bestId: 'call', source: 'solver', confidence: 'clear',
      contentVersion: 'test', reasons: [],
      actions: [
        { id: 'call', label: 'Call', action: { kind: 'call' }, ev: 14.02, freq: 1 },
        { id: 'allin', label: 'All-in', action: { kind: 'allin', to: 24.85 }, ev: 13.33, freq: 0 },
        { id: 'fold', label: 'Fold', action: { kind: 'fold' }, ev: 0, freq: 0 },
      ],
      facts: { heroEquity: 0.77, coach: {
        villainRange: [], beatNow: 0.817, actions: { allin: {
          fold: 0.54, eqFold: 0.963, eqCont: 0.547, conts: [],
          worseFold: parseCards('6h5h'), betterContinue: parseCards('AdQs'),
        } },
      } },
    };
    const text = explainPostflop(r, gradeAction(r, 'allin', s.pot), s).short.join(' ');
    expect(text).toMatch(/AK.*full house/);
    expect(text).toMatch(/96%.*protection/);
    expect(text).toMatch(/16\.52bb.*26\.46bb.*0\.62/);
  });

  it('distinguishes draw odds, showdown equity and the cost of shoving', () => {
    const s = flopSpot('BTN', 'Ks7h3s', 'Ts9s', ['bet:small']);
    const r: StrategyResult = {
      node: s.node, spotId: s.id, bestId: 'raise:3x', source: 'solver', confidence: 'standard',
      contentVersion: 'test', reasons: [],
      actions: [
        { id: 'raise:3x', label: 'Raise', action: { kind: 'raise', to: 5.85 }, ev: 4.02, freq: 0.851 },
        { id: 'call', label: 'Call', action: { kind: 'call' }, ev: 4.01, freq: 0.149 },
        { id: 'allin', label: 'All-in', action: { kind: 'allin', to: 26.8 }, ev: 3.27, freq: 0 },
        { id: 'fold', label: 'Fold', action: { kind: 'fold' }, ev: 0, freq: 0 },
      ],
      facts: { coach: {
        villainRange: [], beatNow: 0.076, actions: {
          'raise:3x': { fold: 0.365, eqCont: 0.44, conts: [], betterFold: parseCards('Qc2c') },
          allin: { fold: 0.614, eqCont: 0.383, conts: [] },
        },
      } },
    };
    const text = (id: string) => explainPostflop(r, gradeAction(r, id, s.pot), s).short.join(' ');
    expect(text('call')).toMatch(/47 unseen.*9.*flush.*19%.*35%.*both cards/);
    expect(text('fold')).toMatch(/Q♣2♣.*semi-bluff.*44% equity.*average share/);
    expect(text('allin')).toMatch(/5\.85bb.*26\.80bb.*25 extra folds.*38%/);
    expect(text('call')).not.toContain('26.80bb');
  });

  it('compares a pure bluff with two different risks in the actual pot', async () => {
    const s = flopSpot('BTN', 'AsJh4d', '6h5h');
    const r = (await solverStrategy(s))!;
    const text = explainPostflop(r, gradeAction(r, 'check', s.pot), s).short.join(' ');
    expect(text).toMatch(/1.95bb.*25%.*4.43bb.*43%/);
  });

  it('explains why folding out a four matters differently for value and for a bluff', async () => {
    for (const [hand, lesson] of [['AcKc', 'keep'], ['6h5h', 'better']]) {
      const s = flopSpot('BTN', 'AsJh4d', hand);
      const r = (await solverStrategy(s))!;
      const e = explainPostflop(r, gradeAction(r, r.bestId, s.pot), s);
      expect(e.short.join(' ')).toMatch(/four/i);
      expect(e.short.join(' ')).toContain(lesson);
    }
  });

  it('compares a real one-card change on the same line in the dealt suits', async () => {
    for (const s of [flopSpot('BTN', 'AhJs4c', '9c9d'), turnSpot('BTN', 'AsJh4d', '7d', 'QcQd', 'bet:small', ['check'])]) {
      const r = (await solverStrategy(s))!;
      const e = explainPostflop(r, gradeAction(r, r.bestId, s.pot), s);
      const alt = (r.facts.coach as CoachFacts).comparison!;
      expect(alt.cards.filter((c) => s.heroCards.includes(c))).toHaveLength(1);
      expect(alt.cards.some((c) => s.board.includes(c))).toBe(false);
      const other = (await solverStrategy({ ...s, heroCards: alt.cards }))!;
      expect(other.bestId).toBe(alt.action);
      expect(other.bestId).not.toBe(r.bestId);
      expect(alt.frequency).toBeCloseTo(other.actions[0].freq, 3);
      expect(e.comparison?.answer).toContain(alt.hand);
      expect(e.detail.join(' ')).toContain(Math.round(alt.frequency * 100) + '%');
      if (s.board.length === 4) expect(e.short[0]).toContain('7♦');
    }
  });

  it('explains an accepted alternative without making its frequency sound like a target', async () => {
    const s = flopSpot('BTN', 'AsJh4d', 'AcKc');
    const r = (await solverStrategy(s))!;
    const g = gradeAction(r, 'bet:small', s.pot);
    const e = explainPostflop(r, g, s);
    expect(e.short.join(' ')).not.toMatch(/in the mix|49%/);
    expect(e.detail.join(' ')).toMatch(/49%.*same situation/i);
  });

  it('compares the same opponent at a different size and uses real hands in the dealt suits', async () => {
    const spot = flopSpot('BTN', 'AhJs4c', '6s5s', ['bet:small']);
    const r = (await solverStrategy(spot))!;
    const other = (await solverStrategy(flopSpot('BTN', 'AhJs4c', '6s5s', ['bet:large'])))!;
    const c = r.facts.coach as CoachFacts;
    expect(c.otherBet?.potFraction).toBeCloseTo(0.75, 2);
    const shares = (facts: CoachFacts) => facts.villainRange.map(({ name, share }) => ({ name, share }));
    expect(c.otherBet?.range).toEqual(shares(other.facts.coach as CoachFacts));
    const target = c.actions['raise:3x'].betterFold!;
    const response = (await solverActions(flopSpot('BTN', 'AhJs4c', target, ['bet:small', 'raise:3x'])))!;
    expect(response.actions.find(a => a.id === 'fold')!.freq).toBeGreaterThan(0);
    const e = explainPostflop(r, gradeAction(r, 'call', spot.pot), spot);
    expect(e.short.join(' ')).toMatch(/beats you now.*fold to a raise/);
  });

  it('says why the solver still makes a rare play now and then', async () => {
    let seen = 0;
    const R = 'AKQJT98765432';
    const hands: string[] = [];
    for (let x = 0; x < 13; x++) for (let y = x; y < 13; y++) hands.push(`${R[x]}c${R[y]}d`, x === y ? `${R[x]}h${R[y]}s` : `${R[x]}c${R[y]}c`);
    const spots = hands.filter((h) => !/As|Jh|4d/.test(h)).flatMap((h) => [flopSpot('BTN', 'AsJh4d', h), flopSpot('BTN', 'AsJh4d', h, ['bet:small'])]);
    for (const s of spots) {
      const r = await solverStrategy(s);
      if (!r) continue;
      for (const a of r.actions) {
        const kf = kindFreq(r.actions, a.id);
        const rare = actionKind(a.id) !== actionKind(r.bestId) && kf >= 0.02 && kf < 0.25 && gradeAction(r, a.id, s.pot).grade !== 'best';
        const e = explainPostflop(r, gradeAction(r, a.id, s.pot), s);
        if (rare && a.freq < 0.25) {
          seen++;
          const note = e.detail.find((d) => /^The solver (still )?\w+s (it|this hand )?.*\d+% of the time/.test(d));
          expect(note).toBeTruthy();
          expect(note).not.toMatch(/\{\w+\}|NaN|undefined/);
        } else expect(e.detail.join(' ')).not.toMatch(/^The solver still/m);
      }
    }
    expect(seen).toBeGreaterThan(0);
  });

  it('grades a kind of play the solver almost never uses as a mistake, but not a size or a near tie', async () => {
    const acts = [
      { id: 'bet:large', label: 'Bet 75%', ev: 3.0, freq: 0.6 },
      { id: 'bet:small', label: 'Bet 33%', ev: 2.95, freq: 0.35 },
      { id: 'check', label: 'Check', ev: 2.9, freq: 0.05 },
    ];
    const r = { spotId: 'x', source: 'solver', actions: acts, bestId: 'bet:large', confidence: 'clear', facts: {} } as unknown as StrategyResult;
    expect(gradeAction(r, 'check', 5.9).grade).toBe('mistake'); // 0.1bb, but the solver checks 5%
    expect(gradeAction(r, 'bet:small', 5.9).grade).toBe('acceptable');
    const tie = { ...r, actions: [acts[0], acts[1], { ...acts[2], ev: 2.99 }] } as StrategyResult;
    expect(gradeAction(tie, 'check', 5.9).grade).toBe('acceptable'); // 0.01bb: solver noise
    const model = { ...r, source: 'model-v1' } as StrategyResult;
    expect(gradeAction(model, 'check', 5.9).grade).toBe('acceptable');
  });

  it('gives no answer for unsolved flops, other openers or hands outside the range', async () => {
    expect(await solverStrategy(flopSpot('BTN', 'KsQh4d', 'JcTc'))).toBeNull();
    expect(await solverStrategy(flopSpot('HJ', 'AsJh4d', 'JcTc'))).toBeNull();
    expect(await solverStrategy(flopSpot('BTN', 'AsJh4d', '7c2d'))).toBeNull(); // 72o: never opened
  });

  it('falls back to the model when there is no solver answer', async () => {
    const r = await strategyAny(flopSpot('BTN', 'KsQh4d', 'JcTc'));
    expect(r.source).toBe('model-v1');
  });

  it('agrees with solverActions', async () => {
    const s = flopSpot('BTN', 'AsJh4d', 'JcTc');
    const full = await solverStrategy(s);
    const quick = await solverActions(s);
    expect(quick?.actions).toEqual(full?.actions);
  });

  it('explains solver answers without the model caveats', async () => {
    const s = flopSpot('BTN', 'AsJh4d', 'JcTc');
    const r = (await solverStrategy(s))!;
    const worst = r.actions[r.actions.length - 1].id;
    const e = explainPostflop(r, gradeAction(r, worst, s.pot), s);
    const text = [e.headline, ...e.short, ...e.detail, e.yourChoice, ...e.caveats].join('\n');
    expect(text).not.toMatch(/\bmodel\b/i);
    expect(text).not.toMatch(/\{\w+\}/);
    expect(e.caveats[0]).toMatch(/^Solver output/);
  });

  it('builds node contexts from the solver ranges', async () => {
    const s = flopSpot('BTN', 'AsJh4d', 'KcJc', ['bet:small']);
    const ctx = (await solverNodeContext({ depth: 30, opener: 'BTN', board: s.board, node: s.node, postflopHistory: s.history.filter((h) => h.street !== 'preflop') }))!;
    expect(ctx.heroSeat).toBe('BB');
    const total = Object.values(ctx.heroActionFreqs).reduce((a, x) => a + x, 0);
    expect(total).toBeCloseTo(1, 2);
    let n = 0;
    for (let c = 0; c < 1326; c++) if (ctx.heroRange[c] > 0) {
      n++;
      expect(ctx.heroGroups[c]).not.toBe('');
    }
    expect(n).toBeGreaterThan(100);
  });

  it('locates the node line in solver tokens', async () => {
    const s = flopSpot('BTN', 'AsJh4d', 'KdKh', ['bet:small', 'raise:3x']);
    const L = await locate(30, 'BTN', s.board, s.history.filter((h) => h.street !== 'preflop'));
    expect(L?.line).toEqual(['X', 'B195', 'R585']);
  });
});

describe('solved deck', () => {
  const deck = makeDeck({ AsJh4d: ['7d', 'Qh'], Ks9h6d: ['2c'] });

  it('deals only solved flops, in random suits', () => {
    const rng = rngFromString('deck');
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const f = deck.randomFlop(rng)!;
      seen.add(canonicalFlop(f).map(cardToString).join(''));
    }
    expect([...seen].sort()).toEqual(['AsJh4d', 'Ks9h6d']);
    expect(deck.randomFlop(rng, 'monotone_low')).toBeNull();
  });

  it('maps stored turn cards to the dealt suits', () => {
    expect(deck.turnOptions(parseCards('AsJh4d')).map(cardToString).sort()).toEqual(['7d', 'Qh']);
    // The same flop dealt as AhJs4c: suits s->h, h->s, d->c.
    expect(deck.turnOptions(parseCards('AhJs4c')).map(cardToString).sort()).toEqual(['7c', 'Qs']);
    expect(deck.turnOptions(parseCards('AsJh4d'), parseCards('7d'))).toEqual([parseCards('Qh')[0]]);
    expect(deck.randomTurn(parseCards('Ks9h6d'), rngFromString('t'))).toBe(parseCards('2c')[0]);
  });
});

describe('without solver data', () => {
  it('treats an HTML page in place of the index (a development server) as no data', async () => {
    const html = new TextEncoder().encode('<!doctype html><html></html>').buffer;
    setSolverLoader(async () => html);
    clearSolvedDecks();
    expect(await solverIndex()).toBeNull();
    expect(await solvedDeck(30, 'BTN')).toBeNull();
    setSolverLoader(fixtureLoader);
    clearSolvedDecks();
  });
});
