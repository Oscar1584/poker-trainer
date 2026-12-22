import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { allEvents, appendEvents, closeDb, getMeta, unsyncedIds } from '../src/data/db';
import { createEvent, type PokerEvent } from '../src/data/events';
import {
  backoffMs,
  compareCursor,
  cursorKey,
  dayDocId,
  pullRemote,
  pushOutbox,
  syncAvailable,
  syncErrorMessage,
  syncOnce,
  utcDay,
  type DayDocPayload,
  type RemoteLogDoc,
  type SyncCursor,
  type SyncRemote,
} from '../src/data/sync';
import { firebaseConfig } from '../src/data/firebase-config';

let seq = 0;
const opened: string[] = [];
function freshDb(): string {
  const name = `sync-db-${seq++}`;
  opened.push(name);
  return name;
}

afterEach(async () => {
  while (opened.length) await closeDb(opened.pop());
});

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 16, 10, 0, 0);

/**
 * In-memory Firestore stand-in. Its server clock is its own counter (never a device clock), it
 * merges map entries like setDoc(..., { merge: true }) and answers queries in (updatedAt, id)
 * order strictly after the cursor, like orderBy(updatedAt), orderBy(documentId()), startAfter().
 */
class FakeRemote implements SyncRemote {
  docs = new Map<string, { device: string; day: string; events: Record<string, string>; count: number; updatedAt: { seconds: number; nanos: number } }>();
  clock = 1_000_000;
  writes = 0;
  reads = 0;
  queries = 0;
  /** Fail the n-th upcoming write (1 = next one). */
  failOnWrite = 0;
  /** When set, every write in one "batch" gets the same server time (tests equal timestamps). */
  frozenTime: number | null = null;

  private key = (uid: string, docId: string) => `${uid}/${docId}`;

  async writeDayDoc(uid: string, docId: string, p: DayDocPayload): Promise<void> {
    if (this.failOnWrite > 0 && --this.failOnWrite === 0) throw Object.assign(new Error('unavailable'), { code: 'unavailable' });
    this.writes++;
    const k = this.key(uid, docId);
    const prev = this.docs.get(k);
    const seconds = this.frozenTime ?? ++this.clock;
    this.docs.set(k, {
      device: p.device,
      day: p.day,
      events: { ...(prev?.events ?? {}), ...p.events },
      count: p.count,
      updatedAt: { seconds, nanos: 0 },
    });
  }

  async deleteAllLogs(uid: string): Promise<number> {
    let n = 0;
    for (const k of [...this.docs.keys()]) {
      if (k.startsWith(uid + '/')) {
        this.docs.delete(k);
        n++;
      }
    }
    return n;
  }

  async queryLogsSince(uid: string, cursor: SyncCursor | null, limit: number): Promise<RemoteLogDoc[]> {
    this.queries++;
    const all: RemoteLogDoc[] = [];
    for (const [k, d] of this.docs) {
      if (!k.startsWith(uid + '/')) continue;
      all.push({ id: k.slice(uid.length + 1), device: d.device, day: d.day, events: { ...d.events }, updatedAt: { ...d.updatedAt } });
    }
    const asCursor = (d: RemoteLogDoc): SyncCursor => ({ ...d.updatedAt, docId: d.id });
    all.sort((a, b) => compareCursor(asCursor(a), asCursor(b)));
    const out = all.filter((d) => !cursor || compareCursor(asCursor(d), cursor) > 0).slice(0, limit);
    this.reads += Math.max(1, out.length);
    return out;
  }
}

let idSeq = 0;
function decision(device: string, t: number, sessionId = 's1'): PokerEvent {
  const id = `ev-${device}-${idSeq++}`;
  return createEvent(
    {
      kind: 'decision',
      spot: {
        id: 'spot-x',
        node: 'flop_cbet',
        depth: 30,
        opener: 'BTN',
        defender: 'BB',
        hero: 'BTN',
        heroCards: [51, 46],
        board: [48, 20, 1],
        history: [],
        pot: 5.9,
        stacks: { BTN: 27.8, BB: 26.8 },
        toCall: 0,
      },
      conceptKey: 'BTNvBB|flop_cbet|ace_high_rainbow|value',
      dims: { module: 'flop', node: 'flop_cbet', position: 'BTN', matchup: 'BTNvBB', boardType: 'ace_high_rainbow', handGroup: 'value' },
      chosen: 'bet:small',
      grade: 'best',
      evLoss: 0,
      bestId: 'bet:small',
      confidence: 'standard',
      answerMs: 3000,
      mode: 'practice',
      variant: 'new',
      weight: 0.5,
      guided: false,
    },
    { device, sessionId, contentVersion: 'v1' },
    t,
    id,
  );
}

