/**
 * IndexedDB store for the event log (via idb).
 *
 * Database 'poker-trainer', version 1:
 * - events: the append-only log, keyPath 'id', index 't'. Events are never modified or deleted.
 * - outbox: ids of local events not yet pushed to sync, keyPath 'id' ({ id } records only).
 *   An event and its outbox entry are written in the same transaction. Events that arrive from
 *   sync are stored with `fromRemote: true` and never enter the outbox (and leave it, if a local
 *   copy was still waiting to be pushed). A separate store keeps
 *   the event records exactly as written (no sync flag mixed into them) and makes "what is left
 *   to push" a cheap key scan.
 * - meta: small key-value records ({ key, value }): deviceId, sync cursors, etc.
 * - cache: derived data worth keeping between visits (e.g. flop facts), records { key, value }.
 */
import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import { isEventLike, sortEvents, type EventBase, type PokerEvent } from './events';

export const DB_NAME = 'poker-trainer';
export const DB_VERSION = 1;

/** Stored events: known events, or events written by a newer app version (kept for sync). */
export type StoredEvent = PokerEvent | (EventBase & { kind: string; [k: string]: unknown });

interface KeyValue {
  key: string;
  value: unknown;
}

interface TrainerDB extends DBSchema {
  events: { key: string; value: StoredEvent; indexes: { t: number } };
  outbox: { key: string; value: { id: string } };
  meta: { key: string; value: KeyValue };
  cache: { key: string; value: KeyValue };
}

export type Db = IDBPDatabase<TrainerDB>;

const connections = new Map<string, Promise<Db>>();

/** Opens (once per name) the database. Tests pass their own name to get a fresh database. */
export function openDb(name: string = DB_NAME): Promise<Db> {
  let p = connections.get(name);
  if (!p) {
    p = openDB<TrainerDB>(name, DB_VERSION, {
      upgrade(db, oldVersion) {
        if (oldVersion < 1) {
          const events = db.createObjectStore('events', { keyPath: 'id' });
          events.createIndex('t', 't');
          db.createObjectStore('outbox', { keyPath: 'id' });
          db.createObjectStore('meta', { keyPath: 'key' });
          db.createObjectStore('cache', { keyPath: 'key' });
        }
      },
      blocking() {
        // Another tab wants to upgrade: close so it can proceed. The next call reopens.
        connections.delete(name);
        void p?.then((db) => db.close());
      },
      terminated() {
        // The browser closed the connection abnormally (Safari can do this to a backgrounded PWA).
        // Drop the dead connection so the next call reopens instead of failing until a reload.
        if (connections.get(name) === p) connections.delete(name);
      },
    });
    p.catch(() => connections.delete(name));
    connections.set(name, p);
  }
  return p;
}

/** Closes a cached connection (tests, or before deleting the database). */
export async function closeDb(name: string = DB_NAME): Promise<void> {
  const p = connections.get(name);
  connections.delete(name);
  if (p) (await p).close();
}

export interface AppendOptions {
  /**
   * True for events pulled from the sync server: stored, but not queued for upload, and an
   * already-stored copy is taken off the outbox. Not for importing files (those must still be pushed).
   */
  fromRemote?: boolean;
  dbName?: string;
}

/**
 * Stores events, ignoring ids already present and records that are not events. All writes happen
 * in one transaction. Returns the ids that were actually added.
 */
export async function appendEvents(events: readonly unknown[], opts: AppendOptions = {}): Promise<string[]> {
  const candidates = events.filter(isEventLike) as StoredEvent[];
  if (candidates.length === 0) return [];
  const db = await openDb(opts.dbName);
  const tx = db.transaction(['events', 'outbox'], 'readwrite');
  const store = tx.objectStore('events');
  const outbox = tx.objectStore('outbox');
  const existing = await Promise.all(candidates.map((e) => store.getKey(e.id)));
  const added: string[] = [];
  const inBatch = new Set<string>();
  const writes: Promise<unknown>[] = [];
  candidates.forEach((e, i) => {
    if (inBatch.has(e.id)) return;
    if (existing[i] !== undefined) {
      // A local event coming back from the server is on the server: it no longer needs pushing
      // (covers a push that succeeded but was never marked synced).
      if (opts.fromRemote) writes.push(outbox.delete(e.id));
      return;
    }
    inBatch.add(e.id);
    added.push(e.id);
    writes.push(store.put(e));
    if (!opts.fromRemote) writes.push(outbox.put({ id: e.id }));
  });
  await Promise.all(writes);
  await tx.done;
  return added;
}

