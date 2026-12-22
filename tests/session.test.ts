import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import contentVersion from '../content/version.json';
import { allEvents, appendEvent, closeDb } from '../src/data/db';
import type { DecisionEvent, FlagEvent, PokerEvent, SessionEndEvent, SessionStartEvent } from '../src/data/events';
import { applyDecision, createSession, type SessionDeps, type TrainerSession } from '../src/session/controller';
import { deriveState } from '../src/learn/derive';
import type { Feedback, PresentedSpot, SessionOptions } from '../src/session/types';
import { matchesFilter, parseConceptKey } from '../src/spots/concepts';
import { curriculum } from '../src/spots/curriculum';
import { RELEARN_MAX_GAP, RELEARN_MIN_GAP } from '../src/spots/select';
import { gradeAction } from '../src/strategy/grade';
import { guidedQuestions } from '../src/session/guided';
import { buildPreflopSpot, dealtId } from '../src/spots/generate';
import { preflopStrategy } from '../src/strategy/preflop';
import { SolverUnavailableError, UnsolvedSpotError } from '../src/strategy/errors';
import { boardId } from '../src/spots/solved';
import { FAKE_DECK, fakeSolver, fakeStrategy } from './helpers/fake-solver';

const T0 = Date.UTC(2026, 11, 16, 9, 0, 0);
let dbSeq = 0;
const opened: string[] = [];
afterEach(async () => {
  for (const n of opened.splice(0)) await closeDb(n);
});

interface Harness {
  deps: SessionDeps;
  dbName: string;
  clock: { t: number };
}

function harness(opts: { seed?: number; dbName?: string; clock?: { t: number } } = {}): Harness {
  const dbName = opts.dbName ?? `session-test-${dbSeq++}`;
  if (!opened.includes(dbName)) opened.push(dbName);
  const clock = opts.clock ?? { t: T0 };
  return {
    dbName,
    clock,
    deps: {
      ...fakeSolver(),
      db: { append: (e) => appendEvent(e, { dbName }), all: () => allEvents(dbName) },
      now: () => clock.t,
      seed: opts.seed ?? 7,
      device: 'test-device',
    },
  };
}

const practice = (o: Partial<SessionOptions> = {}): SessionOptions => ({ mode: 'practice', style: 'quick', modules: ['preflop'], newPerDay: 10, ...o });

/** Answers the current spot with the best action, or with a mistake when `mistake` is set and one exists. */
async function answerSpot(s: TrainerSession, p: PresentedSpot, mistake = false, ms = 1500): Promise<Feedback> {
  const res = await s.strategy();
  let id = res.bestId;
  if (mistake) {
    const bad = res.actions.find((a) => gradeAction(res, a.id, p.spot.pot).grade === 'mistake');
    if (bad) id = bad.id;
  }
  return s.answer(id, ms);
}

const eventsOf = async (dbName: string) => (await allEvents(dbName)) as PokerEvent[];

