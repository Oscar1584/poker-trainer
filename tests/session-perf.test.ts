import 'fake-indexeddb/auto';
import { expect, it } from 'vitest';
import { allEvents, appendEvent, appendEvents, closeDb } from '../src/data/db';
import { createEvent, weightFor, type DecisionEvent } from '../src/data/events';
import { createSession } from '../src/session/controller';
import { fullCurriculum } from '../src/spots/curriculum';
import { buildPreflopSpot } from '../src/spots/generate';
import { createFakePostflopModel } from '../src/spots/fakeModel';
import { parseConceptKey } from '../src/spots/concepts';
import { getStrategy } from '../src/strategy/index';
import { parseCards } from '../src/core/cards';
import { SLOW } from './timing';

const T0 = Date.UTC(2026, 9, 1);
const N = 4000;

it(`answering stays fast with a ${N}-decision log`, async () => {
  const dbName = 'session-perf';
  const cur = fullCurriculum().filter((k) => k.startsWith('pf_'));
  const spot = buildPreflopSpot('pf_rfi', 'BTN', parseCards('AsKd') as [number, number]);
  const ctx = { device: 'd', sessionId: 'old', contentVersion: 'x' };
  const evs: DecisionEvent[] = [];
  for (let i = 0; i < N; i++) {
    const k = cur[i % cur.length];
    const p = parseConceptKey(k);
    const mode = i % 3 === 0 ? 'rated' : 'practice';
    const variant = mode === 'rated' ? 'rated' : 'review';
    evs.push(createEvent({ kind: 'decision', spot, conceptKey: k, dims: { module: p.module, node: p.node, position: p.hero, matchup: p.matchup }, chosen: 'fold', grade: i % 4 === 0 ? 'mistake' : 'best', evLoss: i % 4 === 0 ? 0.4 : 0, bestId: 'raise:open', confidence: 'clear', answerMs: 1000, mode, variant, weight: weightFor(mode, variant), guided: false }, ctx, T0 + i * 600_000, `p${i}`));
  }
  await appendEvents(evs, { dbName });
  let t = T0 + N * 600_000 + DAY;
  const s = createSession({ mode: 'practice', style: 'quick', modules: ['preflop'], newPerDay: 10, maxSpots: 10 }, { getStrategy, model: createFakePostflopModel(), db: { append: (e) => appendEvent(e, { dbName }), all: () => allEvents(dbName) }, now: () => t, seed: 1 });
  const t0 = performance.now();
  await s.ready();
  const tReady = performance.now() - t0;
  const times: number[] = [];
  for (let p = await s.next(); p; p = await s.next()) {
    t += 10_000;
    const r = await s.strategy();
    const a = performance.now();
    await s.answer(r.bestId, 1000);
    times.push(performance.now() - a);
  }
  const avg = times.reduce((x, y) => x + y, 0) / times.length;
  console.log(`session ready ${tReady.toFixed(0)} ms; answer avg ${avg.toFixed(1)} ms, max ${Math.max(...times).toFixed(1)} ms over ${times.length} answers (${N} prior decisions)`);
  expect(times.length).toBe(10);
  expect(avg).toBeLessThan(50 * SLOW); // incremental update: does not grow with the log
  await closeDb(dbName);
}, 60_000);
const DAY = 86_400_000;
