import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { allEvents, appendEvent, closeDb } from '../src/data/db';
import type { DecisionEvent, PokerEvent } from '../src/data/events';
import { createSession } from '../src/session/controller';
import { fullCurriculum } from '../src/spots/curriculum';
import { parseConceptKey } from '../src/spots/concepts';
import { generateSpot } from '../src/spots/generate';
import { rngFromString } from '../src/core/rng';
import { legalActions } from '../src/strategy/actions';
import { configFor, replay, villainOf } from '../src/strategy/game';
import { getStrategy } from '../src/strategy/index';
import { nodeContextLocal } from '../src/strategy/postflop/engine';
import { explainPostflop } from '../src/strategy/postflop/explain';
import type { PostflopModelApi } from '../src/strategy/postflop/context';

/*
 * The generator and the session against the real postflop model (in-process), not the fake one:
 * dealt spots must be legal, consistent with the chip accounting, and every action the model
 * evaluates must be one of the legal options.
 */

const model: PostflopModelApi = { nodeContext: async (req) => nodeContextLocal(req) };
const SPOTS_PER_NODE = 10;
const FLOP_NODES = ['flop_cbet', 'flop_bb_vs_cbet', 'flop_ip_vs_xr'] as const;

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
});
