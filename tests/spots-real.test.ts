import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { allEvents, appendEvent, closeDb } from '../src/data/db';
import type { DecisionEvent, PokerEvent } from '../src/data/events';
import { createSession } from '../src/session/controller';
import { fullCurriculum } from '../src/spots/curriculum';
import { parseConceptKey } from '../src/spots/concepts';
import { finishSpot, generateSpot } from '../src/spots/generate';
import { rngFromString } from '../src/core/rng';
import { COMBO_CARDS } from '../src/core/hands';
import { legalActions } from '../src/strategy/actions';
import { postflopActions } from '../src/strategy/client';
import { configFor, replay, villainOf } from '../src/strategy/game';
import { gradeAction } from '../src/strategy/grade';
import { getStrategy } from '../src/strategy/index';
import { nodeContextLocal } from '../src/strategy/postflop/engine';
import { explainPostflop } from '../src/strategy/postflop/explain';
import type { PostflopModelApi } from '../src/strategy/postflop/context';
import type { SessionOptions } from '../src/session/types';
import type { HistoryItem, Spot } from '../src/strategy/types';

/*
 * The generator and the session against the real postflop model (in-process), not the fake one:
 * dealt spots must be legal, consistent with the chip accounting, and every action the model
 * evaluates must be one of the legal options.
 */

const model: PostflopModelApi = { nodeContext: async (req) => nodeContextLocal(req) };
const SPOTS_PER_NODE = 10;
const FLOP_NODES = ['flop_cbet', 'flop_bb_vs_cbet', 'flop_ip_vs_xr'] as const;
const TURN_NODES = ['turn_barrel', 'turn_bb_vs_barrel', 'turn_delay', 'turn_bb_probe', 'turn_ip_vs_probe'] as const;

/** Pot, stacks and amount to call agree with a replay of the history; the model's options are the legal ones. */
async function checkSpot(s: Spot): Promise<void> {
  const street = s.board.length === 3 ? 'flop' : 'turn';
  for (const c of s.heroCards) expect(s.board).not.toContain(c);
  expect(s.heroCards[0]).not.toBe(s.heroCards[1]);
  expect(new Set(s.board).size).toBe(s.board.length);
  const st = replay(configFor(s.depth), s.history);
  expect(s.pot).toBeCloseTo(st.pot, 6);
  expect(s.stacks[s.opener]).toBeCloseTo(st.stacks[s.opener], 6);
  expect(s.stacks[s.defender]).toBeCloseTo(st.stacks[s.defender], 6);
  const villainIn = st.street === street ? (st.streetBets[villainOf(s)] ?? 0) : 0;
  const heroIn = st.street === street ? (st.streetBets[s.hero] ?? 0) : 0;
  expect(s.toCall).toBeCloseTo(Math.max(0, villainIn - heroIn), 6);
  const res = await getStrategy(s);
  const legal = legalActions(s).map((l) => l.id);
  expect(res.actions.map((a) => a.id).sort()).toEqual([...legal].sort());
  expect(new Set(legal).size).toBe(legal.length);
  expect(res.source).not.toBe('chart');
  // The cheap villain answer is the same numbers.
  const cheap = await postflopActions(s);
  expect(cheap.bestId).toBe(res.bestId);
  expect(cheap.actions.map((a) => [a.id, a.ev, a.freq])).toEqual(res.actions.map((a) => [a.id, a.ev, a.freq]));
}

describe('spots from the real postflop model', () => {
  for (const node of FLOP_NODES) {
    it(`${node}: legal, consistent spots of the asked hand group`, async () => {
      const keys = fullCurriculum().filter((k) => parseConceptKey(k).node === node);
      expect(keys.length).toBeGreaterThan(0);
      const rng = rngFromString(`real-${node}`);
      const t0 = performance.now();
      let n = 0;
      for (let i = 0; i < SPOTS_PER_NODE; i++) {
        const key = keys[Math.floor(rng() * keys.length)];
        const g = await generateSpot({ concept: key, rng, model });
        const s = g.spot;
        const p = parseConceptKey(key);
        expect(s.node).toBe(node);
        expect(s.opener).toBe(p.opener);
        expect(s.board.length).toBe(3);
        for (const c of s.heroCards) expect(s.board).not.toContain(c);
        expect(s.heroCards[0]).not.toBe(s.heroCards[1]);
        const st = replay(configFor(s.depth), s.history);
        expect(s.pot).toBeCloseTo(st.pot, 6);
        expect(s.stacks[s.opener]).toBeCloseTo(st.stacks[s.opener], 6);
        expect(s.stacks[s.defender]).toBeCloseTo(st.stacks[s.defender], 6);
        const villainIn = st.street === 'flop' ? (st.streetBets[villainOf(s)] ?? 0) : 0;
        const heroIn = st.street === 'flop' ? (st.streetBets[s.hero] ?? 0) : 0;
        expect(s.toCall).toBeCloseTo(Math.max(0, villainIn - heroIn), 6);
        if (node === 'flop_cbet') expect(s.toCall).toBe(0);
        else expect(s.toCall).toBeGreaterThan(0);
        const res = await getStrategy(s);
        expect(res.actions.map((a) => a.id).sort()).toEqual(legalActions(s).map((l) => l.id).sort());
        expect(res.source).not.toBe('chart');
        n++;
      }
      console.log(`${node}: ${SPOTS_PER_NODE} real-model spots generated and solved in ${(performance.now() - t0).toFixed(0)} ms`);
      expect(n).toBe(SPOTS_PER_NODE);
    }, 120_000);
  }
});