describe('practice session (preflop, real charts)', () => {
  it('presents consistent spots, logs decisions and re-queues a mistake exactly 5-10 spots later', async () => {
    const h = harness();
    const s = createSession(practice({ newPerDay: 18 }), h.deps);
    await s.ready();
    const shown: { id: string; variant: string; concept: string }[] = [];
    let mistakeAt = -1;
    let mistakeSpot = '';
    for (let i = 0; i < 30; i++) {
      h.clock.t += 20_000;
      const p = await s.next();
      if (!p) break;
      expect(p.index).toBe(i + 1);
      expect(await s.next()).toBe(p); // unanswered: the same spot again
      const res = await s.strategy();
      // The option list is the same everywhere.
      expect(p.legal.map((l) => l.id).sort()).toEqual(res.actions.map((a) => a.id).sort());
      expect(parseConceptKey(p.context.conceptKey).node).toBe(p.spot.node);
      expect(p.context.conceptName.length).toBeGreaterThan(5);
      expect(p.context.module).toBe('preflop');
      expect(p.historyText.length).toBeGreaterThan(0);
      expect(p.table.seats.length).toBe(8);
      expect(p.table.pot).toBe(p.spot.pot);
      expect(p.guided).toEqual([]);
      shown.push({ id: p.spot.id, variant: p.variant, concept: p.context.conceptKey });
      const wantMistake = mistakeAt < 0;
      const fb = await answerSpot(s, p, wantMistake);
      if (wantMistake && fb.grade.grade === 'mistake') {
        mistakeAt = i;
        mistakeSpot = p.spot.id;
      }
      expect(fb.explanation.headline.length).toBeGreaterThan(0);
      expect(fb.explanation.caveats).toContain('Chart answer; bb loss is a rough estimate.');
      expect(typeof fb.ratingBefore).toBe('number');
      expect(typeof fb.ratingAfter).toBe('number');
    }
    expect(mistakeAt).toBeGreaterThanOrEqual(0);
    const repeatAt = shown.findIndex((x, i) => i > mistakeAt && x.id === mistakeSpot);
    expect(repeatAt).toBeGreaterThan(mistakeAt);
    expect(shown[repeatAt].variant).toBe('relearn_exact');
    expect(repeatAt - mistakeAt).toBeGreaterThanOrEqual(RELEARN_MIN_GAP);
    expect(repeatAt - mistakeAt).toBeLessThanOrEqual(RELEARN_MAX_GAP);
    // 18 new concepts, all distinct, plus the one exact repeat.
    expect(shown.length).toBe(19);
    expect(new Set(shown.filter((x) => x.variant === 'new').map((x) => x.concept)).size).toBe(18);

    const ev = await eventsOf(h.dbName);
    const start = ev.find((e) => e.kind === 'session_start') as SessionStartEvent;
    expect(start.settings).toMatchObject({ mode: 'practice', newPerDay: 18, seed: 7 });
    const decisions = ev.filter((e): e is DecisionEvent => e.kind === 'decision');
    expect(decisions.length).toBe(19);
    for (const d of decisions) {
      expect(d.contentVersion).toBe(contentVersion.contentVersion);
      expect(d.sessionId).toBe(s.sessionId);
      expect(d.answerMs).toBe(1500);
      expect(d.guided).toBe(false);
      expect(d.mode).toBe('practice');
      expect(d.device).toBe('test-device');
      expect(d.dims.module).toBe('preflop');
      expect(d.weight).toBe(d.variant === 'relearn_exact' ? 0 : 0.5);
    }
    const rep = decisions.find((d) => d.variant === 'relearn_exact')!;
    expect(rep.spot.id).toBe(mistakeSpot);
    expect(rep.weight).toBe(0);
    // The queue is used up: the session reports it, and more new concepts can be added.
    h.clock.t += 1000;
    expect(await s.next()).toBeNull();
    expect(s.status().exhausted).toBe(true);
    expect(s.moreNewAvailable()).toBeGreaterThan(0);
    expect(s.continueWithNew(2)).toBe(2);
    const more = await s.next();
    expect(more).not.toBeNull();
    expect(more!.variant).toBe('new');

    const sum = await s.end();
    expect(sum.decisions).toBe(19);
    expect(sum.best + sum.acceptable + sum.mistakes).toBe(19);
    expect(sum.mistakes).toBe(1);
    expect(sum.newIntroduced).toBe(18);
    expect(sum.topLeaks.length).toBe(1);
    expect(sum.topLeaks[0].conceptKey).toBe(shown[mistakeAt].concept);
    expect(sum.evLoss).toBeGreaterThan(0);
    expect(sum.evLossPer100).toBeCloseTo((100 * sum.evLoss) / 18, 3); // the repeat (weight 0) is not counted
    expect(sum.dueTomorrow).toBeGreaterThan(0);
    const end = (await eventsOf(h.dbName)).find((e) => e.kind === 'session_end') as SessionEndEvent;
    expect(end.summary).toMatchObject({ decisions: 19, endReason: 'user' });
    expect(await s.next()).toBeNull();
  });

  it('flags write a flag event with the chosen action', async () => {
    const h = harness();
    const s = createSession(practice(), h.deps);
    const p = (await s.next())!;
    await s.flag('looks wrong');
    h.clock.t += 1000;
    const fb = await answerSpot(s, p);
    h.clock.t += 1000;
    await s.flag('still wrong');
    const flags = (await eventsOf(h.dbName)).filter((e): e is FlagEvent => e.kind === 'flag');
    expect(flags.length).toBe(2);
    expect(flags[0]).toMatchObject({ spotId: p.spot.id, note: 'looks wrong' });
    expect(flags[0].chosen).toBeUndefined();
    expect(flags[1].chosen).toBe(fb.grade.chosen);
    expect(s.summary().flagged).toBe(2);
  });

  it('a double tap records one decision; concurrent next() calls deal one spot', async () => {
    const h = harness();
    const s = createSession(practice(), h.deps);
    const [p1, p2] = await Promise.all([s.next(), s.next()]);
    expect(p1).toBe(p2);
    const res = await s.strategy();
    const [a, b] = await Promise.all([s.answer(res.bestId, 500), s.answer(res.bestId, 600)]);
    expect(a).toBe(b);
    await expect(s.answer(res.bestId, 700)).resolves.toBe(a);
    const d = (await eventsOf(h.dbName)).filter((e) => e.kind === 'decision');
    expect(d.length).toBe(1);
    expect(s.summary().decisions).toBe(1);
    // An unknown action id is rejected and the spot can still be answered.
    h.clock.t += 1000;
    const p3 = (await s.next())!;
    expect(p3.index).toBe(2);
    await expect(s.answer('bet:huge', 100)).rejects.toThrow();
    await expect(s.answer((await s.strategy()).bestId, 100)).resolves.toBeTruthy();
  });

  it('ends at the spot limit and at the time limit', async () => {
    const h = harness();
    const s = createSession(practice({ maxSpots: 3 }), h.deps);
    for (let i = 0; i < 3; i++) await answerSpot(s, (await s.next())!);
    expect(await s.next()).toBeNull();
    expect(s.status()).toMatchObject({ ended: true, endReason: 'spots', answered: 3 });
    expect(s.summary().decisions).toBe(3);

    const h2 = harness();
    const t = createSession(practice({ lengthMinutes: 1 }), h2.deps);
    await answerSpot(t, (await t.next())!);
    h2.clock.t += 61_000;
    expect(await t.next()).toBeNull();
    expect(t.status().endReason).toBe('time');
    const end = (await eventsOf(h2.dbName)).filter((e) => e.kind === 'session_end');
    expect(end.length).toBe(1);
  });

  it('deals the same spots for the same seed and log', async () => {
    const run = async () => {
      const h = harness({ seed: 42 });
      const s = createSession(practice({ newPerDay: 6 }), h.deps);
      const ids: string[] = [];
      for (let p = await s.next(); p; p = await s.next()) {
        ids.push(p.spot.id);
        await answerSpot(s, p, ids.length === 2);
      }
      return ids;
    };
    const a = await run();
    const b = await run();
    expect(a.length).toBeGreaterThanOrEqual(6);
    expect(a).toEqual(b);
    const h = harness({ seed: 43 });
    const s = createSession(practice({ newPerDay: 6 }), h.deps);
    const other: string[] = [];
    for (let p = await s.next(); p; p = await s.next()) {
      other.push(p.spot.id);
      await answerSpot(s, p);
    }
    expect(other).not.toEqual(a);
  });

  it('respects the new-per-day limit across sessions on the same day', async () => {
    const dbName = `session-test-${dbSeq++}`;
    const clock = { t: T0 };
    const h1 = harness({ dbName, clock });
    const s1 = createSession(practice({ newPerDay: 4 }), h1.deps);
    let n1 = 0;
    for (let p = await s1.next(); p; p = await s1.next()) {
      n1++;
      clock.t += 5000;
      await answerSpot(s1, p);
    }
    await s1.end();
    expect(n1).toBe(4);
    // Same day, same limit: nothing new left (soft limit: more on request).
    clock.t += 60_000;
    const s2 = createSession(practice({ newPerDay: 4 }), harness({ dbName, clock, seed: 8 }).deps);
    expect(await s2.next()).toBeNull();
    expect(s2.moreNewAvailable()).toBeGreaterThan(0);
    expect(s2.continueWithNew(1)).toBe(1);
    const p = (await s2.next())!;
    expect(p.variant).toBe('new');
  });

  it('guided mode asks questions whose answers are among the options', async () => {
    const h = harness();
    const s = createSession(practice({ style: 'guided', newPerDay: 18 }), h.deps);
    for (let p = await s.next(); p; p = await s.next()) {
      expect(p.guided.length).toBeGreaterThanOrEqual(2);
      expect(p.guided.length).toBeLessThanOrEqual(3);
      for (const q of p.guided) {
        expect(q.options.map((o) => o.id)).toContain(q.correctId);
        expect(q.explain.length).toBeGreaterThan(10);
        expect(q.prompt).not.toMatch(/undefined|NaN/);
      }
      if (p.spot.node === 'pf_bb_vs_open') expect(p.guided.find((q) => q.id === 'price')!.correctId).toBe('p20');
      const res = await s.strategy();
      const fb = await s.answer(res.bestId, 900, { [p.guided[0].id]: p.guided[0].correctId });
      expect(fb.guidedAnswers).toEqual({ [p.guided[0].id]: p.guided[0].correctId });
    }
    const d = (await eventsOf(h.dbName)).filter((e): e is DecisionEvent => e.kind === 'decision');
    expect(d.length).toBe(18);
    expect(d.every((x) => x.guided)).toBe(true);
  });
});

