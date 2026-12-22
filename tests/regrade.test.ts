import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { parseCards, type Card } from '../src/core/cards';
import { allEvents, appendEvents, closeDb, openDb } from '../src/data/db';
import { createEvent, type DecisionEvent } from '../src/data/events';
import { buildExport, CSV_COLUMNS, exportData } from '../src/data/export';
import { CURRENT_CONTENT_VERSION, regradeAll, regradeCacheKey, storedRegrades } from '../src/data/regrade';
import { deriveState } from '../src/learn/derive';
import { configFor, replay, spotId, srpPreflopHistory } from '../src/strategy/game';
import { UnsolvedSpotError } from '../src/strategy/errors';
import type { ActionId, Grade, Spot, StrategyResult } from '../src/strategy/types';
import { answerWith } from './helpers/fake-solver';

let seq = 0;
const opened: string[] = [];
function freshDb(): string {
  const name = `regrade-db-${seq++}`;
  opened.push(name);
  return name;
}
afterEach(async () => {
  while (opened.length) await closeDb(opened.pop());
});

const cfg = configFor(30);
const csvColumn = (name: (typeof CSV_COLUMNS)[number]): number => CSV_COLUMNS.indexOf(name);

function spotFor(hole: string, board = 'Ah7c2d'): Spot {
  const history = [...srpPreflopHistory(cfg, 'BTN'), { street: 'flop' as const, seat: 'BB' as const, action: { kind: 'check' as const } }];
  const st = replay(cfg, history);
  const base: Omit<Spot, 'id'> = {
    node: 'flop_cbet',
    depth: 30,
    opener: 'BTN',
    defender: 'BB',
    hero: 'BTN',
    heroCards: parseCards(hole) as [Card, Card],
    board: parseCards(board),
    history,
    pot: st.pot,
    stacks: { BTN: st.stacks.BTN, BB: st.stacks.BB },
    toCall: 0,
  };
  return { ...base, id: spotId(base) };
}

let idSeq = 0;
function decision(spot: Spot, chosen: ActionId, grade: Grade, evLoss: number, bestId: ActionId, contentVersion = 'old', t = 1000 + idSeq): DecisionEvent {
  return createEvent(
    {
      kind: 'decision',
      spot,
      conceptKey: 'BTNvBB|flop_cbet|ace_high_rainbow|value',
      dims: { module: 'flop', node: 'flop_cbet', position: 'BTN', matchup: 'BTNvBB', boardType: 'ace_high_rainbow', handGroup: 'value' },
      chosen,
      grade,
      evLoss,
      bestId,
      confidence: 'standard',
      answerMs: 2000,
      mode: 'rated',
      variant: 'rated',
      weight: 1,
      guided: false,
    },
    { device: 'd', sessionId: 's', contentVersion },
    t,
    `e${idSeq++}`,
  ) as DecisionEvent;
}

/** The stored re-grade of one event. */
const cached = async (id: string, db: string): Promise<unknown> => (await (await openDb(db)).get('cache', regradeCacheKey(id, CURRENT_CONTENT_VERSION)))?.value;

/** A stand-in strategy: EVs per spot id, counted calls. */
function fakeStrategy(evsBySpot: Map<string, Record<ActionId, number>>) {
  const calls: string[] = [];
  const getStrategy = async (spot: Spot): Promise<StrategyResult> => {
    calls.push(spot.id);
    const evs = evsBySpot.get(spot.id);
    if (!evs) throw new Error('no strategy for spot');
    const answer = answerWith(spot, evs);
    return { ...answer, actions: answer.actions.filter((a) => a.id in evs), contentVersion: CURRENT_CONTENT_VERSION };
  };
  return { getStrategy, calls };
}