describe('turn spots from the real postflop model', () => {
  for (const node of TURN_NODES) {
    it(`${node}: legal, consistent turn spots`, async () => {
      const keys = fullCurriculum().filter((k) => parseConceptKey(k).node === node);
      expect(keys.length).toBeGreaterThan(0);
      const rng = rngFromString(`real-${node}`);
      const t0 = performance.now();
      let n = 0;
      for (let i = 0; i < SPOTS_PER_NODE; i++) {
        const key = keys[Math.floor(rng() * keys.length)];
        const g = await generateSpot({ concept: key, rng, model });
        const s = g.spot;
        const p = parseConceptKey(key);
        expect(s.node).toBe(node);
        expect(s.opener).toBe(p.opener);
        expect(s.board.length).toBe(4);
        expect(s.history.some((h) => h.street === 'turn') || node === 'turn_bb_probe').toBe(true);
        if (node === 'turn_barrel' || node === 'turn_delay' || node === 'turn_bb_probe') expect(s.toCall).toBe(0);
        else expect(s.toCall).toBeGreaterThan(0);
        await checkSpot(s);
        n++;
      }
      console.log(`${node}: ${SPOTS_PER_NODE} real-model turn spots generated and solved in ${(performance.now() - t0).toFixed(0)} ms`);
      expect(n).toBe(SPOTS_PER_NODE);
    }, 120_000);
  }

  it('turn_ip_vs_xr: the raiser facing a turn check-raise (built from BB-vs-barrel lines)', async () => {
    const keys = fullCurriculum().filter((k) => parseConceptKey(k).node === 'turn_bb_vs_barrel');
    const rng = rngFromString('real-turn_ip_vs_xr');
    let n = 0;
    for (let i = 0; i < 40 && n < SPOTS_PER_NODE; i++) {
      let s: Spot;
      try {
        s = (await generateSpot({ concept: keys[Math.floor(rng() * keys.length)], rng, model })).spot;
      } catch {
        continue; // a concept coverage would drop (no hand of the group on the boards tried)
      }
      const raise = legalActions(s).find((l) => l.id === 'raise:3x') ?? legalActions(s).find((l) => l.id === 'allin');
      if (!raise) continue;
      const history: HistoryItem[] = [...s.history, { street: 'turn', seat: 'BB', action: raise.action }];
      const ctx = await model.nodeContext({ depth: s.depth, opener: s.opener, board: s.board, node: 'turn_ip_vs_xr', postflopHistory: history.filter((h) => h.street !== 'preflop') });
      expect(ctx.heroSeat).toBe(s.opener);
      let best = -1;
      for (let ci = 0; ci < 1326; ci++) if (ctx.heroRange[ci] > 0 && (best < 0 || ctx.heroRange[ci] > ctx.heroRange[best])) best = ci;
      if (best < 0) continue; // the raiser never barrels into this raise here
      const [a, b] = COMBO_CARDS[best];
      const x = finishSpot({ node: 'turn_ip_vs_xr', depth: s.depth, opener: s.opener, defender: 'BB', hero: s.opener, heroCards: [a, b], board: s.board, history });
      expect(x.toCall).toBeGreaterThan(0);
      await checkSpot(x);
      n++;
    }
    expect(n).toBe(SPOTS_PER_NODE);
  }, 120_000);
});

