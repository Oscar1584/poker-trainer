import { describe, expect, it, vi } from 'vitest';

// Full hands and the Turn module need the model to answer the turn. The stand-in model answers it,
// so these tests switch the capability on (the app reads src/strategy/capabilities.ts).
vi.mock('../src/strategy/capabilities', () => {
  const MODEL_STREETS = ['preflop', 'flop', 'turn'];
  return { MODEL_STREETS, modelSupports: (s: string) => MODEL_STREETS.includes(s) };
});

import { classifyFlop } from '../src/core/board';
import { parseCards } from '../src/core/cards';
import { COMBO_CARDS, comboIndex, handClassOf } from '../src/core/hands';
import { bbDefendRange, openingRange, type RfiSeat } from '../src/core/rangedata';
import type { DecisionEvent, PokerEvent, SessionStartEvent } from '../src/data/events';
import { createSession, type SessionDeps, type TrainerSession } from '../src/session/controller';
import { CLEAR_FOLD_WEIGHT, dealHand, FullHand, type HandSetup, heroHandWeights, openerContinues, ruleOfThumb, situation, spotFor } from '../src/session/fullHand';
import type { Feedback, PresentedSpot, SessionOptions } from '../src/session/types';
import { parseConceptKey, turnConceptTag } from '../src/spots/concepts';
import { availableModules, curriculum, curriculumIndex, fullCurriculum, getModule } from '../src/spots/curriculum';
import { createFakePostflopModel, fakeStrategyFor } from '../src/spots/fakeModel';
import { legalActions } from '../src/strategy/actions';
import { configFor, replay, srpPreflopHistory } from '../src/strategy/game';
import { gradeAction } from '../src/strategy/grade';
import { evaluatePreflop } from '../src/strategy/preflop';
import { preflopStrategy } from '../src/strategy/preflop';
import type { ActionId, HistoryItem, NodeId, Seat, Spot, StrategyResult } from '../src/strategy/types';

const T0 = Date.UTC(2026, 11, 16, 9, 0, 0);
const isPreflop = (s: Spot) => s.node === 'pf_rfi' || s.node === 'pf_bb_vs_open';

/** Preflop from the charts, everything else from the stand-in. */
const standIn = async (spot: Spot): Promise<StrategyResult> => (isPreflop(spot) ? preflopStrategy(spot) : fakeStrategyFor(spot));

interface Harness {
  deps: SessionDeps;
  events: PokerEvent[];
  clock: { t: number };
}
function harness(o: { seed?: number; events?: PokerEvent[]; getStrategy?: SessionDeps['getStrategy']; untrained?: SessionDeps['untrainedStrategy'] } = {}): Harness {
  const events = o.events ?? [];
  const clock = { t: T0 };
  return {
    events,
    clock,
    deps: {
      getStrategy: o.getStrategy ?? standIn,
      model: createFakePostflopModel(),
      db: { append: async (e) => void events.push(e), all: async () => [...events] },
      now: () => clock.t,
      seed: o.seed ?? 11,
      device: 'test',
      untrainedStrategy: o.untrained,
    },
  };
}
const handOptions = (o: Partial<SessionOptions> = {}): SessionOptions => ({ mode: 'practice', style: 'quick', modules: ['hand'], newPerDay: 10, ...o });

/** Answers: the best action, or a mistake when `mistake` is true and one exists. */
async function answer(s: TrainerSession, p: PresentedSpot, mistake: boolean): Promise<Feedback> {
  const r = await s.strategy();
  let id = r.bestId;
  if (mistake) id = r.actions.find((a) => gradeAction(r, a.id, p.spot.pot).grade === 'mistake')?.id ?? id;
  return s.answer(id, 1000);
}

function cardsOf(setup: HandSetup): number[] {
  return [...setup.heroCards, ...setup.villainCards, ...setup.flop, setup.turn];
}