describe('regradeAll', () => {
  const ak = spotFor('AsKd');
  const qq = spotFor('QsQd');
  const t9 = spotFor('Td9d');
  const evs = new Map<string, Record<ActionId, number>>([
    // AK: the answer now prefers checking by a wide margin; a stored "bet small = best" becomes a mistake.
    [ak.id, { check: 4.0, 'bet:small': 3.0, 'bet:medium': 2.9, 'bet:large': 2.5 }],
    // QQ: unchanged answer.
    [qq.id, { check: 2.0, 'bet:small': 2.6, 'bet:medium': 2.4, 'bet:large': 2.0 }],
    // T9: only check is offered now (the chosen size disappeared).
    [t9.id, { check: 1.0 }],
  ]);

  function events() {
    idSeq = 0;
    return [
      decision(ak, 'bet:small', 'best', 0, 'bet:small'),
      decision(qq, 'bet:small', 'best', 0, 'bet:small'),
      decision(t9, 'bet:large', 'mistake', 0.7, 'check'),
      decision(ak, 'bet:small', 'best', 0, 'bet:small', CURRENT_CONTENT_VERSION), // already current
      decision(ak, 'bet:small', 'best', 0, 'bet:small'), // exact repeat of the first spot
    ];
  }

  it('re-grades old decisions and lists what changed', async () => {
    const { getStrategy, calls } = fakeStrategy(evs);
    const r = await regradeAll({ events: events(), getStrategy, useCache: false });
    expect(r.contentVersion).toBe(CURRENT_CONTENT_VERSION);
    expect(r.checked).toBe(3);
    expect(r.changed).toEqual([
      { id: 'e0', spotId: ak.id, before: { grade: 'best', evLoss: 0, bestId: 'bet:small' }, after: { grade: 'mistake', evLoss: 1, bestId: 'check' } },
      { id: 'e4', spotId: ak.id, before: { grade: 'best', evLoss: 0, bestId: 'bet:small' }, after: { grade: 'mistake', evLoss: 1, bestId: 'check' } },
    ]);
    // The chosen size no longer exists: final, the original grade stands.
    expect(r.kept).toBe(1);
    expect(r.failed).toEqual([]);
    expect(r.results.has('e1')).toBe(true);
    expect(r.results.has('e3')).toBe(false);
    // The repeated spot was computed once.
    expect(calls.filter((c) => c === ak.id).length).toBe(1);
  });

  it('re-grades everything when forced', async () => {
    const { getStrategy } = fakeStrategy(evs);
    const r = await regradeAll({ events: events(), getStrategy, useCache: false, force: true });
    expect(r.checked).toBe(4);
    expect(r.changed.map((c) => c.id)).toEqual(['e0', 'e3', 'e4']);
  });

  it('never modifies stored events and caches results per event and version', async () => {
    const db = freshDb();
    const evts = events();
    await appendEvents(evts, { dbName: db });
    const before = JSON.stringify(await allEvents(db));
    const { getStrategy, calls } = fakeStrategy(evs);
    const r1 = await regradeAll({ dbName: db, getStrategy });
    expect(r1.changed.length).toBe(2);
    expect(JSON.stringify(await allEvents(db))).toBe(before);
    expect(await cached('e0', db)).toEqual({ g: { grade: 'mistake', evLoss: 1, bestId: 'check' } });
    const n = calls.length;

    const r2 = await regradeAll({ dbName: db, getStrategy });
    expect(calls.length).toBe(n); // all from the cache, the "option no longer exists" failure included
    expect(r2.changed).toEqual(r1.changed);
    expect(r2.kept).toBe(r1.kept);

    // A new content version is graded afresh.
    await regradeAll({ dbName: db, getStrategy, contentVersion: 'next' });
    expect(calls.length).toBeGreaterThan(n);
  });

  it('feeds deriveState through a synchronous lookup', async () => {
    const db = freshDb();
    const evts = events();
    await appendEvents(evts, { dbName: db });
    const { getStrategy } = fakeStrategy(evs);
    const report = await regradeAll({ dbName: db, getStrategy });
    const { regrade } = await storedRegrades(evts, db);
    const plain = deriveState(evts);
    const derived = deriveState(evts, { regrade });
    expect(derived.regraded.map((r) => r.id).sort()).toEqual(report.changed.map((c) => c.id).sort());
    expect(derived.evLoss.total.mistake).toBe(plain.evLoss.total.mistake + 2);
    expect(derived.evLoss.total.evLoss).toBeCloseTo(plain.evLoss.total.evLoss + 2, 9);
    // The decision that could not be re-graded keeps its stored grade.
    expect(derived.decisions.find((d) => d.id === 'e2')!.grade).toBe('mistake');
    expect(derived.decisions.find((d) => d.id === 'e2')!.evLoss).toBe(0.7);
  });

  it('does not cache a strategy that failed to run, so the next run retries', async () => {
    const db = freshDb();
    idSeq = 0;
    const ev = decision(ak, 'bet:small', 'best', 0, 'bet:small');
    await appendEvents([ev], { dbName: db });
    let broken = true;
    const { getStrategy: good } = fakeStrategy(evs);
    const flaky = async (spot: Spot) => {
      if (broken) throw new Error('Failed to fetch dynamically imported module');
      return good(spot);
    };
    const r1 = await regradeAll({ dbName: db, getStrategy: flaky });
    expect(r1.failed.length).toBe(1);
    expect(await cached(ev.id, db)).toBeUndefined();
    broken = false;
    const r2 = await regradeAll({ dbName: db, getStrategy: flaky });
    expect(r2.failed.length).toBe(0);
    expect(r2.changed.map((c) => c.id)).toEqual([ev.id]);
  });

  it('stores an unsolved spot as final and keeps the original grade', async () => {
    const db = freshDb();
    idSeq = 0;
    const ev = decision(ak, 'bet:small', 'best', 0, 'bet:small');
    await appendEvents([ev], { dbName: db });
    const calls: string[] = [];
    const unsolved = async (spot: Spot): Promise<StrategyResult> => {
      calls.push(spot.id);
      throw new UnsolvedSpotError();
    };
    const r1 = await regradeAll({ dbName: db, getStrategy: unsolved });
    expect(r1.kept).toBe(1);
    expect(r1.failed).toEqual([]);
    expect(r1.results.size).toBe(0);
    const stored = await storedRegrades([ev], db);
    expect(stored.outstanding).toBe(0);
    expect(stored.kept).toBe(1);
    expect(stored.regrade(ev)).toBeNull();
    expect(deriveState([ev], { regrade: stored.regrade }).decisions[0].grade).toBe('best');
    await regradeAll({ dbName: db, getStrategy: unsolved });
    expect(calls).toHaveLength(1);
  });

  it('retries a network error on the next run', async () => {
    const db = freshDb();
    idSeq = 0;
    const ev = decision(ak, 'bet:small', 'best', 0, 'bet:small');
    await appendEvents([ev], { dbName: db });
    const { getStrategy } = fakeStrategy(evs);
    const r1 = await regradeAll({
      dbName: db,
      getStrategy: async () => {
        throw new TypeError('Failed to fetch');
      },
    });
    expect(r1.failed).toHaveLength(1);
    expect(r1.kept).toBe(0);
    expect((await storedRegrades([ev], db)).outstanding).toBe(1);
    const r2 = await regradeAll({ dbName: db, getStrategy });
    expect(r2.failed).toHaveLength(0);
    expect((await storedRegrades([ev], db)).outstanding).toBe(0);
  });

  it('keeps results across a reload without running the strategy', async () => {
    const db = freshDb();
    const evts = events();
    await appendEvents(evts, { dbName: db });
    const { getStrategy, calls } = fakeStrategy(evs);
    await regradeAll({ dbName: db, getStrategy });
    const n = calls.length;
    await closeDb(db); // a new page load opens the db again
    const stored = await storedRegrades(await allEvents(db), db);
    expect(calls.length).toBe(n);
    expect(stored.outstanding).toBe(0);
    expect(stored.decisions).toBe(5);
    expect(stored.changed.map((c) => c.id)).toEqual(['e0', 'e4']);
    expect(stored.kept).toBe(1);
    expect(stored.results.get('e0')).toEqual({ grade: 'mistake', evLoss: 1, bestId: 'check' });
    // Nothing is left to do, so a second run never asks the strategy.
    await regradeAll({ dbName: db, getStrategy });
    expect(calls.length).toBe(n);
  });

  it('counts decisions with no stored result as outstanding', async () => {
    const db = freshDb();
    const evts = events();
    await appendEvents(evts, { dbName: db });
    const stored = await storedRegrades(evts, db);
    expect(stored.outstanding).toBe(4);
    expect(stored.results.size).toBe(0);
  });

  it('gives exports the re-graded values by default', async () => {
    const db = freshDb();
    idSeq = 0;
    const ev = decision(ak, 'bet:small', 'best', 0, 'bet:small');
    await appendEvents([ev], { dbName: db });
    const { getStrategy } = fakeStrategy(evs);
    await regradeAll({ dbName: db, getStrategy });
    const csv = await exportData({ scope: 'all' }, 'csv', { dbName: db });
    const plain = buildExport([ev], { scope: 'all' }, 'csv');
    const row = (text: string) => text.split('\r\n')[1].split(',');
    const gradeCol = csvColumn('grade');
    expect(row(plain.text)[gradeCol]).toBe('best');
    expect(row(csv.text)[gradeCol]).toBe('mistake');
  });

  it('reports progress', async () => {
    const { getStrategy } = fakeStrategy(evs);
    const seen: [number, number][] = [];
    await regradeAll({ events: events(), getStrategy, useCache: false, onProgress: (d, t) => seen.push([d, t]) });
    expect(seen).toEqual([
      [1, 4],
      [2, 4],
      [3, 4],
      [4, 4],
    ]);
  });
});