describe('rated session', () => {
  it('has nothing to rate before anything was practised', async () => {
    const s = createSession({ mode: 'rated', style: 'quick', modules: ['preflop'], newPerDay: 10 }, harness().deps);
    expect(await s.next()).toBeNull();
    expect(s.status().nothingToRate).toBe(true);
  });

  it('deals only concepts introduced in practice, with weight 1, and never re-queues', async () => {
    const dbName = `session-test-${dbSeq++}`;
    const clock = { t: T0 };
    const p1 = createSession(practice({ newPerDay: 5 }), harness({ dbName, clock }).deps);
    const introduced = new Set<string>();
    for (let p = await p1.next(); p; p = await p1.next()) {
      introduced.add(p.context.conceptKey);
      clock.t += 5000;
      await answerSpot(p1, p);
    }
    await p1.end();
    clock.t += 3600_000;
    const r = createSession({ mode: 'rated', style: 'quick', modules: ['preflop'], newPerDay: 10, maxSpots: 25 }, harness({ dbName, clock, seed: 99 }).deps);
    const ids: string[] = [];
    const seen = new Set<string>();
    for (let p = await r.next(); p; p = await r.next()) {
      expect(introduced.has(p.context.conceptKey)).toBe(true);
      expect(p.variant).toBe('rated');
      seen.add(p.context.conceptKey);
      ids.push(p.spot.id);
      clock.t += 5000;
      await answerSpot(r, p, true); // mistakes on purpose: no exact repeats in rated mode
    }
    expect(ids.length).toBe(25);
    expect(seen.size).toBe(introduced.size); // coverage: every introduced concept comes up
    const rated = (await eventsOf(dbName)).filter((e): e is DecisionEvent => e.kind === 'decision' && e.mode === 'rated');
    expect(rated.length).toBe(25);
    expect(rated.every((d) => d.weight === 1 && d.variant === 'rated')).toBe(true);
    const sum = r.summary();
    expect(sum.ratingEnd).not.toBe(sum.ratingStart);
  });
});