describe('dealing a hand', () => {
  it('deals legal, distinct cards with the villain from its range, and the same hand for the same seed', () => {
    const seen = new Set<string>();
    for (let n = 1; n <= 300; n++) {
      const h = dealHand({ seed: 5, number: n });
      const cards = cardsOf(h);
      expect(new Set(cards).size).toBe(8);
      for (const c of cards) expect(c >= 0 && c < 52).toBe(true);
      expect(['UTG', 'HJ', 'BTN']).toContain(h.opener);
      expect(h.hero === h.opener || h.hero === 'BB').toBe(true);
      expect(h.villain).toBe(h.hero === 'BB' ? h.opener : 'BB');
      const vr = h.villain === 'BB' ? bbDefendRange(h.opener as RfiSeat) : openingRange(h.opener as RfiSeat);
      expect(vr[comboIndex(h.villainCards[0], h.villainCards[1])]).toBeGreaterThan(0);
      expect(dealHand({ seed: 5, number: n })).toEqual(h);
      seen.add(`${h.hero}|${h.opener}`);
    }
    expect(seen.size).toBe(6); // 3 openers as hero + the BB vs each
    expect(dealHand({ seed: 6, number: 1 })).not.toEqual(dealHand({ seed: 5, number: 1 }));
  });

  it('follows the position and board-type filters', () => {
    for (let n = 1; n <= 60; n++) {
      const h = dealHand({ seed: 9, number: n, positions: ['BB'], boardTypes: ['ace_high_rainbow', 'paired'] });
      expect(h.hero).toBe('BB');
      expect(['ace_high_rainbow', 'paired']).toContain(classifyFlop(h.flop));
      expect(dealHand({ seed: 9, number: n, positions: ['HJ'] })).toMatchObject({ hero: 'HJ', opener: 'HJ' });
    }
    expect(() => dealHand({ seed: 1, number: 1, positions: ['CO'] })).toThrow();
  });

  it('weights the hero hand towards instructive, mostly playable hands', () => {
    for (const [hero, opener] of [['BTN', 'BTN'], ['UTG', 'UTG'], ['BB', 'BTN'], ['BB', 'UTG']] as [Seat, Seat][]) {
      const { hands, weights } = heroHandWeights(hero, opener);
      const node = hero === 'BB' ? 'pf_bb_vs_open' : 'pf_rfi';
      let tot = 0;
      let folds = 0;
      for (let i = 0; i < hands.length; i++) {
        tot += weights[i];
        const ev = evaluatePreflop(node, opener as RfiSeat, hands[i]);
        if (ev.bestId === 'fold' && ev.accepted.length === 1) folds += weights[i];
      }
      const share = folds / tot;
      console.log(`${hero} vs ${opener}: clear folds ${(share * 100).toFixed(0)}% of dealt hands`);
      expect(share).toBeLessThan(0.45);
      expect(CLEAR_FOLD_WEIGHT).toBeLessThan(1);
    }
  });
});

describe('opener answers to a BB 3-bet or jam', () => {
  it('continues with the strongest part of the range, as often as the equity table says', () => {
    // AA always continues, a weak open folds to a jam from a strong BB hand.
    for (const o of ['UTG', 'HJ', 'BTN'] as RfiSeat[]) {
      expect(openerContinues(o, 'AKs', 'AA', 'jam')).toBe(true);
      expect(openerContinues(o, 'AKs', 'AA', '3bet')).toBe(true);
    }
    expect(openerContinues('BTN', 'AA', 'K4o', 'jam')).toBe(false);
    // The calling share against a jam: weighted share of opening combos that continue is close to 1 - jamFold.
    const range = openingRange('BTN');
    let tot = 0;
    let cont = 0;
    for (let ci = 0; ci < 1326; ci++) {
      if (!(range[ci] > 0)) continue;
      const cls = handClassOf(...COMBO_CARDS[ci]);
      tot += range[ci];
      if (openerContinues('BTN', '55', cls, 'jam')) cont += range[ci];
    }
    const share = cont / tot;
    expect(share).toBeGreaterThan(0.05);
    expect(share).toBeLessThan(0.6);
  });

  it('a hero jam or 3-bet from the BB gets an answer from the opener, then the hand ends', async () => {
    const ends = new Map<string, number>();
    for (let n = 1; n <= 400; n++) {
      const setup = dealHand({ seed: 31, number: n, positions: ['BB'] });
      const h = new FullHand(setup, { getStrategy: standIn }, 31);
      await h.start();
      const legal = legalActions(h.pending!.spot).map((l) => l.id);
      const id = n % 2 ? 'allin' : 'raise:3bet';
      if (!legal.includes(id)) continue;
      await h.apply(id, id, 'yours');
      expect(h.board.length).toBe(0);
      const last = h.history[h.history.length - 1];
      expect(last.seat).toBe(setup.opener);
      expect(['call', 'fold']).toContain(last.action.kind);
      ends.set(`${id} ${h.end}`, (ends.get(`${id} ${h.end}`) ?? 0) + 1);
      if (last.action.kind === 'fold') expect(h.end).toBe('villain_fold');
      else expect(h.end).toBe(id === 'allin' ? 'preflop_allin' : 'threebet');
    }
    for (const k of ['allin villain_fold', 'allin preflop_allin', 'raise:3bet villain_fold', 'raise:3bet threebet']) expect(ends.get(k) ?? 0, k).toBeGreaterThan(0);
  });
});

