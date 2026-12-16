import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  allEvents,
  appendEvent,
  appendEvents,
  cacheDelete,
  cacheGet,
  cachePut,
  closeDb,
  eventCount,
  eventsSince,
  getDeviceId,
  getMeta,
  markSynced,
  openDb,
  setMeta,
  unsyncedEvents,
  unsyncedIds,
} from '../src/data/db';
import { createEvent, mergeEventLists, type PokerEvent } from '../src/data/events';

let dbSeq = 0;
const opened: string[] = [];
/** A fresh database per test. */
function freshDb(): string {
  const name = `test-db-${dbSeq++}`;
  opened.push(name);
  return name;
}

afterEach(async () => {
  for (const n of opened.splice(0)) await closeDb(n);
});

const ctx = { device: 'dev-A', sessionId: 's1', contentVersion: '1' };
const setting = (t: number, id: string, value: unknown = t): PokerEvent =>
  createEvent({ kind: 'setting', key: 'k', value }, ctx, t, id);

describe('IndexedDB store', () => {
  it('creates the stores and index', async () => {
    const name = freshDb();
    const db = await openDb(name);
    expect([...db.objectStoreNames].sort()).toEqual(['cache', 'events', 'meta', 'outbox']);
    expect([...db.transaction('events').store.indexNames]).toEqual(['t']);
    expect(await openDb(name)).toBe(db); // cached connection
  });

  it('appends events, ignores duplicates and non-events, returns sorted', async () => {
    const name = freshDb();
    expect(await appendEvent(setting(30, 'c'), { dbName: name })).toBe(true);
    expect(await appendEvent(setting(30, 'c', 'other'), { dbName: name })).toBe(false);
    const added = await appendEvents([setting(10, 'a'), setting(20, 'b'), setting(10, 'a'), setting(30, 'c'), { junk: true }, null], {
      dbName: name,
    });
    expect(added).toEqual(['a', 'b']);
    const all = await allEvents(name);
    expect(all.map((e) => e.id)).toEqual(['a', 'b', 'c']);
    expect((all[2] as { value: unknown }).value).toBe(30); // first write kept, never overwritten
    expect(await eventCount(name)).toBe(3);
    expect(await appendEvents([], { dbName: name })).toEqual([]);
  });

  it('keeps events from a newer schema so they survive sync', async () => {
    const name = freshDb();
    const future = { ...setting(5, 'f'), kind: 'river_drill', schemaVersion: 2, extra: [1, 2] };
    expect(await appendEvents([future], { dbName: name })).toEqual(['f']);
    expect((await allEvents(name))[0]).toEqual(future);
  });

  it('eventsSince is inclusive of t', async () => {
    const name = freshDb();
    await appendEvents([setting(10, 'a'), setting(20, 'b'), setting(20, 'b2'), setting(30, 'c')], { dbName: name });
    expect((await eventsSince(20, name)).map((e) => e.id)).toEqual(['b', 'b2', 'c']);
    expect((await eventsSince(31, name)).length).toBe(0);
  });

  it('tracks unsynced local events; remote events never enter the outbox', async () => {
    const name = freshDb();
    await appendEvents([setting(1, 'l1'), setting(2, 'l2')], { dbName: name });
    await appendEvents([setting(3, 'r1')], { dbName: name, fromRemote: true });
    expect((await unsyncedIds(name)).sort()).toEqual(['l1', 'l2']);
    expect((await unsyncedEvents(name)).map((e) => e.id)).toEqual(['l1', 'l2']);
    await markSynced(['l1'], name);
    expect(await unsyncedIds(name)).toEqual(['l2']);
    // A duplicate arriving locally does not re-queue an already pushed event.
    await appendEvents([setting(1, 'l1')], { dbName: name });
    expect(await unsyncedIds(name)).toEqual(['l2']);
    await markSynced([], name);
    await markSynced(['l2', 'unknown'], name);
    expect(await unsyncedIds(name)).toEqual([]);
  });

  it('merging two device logs through the store gives the union', async () => {
    const a = freshDb();
    const b = freshDb();
    const logA = [setting(1, 'a1'), setting(3, 'a2'), setting(5, 'shared')];
    const logB = [setting(2, 'b1'), setting(5, 'shared'), setting(6, 'b2')];
    await appendEvents(logA, { dbName: a });
    await appendEvents(logB, { dbName: b });
    // Each device pulls the other's events.
    await appendEvents(await allEvents(b), { dbName: a, fromRemote: true });
    await appendEvents(await allEvents(a), { dbName: b, fromRemote: true });
    const ids = mergeEventLists(logA, logB).map((e) => e.id);
    expect((await allEvents(a)).map((e) => e.id)).toEqual(ids);
    expect((await allEvents(b)).map((e) => e.id)).toEqual(ids);
  });

  it('meta and cache are key-value stores', async () => {
    const name = freshDb();
    expect(await getMeta('cursor', name)).toBeUndefined();
    await setMeta('cursor', { t: 123, id: 'x' }, name);
    expect(await getMeta('cursor', name)).toEqual({ t: 123, id: 'x' });
    await cachePut('flop:AsKd2c', { eq: [0.55, 0.45] }, name);
    expect(await cacheGet('flop:AsKd2c', name)).toEqual({ eq: [0.55, 0.45] });
    await cacheDelete('flop:AsKd2c', name);
    expect(await cacheGet('flop:AsKd2c', name)).toBeUndefined();
  });

  it('creates the device id once and persists it, even under concurrent calls', async () => {
    const name = freshDb();
    const ids = await Promise.all([getDeviceId(name), getDeviceId(name), getDeviceId(name)]);
    expect(new Set(ids).size).toBe(1);
    expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/);
    await closeDb(name);
    expect(await getDeviceId(name)).toBe(ids[0]);
    expect(await getMeta('deviceId', name)).toBe(ids[0]);
  });

  it('stores a large batch in one go', async () => {
    const name = freshDb();
    const batch: PokerEvent[] = [];
    for (let i = 0; i < 5000; i++) batch.push(setting(i, `e${String(i).padStart(5, '0')}`));
    const t0 = performance.now();
    expect((await appendEvents(batch, { dbName: name })).length).toBe(5000);
    const all = await allEvents(name);
    const ms = performance.now() - t0;
    console.log(`appendEvents + allEvents, 5,000 events (fake-indexeddb): ${ms.toFixed(0)} ms`);
    expect(all.length).toBe(5000);
  });
});