describe('postflop spots', () => {
  it('deals flop spots with board context and grades them', async () => {
    const h = harness();
    const s = createSession(practice({ modules: ['flop'], newPerDay: 4 }), h.deps);
    let n = 0;
    for (let p = await s.next(); p; p = await s.next()) {
      n++;
      h.clock.t += 1000;
      expect(p.context.module).toBe('flop');
      expect(p.context.boardType).toBeTruthy();
      expect(p.context.boardTypeName).toBeTruthy();
      expect(p.spot.board.length).toBe(3);
      expect(p.table.spr).toBeGreaterThan(0);
      expect(p.historyText.some((l) => l.startsWith('Flop '))).toBe(true);
      const fb = await answerSpot(s, p, n === 1);
      expect(fb.result.source).toBe('solver');
      if (n > 12) break;
    }
    expect(n).toBeGreaterThanOrEqual(5); // 4 new + the exact repeat of the first mistake
    const d = (await eventsOf(h.dbName)).filter((e): e is DecisionEvent => e.kind === 'decision');
    expect(d[0].dims).toMatchObject({ module: 'flop', boardType: expect.any(String), handGroup: expect.any(String) });
    expect(d.some((x) => x.variant === 'relearn_exact' && x.spot.id === d[0].spot.id)).toBe(true);
  });

  it('skips concepts the solver has no answer for', async () => {
    const h = harness();
    h.deps.getStrategy = async (spot) => {
      if (spot.board.length) throw new UnsolvedSpotError('no answer');
      return fakeStrategy(spot);
    };
    // 40 new concepts: the 18 BTN preflop ones come first, then BTN c-bets (all without an answer here).
    const s = createSession(practice({ modules: ['preflop', 'flop'], newPerDay: 40 }), h.deps);
    let n = 0;
    for (let p = await s.next(); p; p = await s.next()) {
      expect(p.context.module).toBe('preflop');
      n++;
      await answerSpot(s, p);
    }
    expect(n).toBe(18);
    expect(s.status().ended).toBe(false);
  });
});