describe('who acts next', () => {
  const cfg = configFor(30);
  const pre = srpPreflopHistory(cfg, 'BTN');
  const flop = parseCards('Kh7c2d');
  const board4 = [...flop, parseCards('5s')[0]];
  const it_ = (street: 'flop' | 'turn', seat: Seat, a: HistoryItem['action']): HistoryItem => ({ street, seat, action: a });
  const chk = (st: 'flop' | 'turn', s: Seat) => it_(st, s, { kind: 'check' });
  const call = (st: 'flop' | 'turn', s: Seat) => it_(st, s, { kind: 'call' });
  const bet = (st: 'flop' | 'turn', s: Seat, to: number, size = 'small') => it_(st, s, { kind: 'bet', size, to });
  const raise = (st: 'flop' | 'turn', s: Seat, to: number) => it_(st, s, { kind: 'raise', size: '3x', to });
  const jam = (st: 'flop' | 'turn', s: Seat) => it_(st, s, { kind: 'allin', to: 26.8 });
  const sit = (board: number[], h: HistoryItem[]) => situation('BTN', 'BTN', board, h);

  it('maps every point of the hand to its node, an automatic check, a deal or the end', () => {
    expect(situation('BTN', 'BTN', [], srpPreflopHistory(cfg, 'BTN', 'none').slice(0, 5))).toMatchObject({ kind: 'act', seat: 'BTN', node: 'pf_rfi' });
    expect(situation('BTN', 'BB', [], srpPreflopHistory(cfg, 'BTN', 'none'))).toMatchObject({ kind: 'act', seat: 'BB', node: 'pf_bb_vs_open' });
    const threeBet = [...srpPreflopHistory(cfg, 'BTN', 'none'), { street: 'preflop' as const, seat: 'BB' as Seat, action: { kind: 'raise' as const, size: '3bet', to: 8 } }];
    expect(situation('BTN', 'BTN', [], threeBet)).toEqual({ kind: 'openerResponse', vs: '3bet' });
    expect(situation('BTN', 'BTN', [], [...threeBet, { street: 'preflop', seat: 'BTN', action: { kind: 'call' } }])).toEqual({ kind: 'end', reason: 'threebet' });
    expect(situation('BTN', 'BB', [], [...threeBet, { street: 'preflop', seat: 'BTN', action: { kind: 'fold' } }])).toEqual({ kind: 'end', reason: 'villain_fold' });
    const jamPre = [...srpPreflopHistory(cfg, 'BTN', 'none'), { street: 'preflop' as const, seat: 'BB' as Seat, action: { kind: 'allin' as const, to: 29 } }];
    expect(situation('BTN', 'BB', [], jamPre)).toEqual({ kind: 'openerResponse', vs: 'jam' });
    expect(situation('BTN', 'BB', [], [...jamPre, { street: 'preflop', seat: 'BTN', action: { kind: 'call' } }])).toEqual({ kind: 'end', reason: 'preflop_allin' });
    expect(sit([], pre)).toEqual({ kind: 'deal', street: 'flop' });
    expect(sit(flop, pre)).toEqual({ kind: 'autoCheck', seat: 'BB' });
    expect(sit(flop, [...pre, chk('flop', 'BB')])).toMatchObject({ seat: 'BTN', node: 'flop_cbet', trained: true });
    expect(sit(flop, [...pre, chk('flop', 'BB'), bet('flop', 'BTN', 1.95)])).toMatchObject({ seat: 'BB', node: 'flop_bb_vs_cbet', trained: true });
    expect(sit(flop, [...pre, chk('flop', 'BB'), bet('flop', 'BTN', 1.95), raise('flop', 'BB', 5.85)])).toMatchObject({ seat: 'BTN', node: 'flop_ip_vs_xr', trained: true });
    expect(sit(flop, [...pre, chk('flop', 'BB'), bet('flop', 'BTN', 1.95), raise('flop', 'BB', 5.85), jam('flop', 'BTN')])).toMatchObject({ seat: 'BB', trained: false });
    expect(sit(flop, [...pre, chk('flop', 'BB'), bet('flop', 'BTN', 1.95), raise('flop', 'BB', 5.85), call('flop', 'BTN')])).toEqual({ kind: 'end', reason: 'xr_called' });
    expect(sit(flop, [...pre, chk('flop', 'BB'), bet('flop', 'BTN', 1.95), it_('flop', 'BB', { kind: 'fold' })])).toEqual({ kind: 'end', reason: 'villain_fold' });
    expect(sit(flop, [...pre, chk('flop', 'BB'), chk('flop', 'BTN')])).toEqual({ kind: 'deal', street: 'turn' });
    // Turn after a flop bet-call: the BB checks to the raiser.
    const bc = [...pre, chk('flop', 'BB'), bet('flop', 'BTN', 1.95), call('flop', 'BB')];
    expect(sit(flop, bc)).toEqual({ kind: 'deal', street: 'turn' });
    expect(sit(board4, bc)).toEqual({ kind: 'autoCheck', seat: 'BB' });
    expect(sit(board4, [...bc, chk('turn', 'BB')])).toMatchObject({ node: 'turn_barrel', seat: 'BTN' });
    expect(sit(board4, [...bc, chk('turn', 'BB'), bet('turn', 'BTN', 5.9, 'medium')])).toMatchObject({ node: 'turn_bb_vs_barrel', seat: 'BB', trained: true });
    expect(sit(board4, [...bc, chk('turn', 'BB'), bet('turn', 'BTN', 5.9, 'medium'), jam('turn', 'BB')])).toMatchObject({ node: 'turn_ip_vs_xr', seat: 'BTN', trained: true });
    expect(sit(board4, [...bc, chk('turn', 'BB'), bet('turn', 'BTN', 5.9, 'medium'), call('turn', 'BB')])).toEqual({ kind: 'end', reason: 'turn_closed' });
    expect(sit(board4, [...bc, chk('turn', 'BB'), chk('turn', 'BTN')])).toEqual({ kind: 'end', reason: 'turn_closed' });
    // Turn after a flop check-check: probe or delayed c-bet.
    const xx = [...pre, chk('flop', 'BB'), chk('flop', 'BTN')];
    expect(sit(board4, xx)).toMatchObject({ node: 'turn_bb_probe', seat: 'BB', trained: true });
    expect(sit(board4, [...xx, chk('turn', 'BB')])).toMatchObject({ node: 'turn_delay', seat: 'BTN' });
    expect(sit(board4, [...xx, chk('turn', 'BB'), bet('turn', 'BTN', 3.5, 'medium')])).toMatchObject({ node: 'turn_bb_vs_barrel', trained: true });
    expect(sit(board4, [...xx, bet('turn', 'BB', 3.5, 'medium')])).toMatchObject({ node: 'turn_ip_vs_probe', seat: 'BTN', trained: true });
    expect(sit(board4, [...xx, bet('turn', 'BB', 3.5, 'medium'), raise('turn', 'BTN', 10.6)])).toMatchObject({ seat: 'BB', trained: false });
    // A called all-in ends the hand.
    expect(sit(flop, [...pre, chk('flop', 'BB'), jam('flop', 'BTN'), call('flop', 'BB')])).toEqual({ kind: 'end', reason: 'allin' });
  });
});