describe('session end-to-end with the real postflop model', () => {
  it('flop practice: grades, explains and logs every decision', async () => {
    const dbName = 'session-real-model';
    let t = Date.UTC(2026, 11, 16, 9);
    const s = createSession(
      { mode: 'practice', style: 'guided', modules: ['flop'], newPerDay: 40, maxSpots: 8 },
      {
        getStrategy,
        model,
        explainPostflop,
        db: { append: (e) => appendEvent(e, { dbName }), all: () => allEvents(dbName) },
        now: () => t,
        seed: 11,
        device: 'test',
      },
    );
    await s.ready();
    let flop = 0;
    let answered = 0;
    const t0 = performance.now();
    for (let p = await s.next(); p; p = await s.next()) {
      t += 15_000;
      const res = await s.strategy();
      expect(p.legal.map((l) => l.id).sort()).toEqual(res.actions.map((a) => a.id).sort());
      expect(p.guided.length).toBeGreaterThanOrEqual(2);
      for (const q of p.guided) expect(q.options.map((o) => o.id)).toContain(q.correctId);
      // Answer the worst action now and then, to exercise the mistake path.
      const pick = answered % 4 === 3 ? res.actions[res.actions.length - 1].id : res.bestId;
      const fb = await s.answer(pick, 2000);
      expect(fb.explanation.headline.length).toBeGreaterThan(0);
      expect([fb.explanation.headline, ...fb.explanation.short, fb.explanation.yourChoice].join(' ')).not.toMatch(/\{\w+\}|undefined|NaN/);
      if (p.spot.board.length) flop++;
      answered++;
    }
    console.log(`real-model session: ${answered} answers (${flop} flop) in ${(performance.now() - t0).toFixed(0)} ms`);
    expect(answered).toBe(8);
    expect(flop).toBe(8);
    const evs = (await allEvents(dbName)) as PokerEvent[];
    const dec = evs.filter((e): e is DecisionEvent => e.kind === 'decision');
    expect(dec.length).toBe(8);
    expect(dec.every((d) => d.guided)).toBe(true);
    expect(evs.some((e) => e.kind === 'session_start')).toBe(true);
    await closeDb(dbName);
  }, 180_000);

  for (const [mode, style] of [['practice', 'guided'], ['rated', 'quick']] as const) {
    it(`turn ${mode}, ${style}: deals, grades and logs turn decisions`, async () => {
      // One log for both runs: rated play draws only on concepts already seen in practice.
      const dbName = 'session-real-turn';
      let t = Date.UTC(2026, 11, 17, mode === 'rated' ? 11 : 10);
      const s = createSession(
        { mode, style, modules: ['turn'], newPerDay: 40, maxSpots: 5 },
        {
          getStrategy,
          model,
          explainPostflop,
          db: { append: (e) => appendEvent(e, { dbName }), all: () => allEvents(dbName) },
          now: () => t,
          seed: mode === 'rated' ? 31 : 32,
          device: 'test',
        },
      );
      await s.ready();
      let answered = 0;
      const t0 = performance.now();
      for (let p = await s.next(); p; p = await s.next()) {
        t += 15_000;
        expect(p.spot.board.length).toBe(4);
        await checkSpot(p.spot);
        const res = await s.strategy();
        if (style === 'guided') for (const q of p.guided) expect(q.options.map((o) => o.id)).toContain(q.correctId);
        const fb = await s.answer(answered % 2 ? res.actions[res.actions.length - 1].id : res.bestId, 2000);
        expect([fb.explanation.headline, ...fb.explanation.short, fb.explanation.yourChoice].join(' ')).not.toMatch(/\{\w+\}|undefined|NaN/);
        answered++;
      }
      console.log(`real-model turn session (${mode}, ${style}): ${answered} answers in ${(performance.now() - t0).toFixed(0)} ms`);
      expect(answered).toBe(5);
      const dec = ((await allEvents(dbName)) as PokerEvent[]).filter((e): e is DecisionEvent => e.kind === 'decision' && e.sessionId === s.sessionId);
      expect(dec.length).toBe(5);
      expect(dec.every((d) => d.street === 'turn' && d.guided === (style === 'guided'))).toBe(true);
      await closeDb(dbName);
    }, 180_000);
  }
});

