import { beforeAll, describe, expect, it } from 'vitest';
import { canonicalFlop } from '../src/core/board';
import { cardToString, parseCards } from '../src/core/cards';
import { rngFromString } from '../src/core/rng';
import { makeDeck, solvedDeck } from '../src/spots/solved';
import { SolverUnavailableError, UnsolvedSpotError } from '../src/strategy/errors';
import { gradeAction } from '../src/strategy/grade';
import { locate, solverActions, solverNodeContext, solverStrategy } from '../src/strategy/solver/answer';
import { canonicalPerms, inversePerm, permCard } from '../src/strategy/solver/suits';
import { setSolverLoader, solverIndex } from '../src/strategy/solver/store';
import type { StrategyResult } from '../src/strategy/types';
import { useFixture } from './helpers/solver-data';
import { flopSpot, turnSpot } from './helpers/spots';

beforeAll(useFixture);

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
    expect(a.source).toBe('solver');
    expect(b.actions).toEqual(a.actions);
    expect(b.display).toEqual(a.display);
    const ids = a.actions.map((x) => x.id).sort();
    expect(ids).toEqual(['bet:large', 'bet:small', 'check']);
    // Best: among the options within 0.02bb of the top EV, the one the solver plays most.
    expect(a.bestId).toBe(a.actions[0].id);
    const top = Math.max(...a.actions.map((x) => x.ev));
    const near = a.actions.filter((x) => x.ev >= top - 0.02);
    expect(near).toContain(a.actions[0]);
    expect(a.actions[0].freq).toBe(Math.max(...near.map((x) => x.freq)));
    expect(a.actions.reduce((s, x) => s + x.freq, 0)).toBeCloseTo(1, 1);
    // Range-level facts: the raiser's range has the edge on an ace-high board.
    const re = a.facts.rangeEquity as { hero: number; villain: number };
    expect(re.hero).toBeGreaterThan(0.55);
  });

  it('answers the BB facing a c-bet and the raiser facing a check-raise', async () => {
    const bb = await solverStrategy(flopSpot('BTN', 'AsJh4d', 'KcJc', ['bet:small']));
    expect(bb.source).toBe('solver');
    expect(bb.actions.map((x) => x.id)).toContain('raise:3x');
    const xr = await solverStrategy(flopSpot('BTN', 'AsJh4d', 'KdKh', ['bet:small', 'raise:3x']));
    expect(xr.source).toBe('solver');
    expect(xr.actions.map((x) => x.id).sort()).toEqual(['allin', 'call', 'fold']);
    expect(xr.actions.find((x) => x.id === 'fold')!.ev).toBe(0);
  });

  it('answers turn spots on a stored turn card and not on others', async () => {
    const barrel = await solverStrategy(turnSpot('BTN', 'AsJh4d', '7d', 'QcQd', 'bet:small', ['check']));
    expect(barrel.source).toBe('solver');
    const probe = await solverStrategy(turnSpot('BTN', 'AsJh4d', '7d', 'Tc9c', 'x', []));
    expect(probe.node).toBe('turn_bb_probe');
    await expect(solverStrategy(turnSpot('BTN', 'AsJh4d', '2c', 'QcQd', 'bet:small', ['check']))).rejects.toThrow(UnsolvedSpotError);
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
  });

  it('gives no answer for unsolved flops, other openers or hands outside the range', async () => {
    for (const spot of [flopSpot('BTN', 'KsQh4d', 'JcTc'), flopSpot('HJ', 'AsJh4d', 'JcTc'), flopSpot('BTN', 'AsJh4d', '7c2d')])
      await expect(solverStrategy(spot)).rejects.toThrow(UnsolvedSpotError);
  });

  it('agrees with solverActions', async () => {
    const s = flopSpot('BTN', 'AsJh4d', 'JcTc');
    const full = await solverStrategy(s);
    const quick = await solverActions(s);
    expect(quick.actions).toEqual(full.actions);
  });

  it('builds node contexts from the solver ranges', async () => {
    const s = flopSpot('BTN', 'AsJh4d', 'KcJc', ['bet:small']);
    const ctx = await solverNodeContext({ depth: 30, opener: 'BTN', board: s.board, node: s.node, postflopHistory: s.history.filter((h) => h.street !== 'preflop') });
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
    expect(L.line).toEqual(['X', 'B195', 'R585']);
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
    expect(deck.randomFlop(rng, { types: ['monotone_low'] })).toBeNull();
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
  it('treats an HTML page in place of the index (a development server) as missing data', async () => {
    setSolverLoader(async () => new TextEncoder().encode('<!doctype html><html></html>').buffer as ArrayBuffer);
    await expect(solverIndex()).rejects.toThrow(SolverUnavailableError);
    await expect(solvedDeck(30, 'BTN')).rejects.toThrow(/missing on this server/);
    useFixture();
    expect(await solvedDeck(30, 'BTN')).toBeTruthy();
  });
});