const ids = (evs: readonly { id: string }[]) => evs.map((e) => e.id).sort();

describe('sync helpers', () => {
  it('files events under their UTC day', () => {
    expect(utcDay(Date.UTC(2026, 11, 16, 23, 59, 59))).toBe('2026-12-16');
    expect(utcDay(Date.UTC(2026, 11, 17, 0, 0, 0))).toBe('2026-12-17');
    expect(utcDay(Date.UTC(2026, 0, 5))).toBe('2026-01-05');
    expect(utcDay(Number.MAX_SAFE_INTEGER)).toBe('1970-01-01');
  });

  it('builds document ids', () => {
    expect(dayDocId('2026-12-16', 'dev-a')).toBe('2026-12-16_dev-a');
    expect(dayDocId('2026-12-16', 'dev-a', 2)).toBe('2026-12-16_dev-a_2');
  });

  it('preserves UUIDs and multi-digit part numbers in sync paths', () => {
    const device = crypto.randomUUID();
    expect(dayDocId('2026-12-16', device, 37)).toBe(`2026-12-16_${device}_37`);
  });

  it('orders cursors by time then id', () => {
    expect(compareCursor({ seconds: 1, nanos: 5, docId: 'b' }, { seconds: 2, nanos: 0, docId: 'a' })).toBeLessThan(0);
    expect(compareCursor({ seconds: 2, nanos: 1, docId: 'a' }, { seconds: 2, nanos: 0, docId: 'z' })).toBeGreaterThan(0);
    expect(compareCursor({ seconds: 2, nanos: 0, docId: 'a' }, { seconds: 2, nanos: 0, docId: 'b' })).toBeLessThan(0);
  });

  it('backs off exponentially with a cap', () => {
    expect(backoffMs(0)).toBe(0);
    expect(backoffMs(1)).toBe(30_000);
    expect(backoffMs(2)).toBe(60_000);
    expect(backoffMs(3)).toBe(120_000);
    expect(backoffMs(20)).toBe(30 * 60_000);
  });

  it('turns error codes into readable messages', () => {
    expect(syncErrorMessage({ code: 'auth/invalid-credential' })).toBe('Wrong email or password.');
    expect(syncErrorMessage({ code: 'permission-denied' })).toMatch(/refused/);
    expect(syncErrorMessage(new Error('boom'))).toBe('boom');
  });

  it('has friendly text for account creation and limits', () => {
    const msg = (code: string) => syncErrorMessage({ code });
    expect(msg('auth/email-already-in-use')).toMatch(/already exists/);
    expect(msg('auth/weak-password')).toMatch(/8 characters/);
    expect(msg('auth/invalid-email')).toMatch(/email address/);
    expect(msg('auth/wrong-password')).toBe('Wrong email or password.');
    expect(msg('auth/too-many-requests')).toMatch(/Too many/);
    expect(msg('auth/operation-not-allowed')).toMatch(/turned off/);
    expect(msg('auth/admin-restricted-operation')).toBe(msg('auth/operation-not-allowed'));
    expect(msg('resource-exhausted')).toMatch(/quota/);
  });

  it('is available only with both a Firebase config and IndexedDB', () => {
    expect(syncAvailable()).toBe(firebaseConfig !== null && typeof indexedDB !== 'undefined');
  });
});