describe('full hands end-to-end with the real model', () => {
  const runs: { name: string; options: SessionOptions; seed: number; hands: number }[] = [
    { name: 'practice, guided', options: { mode: 'practice', style: 'guided', modules: ['hand'], newPerDay: 40 }, seed: 21, hands: 8 },
    { name: 'rated, quick', options: { mode: 'rated', style: 'quick', modules: ['hand'], newPerDay: 40 }, seed: 22, hands: 8 },
  ];
  const seen = { flop: 0, turn: 0, mistakes: 0, ends: new Set<string>() };
  for (const run of runs) {
    it(`${run.name}: plays ${run.hands} hands, grades every hero decision and logs it with the hand id`, async () => {
      const dbName = `hand-real-${run.seed}`;
      let t = Date.UTC(2026, 11, 17, 9);
      const s = createSession(run.options, {
        getStrategy,
        actions: postflopActions,
        untrainedStrategy: postflopActions,
        model,
        explainPostflop,
        db: { append: (e) => appendEvent(e, { dbName }), all: () => allEvents(dbName) },
        now: () => t,
        seed: run.seed,
        device: 'test',
      });
      await s.ready();
      const t0 = performance.now();
      let hands = 0;
      let answered = 0;
      let lastHand = 0;
      let step = 0;
      while (hands < run.hands) {
        const p = await s.next();
        expect(p).not.toBeNull();
        const spot = p!.spot;
        expect(p!.fullHand).toBeDefined();
        const fh = p!.fullHand!;
        if (fh.number !== lastHand) {
          lastHand = fh.number ?? 0;
          step = 0;
        }
        expect(fh.step).toBeGreaterThan(step);
        step = fh.step;
        t += 12_000;
        const res = await s.strategy();
        expect(p!.legal.map((l) => l.id).sort()).toEqual(res.actions.map((a) => a.id).sort());
        if (spot.board.length) {
          await checkSpot(spot);
          if (spot.board.length === 3) seen.flop++;
          else seen.turn++;
        }
        if (run.options.style === 'guided') for (const q of p!.guided) expect(q.options.map((o) => o.id)).toContain(q.correctId);
        // A deliberate mistake now and then (when one exists): the hand must go on with the best action.
        const mistake = answered % 3 === 1 ? res.actions.find((a) => gradeAction(res, a.id, spot.pot).grade === 'mistake') : undefined;
        const fb = await s.answer(mistake ? mistake.id : res.bestId, 2000);
        answered++;
        expect(fb.hand?.number).toBe(fh.number);
        expect([fb.explanation.headline, ...fb.explanation.short, fb.explanation.yourChoice].join(' ')).not.toMatch(/\{\w+\}|undefined|NaN/);
        if (fb.grade.grade === 'mistake') {
          seen.mistakes++;
          expect(fb.hand!.applied).toMatchObject({ id: fb.grade.bestId, by: 'best' });
          if (fb.continuation !== 'ended') expect(fb.continuation).toBe('best');
        } else {
          expect(fb.hand!.applied).toMatchObject({ id: fb.grade.chosen, by: 'yours' });
        }
        if (fb.continuation === 'ended') {
          const end = fb.hand!.end!;
          expect(end.message.length).toBeGreaterThan(0);
          expect(end.reason).not.toBe('unsupported');
          expect(end.villainCards.length).toBe(2);
          expect(end.decisions.length).toBe(step);
          seen.ends.add(end.reason);
          hands++;
        }
      }
      await s.end();
      console.log(`real-model full hands (${run.name}): ${hands} hands, ${answered} decisions in ${(performance.now() - t0).toFixed(0)} ms`);
      const evs = (await allEvents(dbName)) as PokerEvent[];
      const dec = evs.filter((e): e is DecisionEvent => e.kind === 'decision');
      expect(dec.length).toBe(answered);
      expect(dec.every((d) => typeof d.fullHandId === 'string' && d.fullHandId.length > 0)).toBe(true);
      expect(new Set(dec.map((d) => d.fullHandId)).size).toBe(hands);
      expect(dec.every((d) => d.street === (d.spot.board.length === 0 ? 'preflop' : d.spot.board.length === 3 ? 'flop' : 'turn'))).toBe(true);
      expect(dec.every((d) => d.weight === (run.options.mode === 'rated' ? 1 : 0.5))).toBe(true);
      expect(dec.every((d) => d.guided === (run.options.style === 'guided'))).toBe(true);
      expect(evs.some((e) => e.kind === 'session_end')).toBe(true);
      await closeDb(dbName);
    }, 180_000);
  }
  it('the hands reached the flop and the turn, and took mistake lines', () => {
    console.log(`real-model full hands: ${seen.flop} flop and ${seen.turn} turn decisions, ${seen.mistakes} mistakes, ends: ${[...seen.ends].join(', ')}`);
    expect(seen.flop).toBeGreaterThan(0);
    expect(seen.turn).toBeGreaterThan(0);
    expect(seen.mistakes).toBeGreaterThan(0);
  });
});
