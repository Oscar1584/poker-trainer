import 'fake-indexeddb/auto';
import { beforeAll, describe, expect, it } from 'vitest';
import { rngFromString } from '../src/core/rng';
import { allEvents, appendEvent, closeDb } from '../src/data/db';
import type { DecisionEvent, PokerEvent } from '../src/data/events';
import { createSession, type SessionDeps } from '../src/session/controller';
import type { SessionOptions } from '../src/session/types';
import { parseConceptKey } from '../src/spots/concepts';
import { fullCurriculum } from '../src/spots/curriculum';
import { generateSpot } from '../src/spots/generate';
import { solvedDeck } from '../src/spots/solved';
import { legalActions } from '../src/strategy/actions';
import { UnsolvedSpotError } from '../src/strategy/errors';
import { configFor, replay, villainOf } from '../src/strategy/game';
import { gradeAction } from '../src/strategy/grade';
import { preflopStrategy } from '../src/strategy/preflop';
import { solverActions, solverNodeContext, solverStrategy } from '../src/strategy/solver/answer';
import type { Spot, StrategyResult } from '../src/strategy/types';
import { HAS_FULL_DATA, useFullData } from './helpers/solver-data';

/*
 * The generator and whole sessions on the full solver data. Skipped where the data isn't installed
 * (npm run solver-data).
 */

const SPOTS_PER_NODE = 25;
const NODES = ['flop_cbet', 'flop_bb_vs_cbet', 'flop_ip_vs_xr', 'turn_barrel', 'turn_bb_vs_barrel', 'turn_delay', 'turn_bb_probe', 'turn_ip_vs_probe'] as const;
const FIRST_TO_BET = ['flop_cbet', 'turn_barrel', 'turn_delay', 'turn_bb_probe'];
const source = { deck: (depth: number, opener: Spot['opener']) => solvedDeck(depth, opener), nodeContext: solverNodeContext };
const getStrategy = async (spot: Spot): Promise<StrategyResult> => (spot.board.length ? solverStrategy(spot) : preflopStrategy(spot));

/** The spot agrees with a replay of its history, and the solver's options are the legal ones. */
function checkSpot(s: Spot, answer: StrategyResult): void {
  const street = s.board.length === 3 ? 'flop' : 'turn';
  expect(new Set([...s.heroCards, ...s.board]).size).toBe(2 + s.board.length);
  const st = replay(configFor(s.depth), s.history);
  expect(s.pot).toBeCloseTo(st.pot, 6);
  for (const seat of [s.opener, s.defender]) expect(s.stacks[seat]).toBeCloseTo(st.stacks[seat], 6);
  const onStreet = st.street === street ? st.streetBets : {};
  expect(s.toCall).toBeCloseTo(Math.max(0, (onStreet[villainOf(s)] ?? 0) - (onStreet[s.hero] ?? 0)), 6);
  expect(answer.source).toBe('solver');
  expect(answer.actions.map((a) => a.id).sort()).toEqual(legalActions(s).map((l) => l.id).sort());
}

describe.skipIf(!HAS_FULL_DATA)('on the full solver data', () => {
  beforeAll(useFullData);

  for (const node of NODES)
    it(`${node}: deals legal spots of the asked hand group that the solver answers`, async () => {
      const keys = fullCurriculum().filter((k) => parseConceptKey(k).node === node);
      const rng = rngFromString(`real-${node}`);
      let unsolved = 0;
      for (let i = 0; i < SPOTS_PER_NODE; i++) {
        const key = keys[Math.floor(rng() * keys.length)];
        const { spot, handGroup } = await generateSpot(key, rng, source);
        const p = parseConceptKey(key);
        expect(spot).toMatchObject({ node, opener: p.opener, hero: p.hero });
        expect(handGroup).toBe(p.group);
        expect(spot.toCall > 0).toBe(!FIRST_TO_BET.includes(node));
        try {
          const answer = await solverStrategy(spot);
          checkSpot(spot, answer);
          const options = await solverActions(spot);
          expect(options.actions).toEqual(answer.actions);
        } catch (err) {
          if (!(err instanceof UnsolvedSpotError)) throw err;
          unsolved++; // the session deals another spot
        }
      }
      expect(unsolved).toBeLessThanOrEqual(1);
    }, 120_000);

  async function play(options: SessionOptions, seed: number, decisions: number) {
    const dbName = `real-${seed}`;
    let t = Date.UTC(2026, 11, 17, 9);
    const deps: SessionDeps = {
      getStrategy,
      actions: solverActions,
      nodeContext: solverNodeContext,
      deck: solvedDeck,
      db: { append: (e) => appendEvent(e, { dbName }), all: () => allEvents(dbName) },
      now: () => t,
      seed,
      device: 'test',
    };
    const s = createSession(options, deps);
    const seen = { flop: 0, turn: 0, mistakes: 0, ends: [] as string[] };
    for (let n = 0; n < decisions; n++) {
      const p = (await s.next())!;
      t += 12_000;
      const answer = await s.strategy();
      if (p.spot.board.length) {
        checkSpot(p.spot, answer);
        seen[p.spot.board.length === 3 ? 'flop' : 'turn']++;
      }
      if (options.style === 'guided') expect(p.guided.length).toBeGreaterThanOrEqual(2);
      for (const q of p.guided) expect(q.options.map((o) => o.id)).toContain(q.correctId);
      // A deliberate mistake now and then, when there is one to make.
      const wrong = n % 3 === 1 ? answer.actions.find((a) => gradeAction(answer, a.id, p.spot.pot).grade === 'mistake') : undefined;
      const fb = await s.answer((wrong ?? answer.actions.find((a) => a.id === answer.bestId)!).id, 2000);
      expect(fb.explanation.why.text.length).toBeGreaterThan(20);
      if (fb.grade.grade === 'mistake') seen.mistakes++;
      if (fb.hand) expect(fb.hand.applied.by).toBe(fb.grade.grade === 'mistake' ? 'best' : 'yours');
      if (fb.hand?.end) seen.ends.push(fb.hand.end.reason);
    }
    await s.end();
    const logged = ((await allEvents(dbName)) as PokerEvent[]).filter((e): e is DecisionEvent => e.kind === 'decision');
    expect(logged.length).toBe(decisions);
    await closeDb(dbName);
    return seen;
  }

  it('plays guided flop and turn practice', async () => {
    const seen = await play({ mode: 'practice', style: 'guided', modules: ['flop', 'turn'], newPerDay: 40 }, 11, 16);
    expect(seen.flop + seen.turn).toBe(16);
    expect(seen.mistakes).toBeGreaterThan(0);
  }, 180_000);

  it('plays full hands to the turn, almost never stopping for a missing answer', async () => {
    const seen = await play({ mode: 'practice', style: 'quick', modules: ['hand'], newPerDay: 40 }, 21, 300);
    expect(seen.flop).toBeGreaterThan(30);
    expect(seen.turn).toBeGreaterThan(15);
    const stopped = seen.ends.filter((e) => e === 'unsupported').length;
    console.log(`full hands: ${seen.ends.length} finished, ${stopped} stopped early`);
    expect(stopped / seen.ends.length).toBeLessThan(0.02);
  }, 180_000);
});