/** A villain/auto strategy that plays fixed actions per node (freq 1), for scripted lines. */
function scripted(plan: Partial<Record<NodeId, ActionId>>, fallback = standIn) {
  return async (spot: Spot): Promise<StrategyResult> => {
    const want = plan[spot.node];
    const r = await fallback(spot);
    if (!want || !r.actions.some((a) => a.id === want)) return r;
    const actions = r.actions.map((a) => ({ ...a, ev: a.id === want ? 5 : a.ev - 5, freq: a.id === want ? 1 : 0 })).sort((a, b) => b.ev - a.ev);
    return { ...r, actions, bestId: want };
  };
}

function findSetup(pred: (h: HandSetup) => boolean): HandSetup {
  for (let n = 1; n < 2000; n++) {
    const h = dealHand({ seed: 77, number: n });
    if (pred(h)) return h;
  }
  throw new Error('no such hand');
}

describe('playing a hand (stand-in model)', () => {
  it('auto-plays untrained hero decisions with the model answer, without grading them', async () => {
    // Hero BB calls, check-raises the c-bet, the raiser jams: the BB's answer is not a trained node.
    const setup = findSetup((h) => h.hero === 'BB' && h.opener === 'BTN');
    let untrainedCalls = 0;
    const deps = {
      getStrategy: scripted({ flop_cbet: 'bet:small', flop_ip_vs_xr: 'allin' }),
      untrainedStrategy: async (spot: Spot) => {
        untrainedCalls++;
        expect(spot.hero).toBe('BB');
        return scripted({ flop_bb_vs_cbet: 'call' })(spot);
      },
    };
    const h = new FullHand(setup, deps, 77);
    await h.start();
    expect(h.pending?.spot.node).toBe('pf_bb_vs_open');
    await h.apply('call', 'call', 'yours');
    expect(h.board.length).toBe(3);
    expect(h.pending?.spot.node).toBe('flop_bb_vs_cbet');
    await h.apply('raise:3x', 'raise:3x', 'yours');
    expect(untrainedCalls).toBe(1);
    expect(h.notes).toEqual([expect.stringMatching(/^Trainer plays for you: call/)]);
    expect(h.end).toBe('allin');
    expect(h.steps.map((s) => s.spot.node)).toEqual(['pf_bb_vs_open', 'flop_bb_vs_cbet']);
    const last = h.history[h.history.length - 1];
    expect(last).toMatchObject({ seat: 'BB', action: { kind: 'call' } });
  });

  it('falls back to the pot-odds rule when no answer is available for an untrained spot', async () => {
    const setup = findSetup((h) => h.hero === 'BB' && h.opener === 'UTG');
    const h = new FullHand(setup, { getStrategy: scripted({ flop_cbet: 'bet:small', flop_ip_vs_xr: 'allin' }) }, 3);
    await h.start();
    await h.apply('call', 'call', 'yours');
    await h.apply('raise:3x', 'raise:3x', 'yours');
    expect(h.notes.length).toBe(1);
    expect(['allin', 'hero_fold']).toContain(h.end);
    const spot = spotFor(setup, 'BB', 'flop_bb_vs_cbet', setup.flop, h.history.slice(0, -1));
    expect(['call', 'fold']).toContain(ruleOfThumb(spot));
  });

  it('ends the hand gracefully when a villain answer cannot be computed', async () => {
    const setup = findSetup((h) => h.hero === 'BTN');
    const h = new FullHand(setup, { getStrategy: async (s) => (isPreflop(s) ? preflopStrategy(s) : Promise.reject(new Error('no model'))) }, 1);
    await h.start();
    await h.apply('raise:open', 'raise:open', 'yours');
    if (h.end === null) {
      // BB called: the flop c-bet is the hero's; betting asks the villain, which fails.
      expect(h.pending?.spot.node).toBe('flop_cbet');
      await h.apply('bet:small', 'bet:small', 'yours');
      expect(h.end).toBe('unsupported');
    } else expect(['threebet', 'preflop_allin', 'hero_fold', 'villain_fold']).toContain(h.end);
  });

  it('plays hundreds of hands with legal actions, consistent chips and card removal everywhere', async () => {
    const ends = new Map<string, number>();
    const nodes = new Map<string, number>();
    let decisions = 0;
    for (let n = 1; n <= 250; n++) {
      const setup = dealHand({ seed: 21, number: n });
      const h = new FullHand(setup, { getStrategy: standIn, untrainedStrategy: async (s) => fakeStrategyFor(s, 'u') }, 21);
      await h.start();
      let guard = 0;
      while (h.pending && guard++ < 10) {
        const p = h.pending;
        expect(p.spot.hero).toBe(setup.hero);
        expect(p.spot.heroCards).toEqual(setup.heroCards);
        const legal = legalActions(p.spot);
        const r = await standIn(p.spot);
        nodes.set(p.spot.node, (nodes.get(p.spot.node) ?? 0) + 1);
        decisions++;
        // Alternate: the hero's best, or a random legal action applied as is.
        const id = n % 3 === 0 ? legal[(n + guard) % legal.length].id : r.bestId;
        await h.apply(id, id, 'yours');
      }
      expect(h.ended).toBe(true);
      ends.set(h.end!, (ends.get(h.end!) ?? 0) + 1);
      // Every action in the history was legal at its point, chips never go negative.
      const cfg = configFor(30);
      const st = replay(cfg, h.history);
      for (const s of [setup.opener, 'BB'] as Seat[]) expect(st.stacks[s]).toBeGreaterThanOrEqual(0);
      expect(st.pot).toBeGreaterThan(0);
      const live = new Set([...setup.heroCards, ...setup.villainCards, ...h.board]);
      expect(live.size).toBe(4 + h.board.length);
      for (const step of h.steps) expect(legalActions(step.spot).some((l) => l.id === step.applied)).toBe(true);
      if (h.end === 'turn_closed') expect(h.board.length).toBe(4);
      if (h.end === 'xr_called') expect(h.board.length).toBe(3);
      if (h.end === 'threebet' || h.end === 'preflop_allin') expect(h.board.length).toBe(0);
    }
    console.log('hand endings', Object.fromEntries(ends), 'hero nodes', Object.fromEntries(nodes), 'decisions', decisions);
    for (const r of ['hero_fold', 'villain_fold', 'turn_closed']) expect(ends.get(r) ?? 0).toBeGreaterThan(0);
    for (const n of ['pf_rfi', 'pf_bb_vs_open', 'flop_cbet', 'flop_bb_vs_cbet', 'turn_barrel', 'turn_bb_vs_barrel']) expect(nodes.get(n) ?? 0).toBeGreaterThan(0);
    expect(ends.get('unsupported') ?? 0).toBe(0);
  });
});