describe('without a connection', () => {
  const offlineHarness = (saved: string[]) => {
    const h = harness();
    const asked: (ReadonlySet<string> | null)[] = [];
    h.deps.offlineBoards = async () => new Set(saved);
    h.deps.deck = async (_depth, _opener, boards) => {
      asked.push(boards);
      return FAKE_DECK;
    };
    return { h, asked };
  };

  it('deals only from the boards saved on the device, and says how many', async () => {
    const { h, asked } = offlineHarness([boardId('BTN', 'AsJh4d')]);
    const s = createSession(practice({ modules: ['flop'] }), h.deps);
    const p = (await s.next())!;
    expect(p.spot.board.length).toBe(3);
    expect(s.status().offlineBoards).toBe(1);
    expect((await answerSpot(s, p)).result.source).toBe('solver');
    expect(asked.length).toBeGreaterThan(0);
    for (const boards of asked) expect([...boards!]).toEqual(['BTN/AsJh4d']);
  });

  it('stops with a clear message when no board is saved, and still trains preflop', async () => {
    for (const module of ['flop', 'turn', 'hand'] as const) {
      const s = createSession(practice({ modules: [module] }), offlineHarness([]).h.deps);
      await expect(s.next(), module).rejects.toThrow(/no boards are saved on this device/);
    }
    const s = createSession(practice(), offlineHarness([]).h.deps);
    expect((await s.next())!.context.module).toBe('preflop');
  });

  it('goes on with the saved boards when a download fails mid-session', async () => {
    const h = harness();
    let lost = false;
    h.deps.offlineBoards = async (failed) => ((lost ||= failed) ? new Set([boardId('BTN', 'AsJh4d')]) : null);
    h.deps.deck = async (_depth, _opener, boards) => {
      if (!boards) throw new SolverUnavailableError();
      return FAKE_DECK;
    };
    const s = createSession(practice({ modules: ['flop'] }), h.deps);
    expect((await s.next())!.spot.board.length).toBe(3);
    expect(s.status().offlineBoards).toBe(1);
  });

  it('keeps the spot for later when nothing can be loaded', async () => {
    const h = harness();
    let online = false;
    h.deps.deck = async () => {
      if (!online) throw new SolverUnavailableError();
      return FAKE_DECK;
    };
    const s = createSession(practice({ modules: ['flop'], newPerDay: 1 }), h.deps);
    await expect(s.next()).rejects.toThrow(SolverUnavailableError);
    online = true;
    expect(await s.next()).not.toBeNull(); // the only concept of the day was not lost
  });
});

