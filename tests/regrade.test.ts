import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { parseCards, type Card } from '../src/core/cards';
import { allEvents, appendEvents, cacheGet, closeDb } from '../src/data/db';
import { createEvent, type DecisionEvent } from '../src/data/events';
import { CURRENT_CONTENT_VERSION, loadRegrader, regradeAll, regradeCacheKey } from '../src/data/regrade';
import { deriveState } from '../src/learn/derive';
import { legalActions } from '../src/strategy/actions';
import { configFor, replay, spotId, srpPreflopHistory } from '../src/strategy/game';
import { confidenceFromGap, freqsFromEvs } from '../src/strategy/grade';
import type { ActionId, Grade, Spot, StrategyResult } from '../src/strategy/types';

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

/** A stand-in strategy: EVs per spot id, counted calls. */
function fakeStrategy(evsBySpot: Map<string, Record<ActionId, number>>) {
  const calls: string[] = [];
  const getStrategy = async (spot: Spot): Promise<StrategyResult> => {
    calls.push(spot.id);
    const evs = evsBySpot.get(spot.id);
    if (!evs) throw new Error('no strategy for spot');
    const list = legalActions(spot)
      .filter((l) => l.id in evs)
      .map((l) => ({ id: l.id, action: l.action, label: l.label, ev: evs[l.id], freq: 0 }));
    const f = freqsFromEvs(
      list.map((a) => a.ev),
      spot.pot,
    );
    list.forEach((a, i) => (a.freq = f[i]));
    list.sort((a, b) => b.ev - a.ev);
    return {
      spotId: spot.id,
      node: spot.node,
      actions: list,
      bestId: list[0].id,
      confidence: confidenceFromGap(list, spot.pot),
      facts: {},
      reasons: [],
      source: 'model-v1',
      contentVersion: CURRENT_CONTENT_VERSION,
    };
  };
  return { getStrategy, calls };
}

describe('regradeAll', () => {
  const ak = spotFor('AsKd');
  const qq = spotFor('QsQd');
  const t9 = spotFor('Td9d');
  const evs = new Map<string, Record<ActionId, number>>([
    // AK: the model now prefers checking by a wide margin; a stored "bet small = best" becomes a mistake.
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
    expect(r.failed.map((f) => f.id)).toEqual(['e2']);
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
    expect(await cacheGet(regradeCacheKey('e0', CURRENT_CONTENT_VERSION), db)).toEqual({ g: { grade: 'mistake', evLoss: 1, bestId: 'check' } });
    const n = calls.length;

    const r2 = await regradeAll({ dbName: db, getStrategy });
    expect(calls.length).toBe(n); // all from the cache, the "option no longer exists" failure included
    expect(r2.changed).toEqual(r1.changed);
    expect(r2.failed).toEqual(r1.failed);

    // A new content version is graded afresh.
    await regradeAll({ dbName: db, getStrategy, contentVersion: 'next' });
    expect(calls.length).toBeGreaterThan(n);
  });

  it('feeds deriveState through a synchronous lookup', async () => {
    const db = freshDb();
    const evts = events();
    await appendEvents(evts, { dbName: db });
    const { getStrategy } = fakeStrategy(evs);
    const { regrade, report } = await loadRegrader({ dbName: db, getStrategy });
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
    expect(await cacheGet(regradeCacheKey(ev.id, CURRENT_CONTENT_VERSION), db)).toBeUndefined();
    broken = false;
    const r2 = await regradeAll({ dbName: db, getStrategy: flaky });
    expect(r2.failed.length).toBe(0);
    expect(r2.changed.map((c) => c.id)).toEqual([ev.id]);
  });

  it('keeps a solver grade when only an estimate is available and retries later', async () => {
    const dbName = freshDb();
    const ev = { ...decision(ak, 'bet:small', 'best', 0, 'bet:small'), source: 'solver' as const };
    const { getStrategy } = fakeStrategy(evs);
    const opts = { dbName, events: [ev], getStrategy };
    const offline = await regradeAll(opts);
    expect(offline.results.has(ev.id)).toBe(false);
    expect(offline.failed).toHaveLength(1);
    const online = await regradeAll({ ...opts, getStrategy: async spot => ({ ...await getStrategy(spot), source: 'solver' }) });
    expect(online.results.get(ev.id)?.grade).toBe('mistake');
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