describe('full-hand session', () => {
  it('is available exactly when the model answers the turn', () => {
    expect(availableModules()).toEqual(expect.arrayContaining(['turn', 'hand']));
  });

  it('presents each hero decision as a normal spot, logs it with its concept key and the hand id, and follows the continuation rule', async () => {
    const h = harness();
    const s = createSession(handOptions(), h.deps);
    await s.ready();
    let p = await s.next();
    let lastHand = 0;
    let lastStep = 0;
    let mistakes = 0;
    let bestLines = 0;
    const handsSeen = new Set<string>();
    for (let i = 0; i < 80 && p; i++) {
      h.clock.t += 5000;
      expect(p.fullHand).toBeDefined();
      const fh = p.fullHand!;
      handsSeen.add(fh.id);
      if (fh.number === lastHand) expect(fh.step).toBe(lastStep + 1);
      else expect(fh.step).toBe(1);
      lastHand = fh.number!;
      lastStep = fh.step;
      expect(p.historyText.length).toBeGreaterThan(0);
      expect(p.legal.map((l) => l.id).sort()).toEqual((await s.strategy()).actions.map((a) => a.id).sort());
      // Villain cards stay hidden until the end.
      const villain: Seat = p.spot.hero === 'BB' ? p.spot.opener : 'BB';
      expect(p.table.seats.find((x) => x.seat === villain)!.cards).toBe('back');
      const fb = await answer(s, p, i % 2 === 0);
      expect(fb.hand).toBeDefined();
      if (fb.grade.grade === 'mistake') {
        mistakes++;
        expect(fb.hand!.applied).toMatchObject({ id: fb.grade.bestId, by: 'best' });
        if (fb.continuation !== 'ended') {
          expect(fb.continuation).toBe('best');
          bestLines++;
        }
      } else {
        expect(fb.hand!.applied).toMatchObject({ id: fb.grade.chosen, by: 'yours' });
        expect(['yours', 'ended']).toContain(fb.continuation);
      }
      const next = await s.next();
      if (fb.continuation === 'ended') {
        const end = fb.hand!.end!;
        expect(end.villainCards.length).toBe(2);
        expect(end.table.seats.find((x) => x.seat === end.villain)!.cards).toEqual(end.villainCards);
        expect(end.decisions.length).toBe(fh.step);
        expect(end.message.length).toBeGreaterThan(10);
        expect(end.lines.length).toBeGreaterThan(0);
        if (next) expect(next.fullHand!.number).toBe(fh.number! + 1);
      } else {
        // Same hand, next decision; the line went on with the applied action.
        expect(next!.fullHand!.id).toBe(fh.id);
        const applied = fb.hand!.applied.id;
        const prefix = next!.spot.history.slice(0, p.spot.history.length + 1);
        const item = prefix[p.spot.history.length];
        expect(item.seat).toBe(p.spot.hero);
        expect(legalActions(p.spot).find((l) => l.id === applied)!.action).toEqual(item.action);
        expect(next!.spot.heroCards).toEqual(p.spot.heroCards);
      }
      p = next;
    }
    expect(mistakes).toBeGreaterThan(5);
    expect(bestLines).toBeGreaterThan(0);
    expect(handsSeen.size).toBeGreaterThan(5);

    const decisions = h.events.filter((e): e is DecisionEvent => e.kind === 'decision');
    expect(decisions.length).toBe(80);
    for (const d of decisions) {
      expect(d.fullHandId).toMatch(/-h\d+$/);
      expect(d.weight).toBe(0.5);
      expect(['new', 'review']).toContain(d.variant);
      const c = parseConceptKey(d.conceptKey);
      expect(c.node).toBe(d.spot.node);
      expect(c.hero).toBe(d.spot.hero);
      expect(d.dims.module).toBe(c.module);
      expect(d.street).toBe(d.spot.board.length === 0 ? 'preflop' : d.spot.board.length === 3 ? 'flop' : 'turn');
      if (c.module === 'flop') expect(c.boardType).toBe(classifyFlop(d.spot.board));
      if (c.module === 'turn') expect(c.turnTag).toBe(turnConceptTag(d.spot.board.slice(0, 3), d.spot.board[3]));
      if (c.module === 'preflop') expect(handClassOf(d.spot.heroCards[0], d.spot.heroCards[1]).length).toBeGreaterThan(1);
    }
    // A concept met earlier in the session comes back as a review.
    const first = new Map<string, string>();
    for (const d of decisions) if (!first.has(d.conceptKey)) first.set(d.conceptKey, d.variant);
    for (const v of first.values()) expect(v).toBe('new');
    expect(decisions.some((d) => d.variant === 'review')).toBe(true);
    const start = h.events.find((e) => e.kind === 'session_start') as SessionStartEvent;
    expect(start.settings).toMatchObject({ modules: ['hand'] });
  });

  it('rated hands count at full weight', async () => {
    const h = harness({ seed: 3 });
    const s = createSession(handOptions({ mode: 'rated', maxSpots: 6 }), h.deps);
    let p = await s.next();
    while (p) {
      await answer(s, p, false);
      p = await s.next();
    }
    const d = h.events.filter((e): e is DecisionEvent => e.kind === 'decision');
    expect(d.length).toBeGreaterThanOrEqual(6);
    for (const e of d) expect(e).toMatchObject({ mode: 'rated', variant: 'rated', weight: 1 });
    expect(s.status()).toMatchObject({ ended: true, endReason: 'spots' });
  });

  it('deals the same hands, villain cards and villain actions for the same seed', async () => {
    const run = async () => {
      const h = harness({ seed: 99 });
      const s = createSession(handOptions({ maxSpots: 25 }), h.deps);
      const out: string[] = [];
      let p = await s.next();
      let i = 0;
      while (p) {
        const fb = await answer(s, p, i++ % 3 === 0);
        out.push(`${p.fullHand!.number}.${p.fullHand!.step} ${p.spot.id} ${fb.grade.chosen} ${fb.continuation}`);
        if (fb.hand?.end) out.push(`end ${fb.hand.end.reason} ${fb.hand.end.villainCards.join(',')} ${fb.hand.end.lines.join(' / ')}`);
        p = await s.next();
      }
      return out;
    };
    const a = await run();
    expect(a.length).toBeGreaterThan(25);
    expect(await run()).toEqual(a);
  });

  it('completes a 30-hand session; a hand in progress finishes before the time limit ends it', async () => {
    const h = harness({ seed: 4 });
    const limit = T0 + 30 * 60_000;
    const s = createSession(handOptions({ lengthMinutes: 30 }), h.deps);
    let p = await s.next();
    let hands = 0;
    let i = 0;
    let checkedMidHand = false;
    while (p) {
      i++;
      const fb = await answer(s, p, i % 4 === 0);
      if (fb.continuation === 'ended') hands++;
      if (hands >= 30 && fb.continuation !== 'ended' && !checkedMidHand) {
        // The time runs out in the middle of a hand: the hand still finishes.
        h.clock.t = limit + 60_000;
        const next = await s.next();
        expect(next!.fullHand!.id).toBe(p.fullHand!.id);
        expect(next!.fullHand!.step).toBe(p.fullHand!.step + 1);
        expect(s.status().ended).toBe(false);
        checkedMidHand = true;
        p = next;
        continue;
      }
      if (!checkedMidHand) h.clock.t = Math.min(h.clock.t + 10_000, limit - 1000);
      p = await s.next();
      if (p) expect(p.fullHand!.number).toBeLessThanOrEqual(hands + 1);
      if (checkedMidHand && fb.continuation === 'ended') expect(p).toBeNull();
    }
    expect(checkedMidHand).toBe(true);
    const sum = s.summary();
    expect(s.status()).toMatchObject({ ended: true, endReason: 'time' });
    expect(hands).toBeGreaterThan(30);
    expect(sum.hands).toBe(hands);
    expect(sum.decisions).toBe(i);
    expect(sum.decisions).toBe(h.events.filter((e) => e.kind === 'decision').length);
    expect(sum.best + sum.acceptable + sum.mistakes).toBe(i);
  });

  it('modules other than the full hand are ignored, and the hand mode is off without the turn', async () => {
    const h = harness();
    const s = createSession(handOptions({ modules: ['hand', 'preflop'] }), h.deps);
    const p = await s.next();
    expect(p!.fullHand?.step).toBe(1);
    const off = harness();
    const t = createSession(handOptions(), { ...off.deps, modelStreets: ['preflop', 'flop'] });
    expect(await t.next()).toBeNull();
  });

  it('a spot whose answer fails ends its hand when skipped, and the session goes on', async () => {
    let fail = false;
    const h = harness({
      seed: 8,
      getStrategy: async (spot) => {
        if (fail && !isPreflop(spot) && spot.hero !== spot.defender && spot.hero === spot.opener && spot.node === 'flop_cbet') throw new Error('no answer');
        return standIn(spot);
      },
    });
    const s = createSession(handOptions({ positions: ['BTN'] }), h.deps);
    let p = await s.next();
    let skipped = false;
    for (let i = 0; i < 60 && p && !skipped; i++) {
      fail = true;
      if (p.spot.node === 'flop_cbet') {
        await expect(s.strategy()).rejects.toThrow();
        const nextP = await s.next();
        expect(nextP!.fullHand!.number).toBe(p.fullHand!.number! + 1);
        skipped = true;
        p = nextP;
        break;
      }
      await answer(s, p, false);
      p = await s.next();
    }
    expect(skipped).toBe(true);
  });
});