describe('sync engine', () => {
  it('two offline devices both end with the union of their events', async () => {
    const remote = new FakeRemote();
    const a = freshDb();
    const b = freshDb();
    const evA = [decision('A', T0), decision('A', T0 + 1000), decision('A', T0 + DAY)];
    const evB = [decision('B', T0 + 500), decision('B', T0 + 2 * DAY)];
    await appendEvents(evA, { dbName: a });
    await appendEvents(evB, { dbName: b });

    const ra1 = await syncOnce({ remote, uid: 'u1', dbName: a });
    expect(ra1.pushed).toBe(3);
    expect(ra1.pulled).toBe(0); // only its own events came back
    const rb1 = await syncOnce({ remote, uid: 'u1', dbName: b });
    expect(rb1).toEqual({ pushed: 2, pulled: 3 });
    const ra2 = await syncOnce({ remote, uid: 'u1', dbName: a });
    expect(ra2).toEqual({ pushed: 0, pulled: 2 });

    const want = ids([...evA, ...evB]);
    expect(ids(await allEvents(a))).toEqual(want);
    expect(ids(await allEvents(b))).toEqual(want);
    expect(await unsyncedIds(a)).toEqual([]);
    expect(await unsyncedIds(b)).toEqual([]);
    // One document per device per day: A wrote two days, B two days.
    expect([...remote.docs.keys()].length).toBe(4);
    // Pulled events are stored exactly as written.
    const fromB = (await allEvents(a)).find((e) => e.id === evB[0].id);
    expect(fromB).toEqual(evB[0]);
  });

  it('repeated syncs are idempotent and cheap', async () => {
    const remote = new FakeRemote();
    const a = freshDb();
    await appendEvents([decision('A', T0), decision('A', T0 + 1)], { dbName: a });
    await syncOnce({ remote, uid: 'u1', dbName: a });
    const writes = remote.writes;
    const docs = JSON.stringify([...remote.docs]);
    for (let i = 0; i < 3; i++) expect(await syncOnce({ remote, uid: 'u1', dbName: a })).toEqual({ pushed: 0, pulled: 0 });
    expect(remote.writes).toBe(writes);
    expect(JSON.stringify([...remote.docs])).toBe(docs);
    expect((await allEvents(a)).length).toBe(2);
  });

  it('a later event merges into the same day document without losing earlier ones', async () => {
    const remote = new FakeRemote();
    const a = freshDb();
    await appendEvents([decision('A', T0)], { dbName: a });
    await syncOnce({ remote, uid: 'u1', dbName: a });
    await appendEvents([decision('A', T0 + 60_000)], { dbName: a });
    await syncOnce({ remote, uid: 'u1', dbName: a });
    expect(remote.docs.size).toBe(1);
    const doc = [...remote.docs.values()][0];
    expect(Object.keys(doc.events).length).toBe(2);
    expect(doc.count).toBe(2);
    expect(doc.day).toBe('2026-12-16');
  });

  it('advances the cursor to the newest document seen and only reads newer documents', async () => {
    const remote = new FakeRemote();
    const a = freshDb();
    const b = freshDb();
    await appendEvents([decision('A', T0)], { dbName: a });
    await syncOnce({ remote, uid: 'u1', dbName: a });
    await syncOnce({ remote, uid: 'u1', dbName: b });
    const c1 = await getMeta<SyncCursor>(cursorKey('u1'), b);
    expect(c1).toBeDefined();
    expect(c1!.seconds).toBe(remote.clock);

    await appendEvents([decision('A', T0 + 5000)], { dbName: a });
    await syncOnce({ remote, uid: 'u1', dbName: a });
    const readsBefore = remote.reads;
    expect((await pullRemote({ remote, uid: 'u1', dbName: b })).valueOf()).toBe(1);
    expect(remote.reads - readsBefore).toBe(1); // just the one updated document
    const c2 = await getMeta<SyncCursor>(cursorKey('u1'), b);
    expect(compareCursor(c2!, c1!)).toBeGreaterThan(0);
  });

  it('pages through many documents, including documents sharing one server timestamp', async () => {
    const remote = new FakeRemote();
    remote.frozenTime = 42; // every write lands at the same server time
    const a = freshDb();
    const b = freshDb();
    const evs = Array.from({ length: 23 }, (_, i) => decision('A', T0 + i * DAY));
    await appendEvents(evs, { dbName: a });
    expect(await pushOutbox({ remote, uid: 'u1', dbName: a })).toBe(23);
    expect(remote.docs.size).toBe(23);
    const pulled = await pullRemote({ remote, uid: 'u1', dbName: b, limits: { pageSize: 5 } });
    expect(pulled).toBe(23);
    expect(ids(await allEvents(b))).toEqual(ids(evs));
    expect(remote.queries).toBe(5); // 5+5+5+5+3, the short page ends it
  });

  it('a device clock one day wrong still syncs everything (server-time cursor)', async () => {
    const remote = new FakeRemote();
    const a = freshDb();
    const b = freshDb();
    // B's clock runs a day behind: its events carry times a day in the past.
    const first = decision('A', T0);
    await appendEvents([first], { dbName: a });
    await syncOnce({ remote, uid: 'u1', dbName: a });
    await syncOnce({ remote, uid: 'u1', dbName: b }); // B's cursor now sits after A's document
    const late = [decision('B', T0 - DAY), decision('B', T0 - DAY + 10)];
    await appendEvents(late, { dbName: b });
    await syncOnce({ remote, uid: 'u1', dbName: b });
    // A's clock runs a day ahead for its next events.
    const early = decision('A', T0 + DAY);
    await appendEvents([early], { dbName: a });
    const r = await syncOnce({ remote, uid: 'u1', dbName: a });
    expect(r).toEqual({ pushed: 1, pulled: 2 });
    await syncOnce({ remote, uid: 'u1', dbName: b });
    const want = ids([first, ...late, early]);
    expect(ids(await allEvents(a))).toEqual(want);
    expect(ids(await allEvents(b))).toEqual(want);
  });

  it('empties the outbox only after successful writes and retries after a failure', async () => {
    const remote = new FakeRemote();
    const a = freshDb();
    const day1 = [decision('A', T0), decision('A', T0 + 1)];
    const day2 = [decision('A', T0 + DAY)];
    const day3 = [decision('A', T0 + 2 * DAY)];
    await appendEvents([...day1, ...day2, ...day3], { dbName: a });

    remote.failOnWrite = 2; // the second document write fails
    await expect(syncOnce({ remote, uid: 'u1', dbName: a })).rejects.toThrow('unavailable');
    // Day 1 was written and left the outbox; days 2 and 3 are still queued.
    expect((await unsyncedIds(a)).sort()).toEqual(ids([...day2, ...day3]));
    expect(remote.docs.size).toBe(1);

    const r = await syncOnce({ remote, uid: 'u1', dbName: a });
    expect(r.pushed).toBe(2);
    expect(await unsyncedIds(a)).toEqual([]);
    expect(remote.docs.size).toBe(3);
  });

  it('a push whose acknowledgement was lost is cleared by the next pull', async () => {
    const remote = new FakeRemote();
    const a = freshDb();
    const ev = decision('A', T0);
    await appendEvents([ev], { dbName: a });
    // Simulate: the write reached the server, but the device never marked it synced.
    await remote.writeDayDoc('u1', dayDocId('2026-12-16', 'whatever'), { device: 'A', day: '2026-12-16', events: { [ev.id]: JSON.stringify(ev) }, count: 1 });
    expect(await unsyncedIds(a)).toEqual([ev.id]);
    await pullRemote({ remote, uid: 'u1', dbName: a });
    expect(await unsyncedIds(a)).toEqual([]);
  });

  it('rolls a full day document over to a new part', async () => {
    const remote = new FakeRemote();
    const a = freshDb();
    const evs = Array.from({ length: 7 }, (_, i) => decision('A', T0 + i));
    await appendEvents(evs.slice(0, 4), { dbName: a });
    await pushOutbox({ remote, uid: 'u1', dbName: a, limits: { partMaxEvents: 3 } });
    await appendEvents(evs.slice(4), { dbName: a });
    await pushOutbox({ remote, uid: 'u1', dbName: a, limits: { partMaxEvents: 3 } });
    const sizes = [...remote.docs.entries()].map(([k, d]) => [k.split('_').length, Object.keys(d.events).length]);
    expect(sizes.map((s) => s[1]).sort()).toEqual([1, 3, 3]);
    expect(remote.docs.size).toBe(3);
    const b = freshDb();
    await pullRemote({ remote, uid: 'u1', dbName: b });
    expect(ids(await allEvents(b))).toEqual(ids(evs));

    // The byte budget rolls over too.
    const r2 = new FakeRemote();
    const c = freshDb();
    await appendEvents(evs, { dbName: c });
    const one = new TextEncoder().encode(JSON.stringify(evs[0])).length + evs[0].id.length + 16;
    await pushOutbox({ remote: r2, uid: 'u1', dbName: c, limits: { partMaxBytes: one * 2 + 10 } });
    expect(r2.docs.size).toBe(4);
  });

  it('moves the whole history to a new account, once', async () => {
    const remote = new FakeRemote();
    const db = freshDb();
    const events = [0, 1, 2].map((i) => decision('dev', T0 + i * DAY));
    await appendEvents(events, { dbName: db });
    expect((await syncOnce({ remote, uid: 'old', dbName: db })).pushed).toBe(3);
    expect((await syncOnce({ remote, uid: 'new', dbName: db })).pushed).toBe(3);
    expect((await syncOnce({ remote, uid: 'new', dbName: db })).pushed).toBe(0);
    const other = freshDb();
    await syncOnce({ remote, uid: 'new', dbName: other });
    expect(await allEvents(other)).toEqual(await allEvents(db));
  });

  it('keeps users apart and skips corrupt entries', async () => {
    const remote = new FakeRemote();
    const a = freshDb();
    await appendEvents([decision('A', T0)], { dbName: a });
    await syncOnce({ remote, uid: 'u1', dbName: a });
    const ev = decision('C', T0);
    await remote.writeDayDoc('u2', '2026-12-16_C', { device: 'C', day: '2026-12-16', events: { x: '{not json', [ev.id]: JSON.stringify(ev), y: '{"id":"no-fields"}' }, count: 3 });
    const b = freshDb();
    expect(await pullRemote({ remote, uid: 'u2', dbName: b })).toBe(1);
    expect(ids(await allEvents(b))).toEqual([ev.id]);
  });
});