describe('incremental learning state', () => {
  it('matches a full replay after every decision', async () => {
    const dbName = `session-test-${dbSeq++}`;
    const clock = { t: T0 };
    const run = async (mode: 'practice' | 'rated', seed: number) => {
      const s = createSession({ mode, style: 'quick', modules: ['preflop'], newPerDay: 8, maxSpots: 14 }, harness({ dbName, clock, seed }).deps);
      let i = 0;
      for (let p = await s.next(); p; p = await s.next()) {
        clock.t += 7000 + i * 1000;
        await answerSpot(s, p, i++ % 3 === 0);
      }
      await s.end();
      clock.t += 3 * 86_400_000;
    };
    await run('practice', 1);
    await run('rated', 2);
    await run('practice', 3);
    const events = await eventsOf(dbName);
    let checked = 0;
    for (let k = 0; k < events.length; k++) {
      const e = events[k];
      if (e.kind !== 'decision') continue;
      const inc = deriveState(events.slice(0, k));
      applyDecision(inc, e);
      const full = deriveState(events.slice(0, k + 1));
      expect(inc.ratings.overall.rating).toEqual(full.ratings.overall.rating);
      expect(inc.ratings.overall.games).toBe(full.ratings.overall.games);
      expect(inc.difficulty.get(e.conceptKey)).toEqual(full.difficulty.get(e.conceptKey));
      expect(inc.fsrs.get(e.conceptKey)?.due).toBe(full.fsrs.get(e.conceptKey)?.due);
      expect(inc.fsrs.get(e.conceptKey)?.reps).toBe(full.fsrs.get(e.conceptKey)?.reps);
      expect(inc.decisions.length).toBe(full.decisions.length);
      checked++;
    }
    expect(checked).toBeGreaterThan(30);
  });
});

describe('rated mode never shows guided questions', () => {
  it('forces quick style and keeps old rated + guided decisions at practice weight', async () => {
    const { effectiveWeight } = await import('../src/data/events');
    expect(effectiveWeight({ weight: 1, mode: 'rated', guided: true })).toBe(0.5);
    expect(effectiveWeight({ weight: 1, mode: 'rated', guided: false })).toBe(1);
    expect(effectiveWeight({ weight: 0.5, mode: 'practice', guided: true })).toBe(0.5);
    expect(effectiveWeight({ weight: 0, mode: 'rated', guided: true })).toBe(0);
    const s = createSession({ mode: 'rated', style: 'guided', modules: ['preflop'], newPerDay: 10 }, harness().deps);
    expect(s.options.style).toBe('quick');
    const p = createSession({ mode: 'practice', style: 'guided', modules: ['preflop'], newPerDay: 10 }, harness().deps);
    expect(p.options.style).toBe('guided');
  });
});