/** Stores one event; returns false if its id was already stored. */
export async function appendEvent(event: PokerEvent, opts: AppendOptions = {}): Promise<boolean> {
  return (await appendEvents([event], opts)).length === 1;
}

/** Every stored event, sorted by (t, id). */
export async function allEvents(dbName?: string): Promise<StoredEvent[]> {
  const db = await openDb(dbName);
  return sortEvents(await db.getAll('events'));
}

/** Events with t >= `t` (inclusive, so equal timestamps are never missed), sorted by (t, id). */
export async function eventsSince(t: number, dbName?: string): Promise<StoredEvent[]> {
  const db = await openDb(dbName);
  return sortEvents(await db.getAllFromIndex('events', 't', IDBKeyRange.lowerBound(t)));
}

export async function eventCount(dbName?: string): Promise<number> {
  const db = await openDb(dbName);
  return db.count('events');
}

// --- Sync outbox -------------------------------------------------------------------------------

/** Ids of local events not yet pushed. */
export async function unsyncedIds(dbName?: string): Promise<string[]> {
  const db = await openDb(dbName);
  return db.getAllKeys('outbox');
}

/** Local events not yet pushed, sorted by (t, id). */
export async function unsyncedEvents(dbName?: string): Promise<StoredEvent[]> {
  const db = await openDb(dbName);
  const tx = db.transaction(['outbox', 'events'], 'readonly');
  const ids = await tx.objectStore('outbox').getAllKeys();
  const events = await Promise.all(ids.map((id) => tx.objectStore('events').get(id)));
  await tx.done;
  return sortEvents(events.filter((e): e is StoredEvent => e !== undefined));
}

/** Removes pushed events from the outbox. */
export async function markSynced(ids: readonly string[], dbName?: string): Promise<void> {
  if (ids.length === 0) return;
  const db = await openDb(dbName);
  const tx = db.transaction('outbox', 'readwrite');
  await Promise.all([...ids.map((id) => tx.store.delete(id)), tx.done]);
}

// --- Meta and cache ----------------------------------------------------------------------------

export async function getMeta<T = unknown>(key: string, dbName?: string): Promise<T | undefined> {
  const db = await openDb(dbName);
  return (await db.get('meta', key))?.value as T | undefined;
}

export async function setMeta(key: string, value: unknown, dbName?: string): Promise<void> {
  const db = await openDb(dbName);
  await db.put('meta', { key, value });
}

export async function cacheGet<T = unknown>(key: string, dbName?: string): Promise<T | undefined> {
  const db = await openDb(dbName);
  return (await db.get('cache', key))?.value as T | undefined;
}

export async function cachePut(key: string, value: unknown, dbName?: string): Promise<void> {
  const db = await openDb(dbName);
  await db.put('cache', { key, value });
}

export async function cacheDelete(key: string, dbName?: string): Promise<void> {
  const db = await openDb(dbName);
  await db.delete('cache', key);
}

/** This device's id: created once (random UUID) and persisted. Read and create share one transaction. */
export async function getDeviceId(dbName?: string): Promise<string> {
  const db = await openDb(dbName);
  const tx = db.transaction('meta', 'readwrite');
  const existing = await tx.store.get('deviceId');
  let id = existing?.value;
  if (typeof id !== 'string' || id.length === 0) {
    id = crypto.randomUUID();
    await tx.store.put({ key: 'deviceId', value: id });
  }
  await tx.done;
  return id as string;
}