describe('turn module (stand-in model)', () => {
  it('turn concepts are in the curriculum after their flop parents, gated by coverage', () => {
    expect(getModule('turn')!.available).toBe(true);
    const all = fullCurriculum();
    const turn = all.filter((k) => parseConceptKey(k).module === 'turn');
    expect(turn.length).toBeGreaterThan(300);
    expect(turn.some((k) => k.startsWith('turn_ip_vs_xr'))).toBe(false);
    const nodes = new Set(turn.map((k) => parseConceptKey(k).node));
    expect([...nodes].sort()).toEqual(['turn_barrel', 'turn_bb_probe', 'turn_bb_vs_barrel', 'turn_delay', 'turn_ip_vs_probe']);
    const firstOf = (pred: (k: string) => boolean) => all.findIndex(pred);
    const lastOf = (pred: (k: string) => boolean) => all.length - 1 - [...all].reverse().findIndex(pred);
    // BTN barrels come after the BTN flop c-bet stages, UTG/HJ barrels after their flop c-bets.
    expect(firstOf((k) => k.startsWith('turn_barrel|BTNvBB'))).toBeGreaterThan(lastOf((k) => k.startsWith('flop_bb_vs_cbet|BTNvBB') && curriculumIndex(k) < firstOf((x) => x.startsWith('pf_rfi|UTG'))));
    expect(firstOf((k) => k.startsWith('turn_barrel|UTGvBB'))).toBeGreaterThan(firstOf((k) => k.startsWith('flop_cbet|UTGvBB')));
    expect(firstOf((k) => k.startsWith('turn_delay'))).toBeGreaterThan(firstOf((k) => k.startsWith('turn_barrel|UTGvBB')));
    // The filter works on turn concepts too.
    for (const k of curriculum({ modules: ['turn'], positions: ['BB'] })) expect(parseConceptKey(k)).toMatchObject({ module: 'turn', hero: 'BB' });
  });

  it('a practice session deals turn spots through the model', async () => {
    const h = harness({ seed: 12 });
    const s = createSession({ mode: 'practice', style: 'quick', modules: ['turn'], newPerDay: 12 }, h.deps);
    let p = await s.next();
    let n = 0;
    while (p && n < 12) {
      n++;
      expect(p.spot.board.length).toBe(4);
      expect(p.context.module).toBe('turn');
      const c = parseConceptKey(p.context.conceptKey);
      expect(c.node).toBe(p.spot.node);
      expect(turnConceptTag(p.spot.board.slice(0, 3), p.spot.board[3])).toBe(c.turnTag);
      expect(p.context.turnTagName).toBeTruthy();
      const cards = new Set([...p.spot.heroCards, ...p.spot.board]);
      expect(cards.size).toBe(6);
      // Turn lines: flop action then turn action, all legal amounts.
      expect(p.spot.history.some((x) => x.street === 'flop')).toBe(true);
      await answer(s, p, false);
      p = await s.next();
    }
    expect(n).toBe(12);
  });
});