describe('open-ended practice (no new-concept cap)', () => {
  it('starts on a different concept from session to session', async () => {
    const first = new Set<string>();
    for (let seed = 1; seed <= 6; seed++) {
      const s = createSession(practice({ newPerDay: undefined }), harness({ seed }).deps);
      const p = await s.next();
      first.add(p!.context.conceptKey);
      await s.end();
    }
    expect(first.size).toBeGreaterThanOrEqual(3);
  });

  it('never runs dry: once every concept is dealt it deals them again in a new order', async () => {
    const opts = practice({ newPerDay: undefined, positions: ['UTG'] });
    const filter = { modules: ['preflop' as const], positions: ['UTG' as const] };
    const pool = curriculum(filter).filter((k) => matchesFilter(k, filter));
    expect(pool.length).toBeGreaterThan(0);
    const s = createSession(opts, harness().deps);
    const seen: string[] = [];
    for (let i = 0; i < pool.length + 5; i++) {
      const p = await s.next();
      expect(p).not.toBeNull();
      seen.push(p!.context.conceptKey);
      await answerSpot(s, p!);
    }
    expect(s.status().exhausted).toBe(false);
    expect(new Set(seen).size).toBe(pool.length);
    await s.end();
  });
});

it('varies the position of the correct range width reproducibly', () => {
  const spot = buildPreflopSpot('pf_rfi', 'BTN', [48, 49]);
  const result = preflopStrategy(spot);
  const positions = new Set<number>();
  for (let i = 0; i < 30; i++) {
    const s = { ...spot, id: String(i) };
    const q = guidedQuestions(result, s)[1];
    expect(guidedQuestions(result, s)[1]).toEqual(q);
    positions.add(q.options.findIndex(o => o.id === q.correctId));
  }
  expect(positions.size).toBe(3);
});

describe('focused practice', () => {
  const focused = (o: Partial<SessionOptions>): SessionOptions => ({ mode: 'practice', style: 'quick', modules: ['preflop', 'flop', 'turn'], focus: { pick: 'even', label: 'Test' }, ...o });

  it('never runs out, brings a missed concept back with a new hand and counts like practice', async () => {
    const h = harness();
    const s = createSession(focused({ modules: ['preflop'], nodes: ['pf_rfi'], positions: ['BTN'], groups: ['suited_aces'] }), h.deps);
    let last = '';
    for (let i = 0; i < 25; i++) {
      const p = (await s.next())!;
      expect(p.context.conceptKey).toBe('pf_rfi|BTN|suited_aces');
      const hand = dealtId(p.spot);
      expect(hand).not.toBe(last);
      const fb = await answerSpot(s, p, true);
      last = fb.grade.grade === 'mistake' ? hand : '';
    }
    const decisions = (await eventsOf(h.dbName)).filter((e): e is DecisionEvent => e.kind === 'decision');
    expect(decisions.some((d) => d.grade === 'mistake')).toBe(true);
    expect(decisions.filter((d) => d.variant === 'new').length).toBe(1);
    expect(decisions.filter((d) => d.variant === 'review').length).toBe(24);
    expect(decisions.every((d) => d.mode === 'practice' && d.weight === 0.5)).toBe(true);
  });

  it('remembers what was missed in earlier sessions', async () => {
    const h = harness();
    const options = focused({ modules: ['flop'], nodes: ['flop_cbet'], positions: ['BTN'], boardTypes: ['paired_low'], groups: ['value'] });
    const missed = new Set<string>();
    const first = createSession(options, h.deps);
    while (!missed.size) {
      const p = (await first.next())!;
      if ((await answerSpot(first, p, true)).grade.grade === 'mistake') missed.add(dealtId(p.spot));
    }
    await first.end();
    const second = createSession(options, { ...h.deps, seed: 99 });
    for (let i = 0; i < 10; i++) {
      const p = (await second.next())!;
      expect(missed.has(dealtId(p.spot))).toBe(false);
      await answerSpot(second, p);
    }
  });

  it('stops with nothing to deal when no spot of the kind exists', async () => {
    const h = harness();
    const s = createSession(focused({ modules: ['turn'] }), { ...h.deps, deck: async () => null });
    expect(await s.next()).toBeNull();
    expect(s.status()).toMatchObject({ exhausted: true, nothingToRate: false });
  });
});
