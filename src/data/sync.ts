/**
 * Sync between devices through Firebase (Spark plan, free).
 *
 * Layout: users/{uid}/logs/{yyyy-mm-dd}_{deviceId}[_{part}] holds one device's events for one UTC
 * day (by event time): { device, day, events: { [eventId]: eventJsonString }, updatedAt, count }.
 * - Each device writes only its own documents, with merge writes that add map entries, so two
 *   devices can never overwrite each other and no read-modify-write is needed.
 * - Events are stored as JSON strings: one indexed field per event (Firestore caps index entries
 *   per document) and no trouble with undefined fields or nested arrays.
 * - A day document rolls over to a new part before it nears Firestore's 1 MiB document limit.
 *   The fill of each part is tallied locally (only this device writes it).
 * - Pull reads documents ordered by (updatedAt, document id) after a cursor stored in meta.
 *   updatedAt is the server's timestamp (the rules enforce it), so device clocks never matter.
 *
 * The engine (pushOutbox / pullRemote / syncOnce) talks to an injected SyncRemote, so it is tested
 * without any network. Firebase itself (app, auth, firestore/lite) is loaded with dynamic imports,
 * only when sync is configured and someone is signed in or signing in.
 */
import type { FirebaseOptions } from 'firebase/app';
import type { Auth, UserCredential } from 'firebase/auth';
import type { Firestore, QueryConstraint } from 'firebase/firestore/lite';
import { appendEvents, getDeviceId, getMeta, markSynced, queueAllEvents, setMeta, unsyncedEvents, unsyncedIds, type StoredEvent } from './db';
import { firebaseConfig } from './firebase-config';

// --- Engine ------------------------------------------------------------------------------------

/** A server timestamp in plain numbers (IndexedDB cannot keep Firestore's Timestamp class). */
export interface RemoteTime {
  seconds: number;
  nanos: number;
}

/** Pull position: the last document seen, by (updatedAt, document id). */
export interface SyncCursor extends RemoteTime {
  docId: string;
}

/** What a device writes into one of its day documents (the remote adds updatedAt). */
export interface DayDocPayload {
  device: string;
  day: string;
  /** New entries for the events map: event id -> event JSON. */
  events: Record<string, string>;
  /** Events this device has written into the document so far (approximate after lost acks). */
  count: number;
}

export interface RemoteLogDoc {
  id: string;
  device?: string;
  day?: string;
  /** Event id -> event JSON string (an object is accepted too). */
  events: Record<string, unknown>;
  updatedAt: RemoteTime;
}

export interface SyncRemote {
  /** Merge-writes the payload into users/{uid}/logs/{docId}, stamping updatedAt with server time. */
  writeDayDoc(uid: string, docId: string, payload: DayDocPayload): Promise<void>;
  /** Up to `limit` log documents after `cursor` (all from the start when null), ordered by (updatedAt, id). */
  queryLogsSince(uid: string, cursor: SyncCursor | null, limit: number): Promise<RemoteLogDoc[]>;
  /** Deletes every log document of the account (used only by the reset). Resolves with how many went. */
  deleteAllLogs(uid: string): Promise<number>;
}

export interface SyncLimits {
  /** Documents per pull page. */
  pageSize: number;
  /** Pages per sync; the rest is pulled on the next sync. */
  maxPagesPerSync: number;
  /** Rough byte budget of one day document part (Firestore's hard limit is 1 MiB). */
  partMaxBytes: number;
  /** Events per day document part (the rules allow up to 2500). */
  partMaxEvents: number;
}

export const SYNC_LIMITS: SyncLimits = { pageSize: 50, maxPagesPerSync: 40, partMaxBytes: 600_000, partMaxEvents: 2000 };

export interface SyncEnv {
  remote: SyncRemote;
  uid: string;
  dbName?: string;
  limits?: Partial<SyncLimits>;
}

export interface SyncResult {
  pushed: number;
  pulled: number;
}

const pad2 = (n: number): string => (n < 10 ? `0${n}` : `${n}`);

/** UTC calendar day of an event time, "yyyy-mm-dd". Out-of-range times file under 1970-01-01. */
export function utcDay(t: number): string {
  const d = new Date(t);
  if (!Number.isFinite(d.getTime())) return '1970-01-01';
  const y = d.getUTCFullYear();
  if (y < 1970 || y > 9999) return '1970-01-01';
  return `${y}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

/** Document id of one device's day document part: "2026-12-16_<device>", then "_1", "_2", ... */
export const dayDocId = (day: string, device: string, part = 0): string =>
  part === 0 ? `${day}_${device}` : `${day}_${device}_${part}`;

/** Order on (updatedAt, document id), the order the server returns documents in. */
export function compareCursor(a: SyncCursor, b: SyncCursor): number {
  if (a.seconds !== b.seconds) return a.seconds - b.seconds;
  if (a.nanos !== b.nanos) return a.nanos - b.nanos;
  return a.docId < b.docId ? -1 : a.docId > b.docId ? 1 : 0;
}

export const cursorKey = (uid: string): string => `sync.cursor:${uid}`;
const fillKey = (uid: string): string => `sync.docs:${uid}`;
/** The account the outbox belongs to: an event that left it is stored in that account only. */
const OUTBOX_ACCOUNT = 'sync.account';

/** Fill of the part a device is currently writing for one day. */
interface DayFill {
  part: number;
  n: number;
  bytes: number;
}

const encoder = new TextEncoder();

/**
 * Pushes the outbox: events grouped by UTC day of their time, one merge write per day document
 * part. Events leave the outbox only after the write holding them has succeeded; the first failed
 * write stops the push (the error propagates) and everything not yet written stays queued.
 */
// Immutable events that cannot fit remain available for backup and manual retries.
const oversized = new Set<string>();

export async function pushOutbox(env: SyncEnv): Promise<number> {
  const { remote, uid, dbName } = env;
  const limits = { ...SYNC_LIMITS, ...env.limits };
  const events = await unsyncedEvents(dbName);
  if (events.length === 0) return 0;
  const device = await getDeviceId(dbName);
  const fills = (await getMeta<Record<string, DayFill>>(fillKey(uid), dbName)) ?? {};

  const byDay = new Map<string, StoredEvent[]>();
  for (const e of events) {
    const day = utcDay(e.t);
    let list = byDay.get(day);
    if (!list) byDay.set(day, (list = []));
    list.push(e);
  }

  let pushed = 0;
  for (const day of [...byDay.keys()].sort()) {
    let fill: DayFill = fills[day] ?? { part: 0, n: 0, bytes: 0 };
    let batch: { id: string; json: string }[] = [];
    let batchBytes = 0;

    const flush = async (): Promise<void> => {
      if (batch.length === 0) return;
      const entries: Record<string, string> = Object.create(null);
      for (const b of batch) entries[b.id] = b.json;
      const count = fill.n + batch.length;
      await remote.writeDayDoc(uid, dayDocId(day, device, fill.part), { device, day, events: entries, count });
      fill = { part: fill.part, n: count, bytes: fill.bytes + batchBytes };
      fills[day] = fill;
      // Tally first: if the app dies in between, the tally over-counts, which is the safe side.
      await setMeta(fillKey(uid), fills, dbName);
      await markSynced(
        batch.map((b) => b.id),
        dbName,
      );
      pushed += batch.length;
      batch = [];
      batchBytes = 0;
    };

    for (const e of byDay.get(day)!) {
      const json = JSON.stringify(e);
      // Field name + string value + per-field overhead, in UTF-8 bytes.
      const size = encoder.encode(json).length + encoder.encode(e.id).length + 16;
      if (size > limits.partMaxBytes) {
        if (!dbName) oversized.add(e.id);
        continue;
      }
      if (!dbName) oversized.delete(e.id);
      if (fill.n + batch.length + 1 > limits.partMaxEvents || fill.bytes + batchBytes + size > limits.partMaxBytes) {
        await flush();
        fill = { part: fill.part + 1, n: 0, bytes: 0 };
        fills[day] = fill;
      }
      batch.push({ id: e.id, json });
      batchBytes += size;
    }
    await flush();
  }
  return pushed;
}

/** Parses the events map of a pulled document; bad entries are skipped. */
function eventsOfDoc(doc: RemoteLogDoc): unknown[] {
  const out: unknown[] = [];
  for (const v of Object.values(doc.events ?? {})) {
    if (typeof v === 'string') {
      try {
        out.push(JSON.parse(v));
      } catch {
        // A corrupt entry is skipped; the rest of the document still syncs.
      }
    } else if (typeof v === 'object' && v !== null) out.push(v);
  }
  return out;
}

/**
 * Pulls every log document changed since the stored cursor, page by page, and adds its events to
 * the local log (union by id, so repeats are harmless). The cursor is saved after each page.
 */
export async function pullRemote(env: SyncEnv): Promise<number> {
  const { remote, uid, dbName } = env;
  const limits = { ...SYNC_LIMITS, ...env.limits };
  let cursor = (await getMeta<SyncCursor>(cursorKey(uid), dbName)) ?? null;
  let pulled = 0;
  for (let page = 0; page < limits.maxPagesPerSync; page++) {
    const docs = await remote.queryLogsSince(uid, cursor, limits.pageSize);
    if (docs.length === 0) break;
    const incoming: unknown[] = [];
    for (const d of docs) incoming.push(...eventsOfDoc(d));
    pulled += (await appendEvents(incoming, { fromRemote: true, dbName })).length;

    let next = cursor;
    for (const d of docs) {
      const c: SyncCursor = { seconds: d.updatedAt.seconds, nanos: d.updatedAt.nanos, docId: d.id };
      if (!next || compareCursor(c, next) > 0) next = c;
    }
    if (!next || (cursor && compareCursor(next, cursor) <= 0)) break; // the remote did not move forward
    cursor = next;
    await setMeta(cursorKey(uid), cursor, dbName);
    if (docs.length < limits.pageSize) break;
  }
  return pulled;
}

/** Queues the whole history when this device moves to another account, which has none of it yet. */
async function claimOutbox({ uid, dbName }: SyncEnv): Promise<void> {
  const account = await getMeta<string>(OUTBOX_ACCOUNT, dbName);
  if (account === uid) return;
  // Devices that synced before the account was recorded have a cursor for it.
  if (account !== undefined || !(await getMeta(cursorKey(uid), dbName))) await queueAllEvents(dbName);
  await setMeta(OUTBOX_ACCOUNT, uid, dbName);
}

/** One sync round: push the outbox, then pull what other devices wrote. */
export async function syncOnce(env: SyncEnv): Promise<SyncResult> {
  await claimOutbox(env);
  const pushed = await pushOutbox(env);
  const pulled = await pullRemote(env);
  return { pushed, pulled };
}

/** Wait before the next automatic try after `failures` failures in a row: 30 s doubling, at most 30 min. */
export function backoffMs(failures: number): number {
  if (failures <= 0) return 0;
  return Math.min(30_000 * 2 ** (failures - 1), 30 * 60_000);
}

// --- Firebase adapter (loaded lazily) ------------------------------------------------------------

/**
 * The few firebase functions sync uses. They are destructured right at the dynamic imports so the
 * bundler can drop the rest of the SDK from the lazy chunks.
 */
interface Fb {
  auth: Auth;
  db: Firestore;
  signInWithEmailAndPassword: typeof import('firebase/auth').signInWithEmailAndPassword;
  createUserWithEmailAndPassword: typeof import('firebase/auth').createUserWithEmailAndPassword;
  sendPasswordResetEmail: typeof import('firebase/auth').sendPasswordResetEmail;
  reauthenticateWithCredential: typeof import('firebase/auth').reauthenticateWithCredential;
  EmailAuthProvider: typeof import('firebase/auth').EmailAuthProvider;
  deleteUser: typeof import('firebase/auth').deleteUser;
  signOut: typeof import('firebase/auth').signOut;
  doc: typeof import('firebase/firestore/lite').doc;
  setDoc: typeof import('firebase/firestore/lite').setDoc;
  serverTimestamp: typeof import('firebase/firestore/lite').serverTimestamp;
  collection: typeof import('firebase/firestore/lite').collection;
  query: typeof import('firebase/firestore/lite').query;
  orderBy: typeof import('firebase/firestore/lite').orderBy;
  documentId: typeof import('firebase/firestore/lite').documentId;
  startAfter: typeof import('firebase/firestore/lite').startAfter;
  limit: typeof import('firebase/firestore/lite').limit;
  writeBatch: typeof import('firebase/firestore/lite').writeBatch;
  getDocs: typeof import('firebase/firestore/lite').getDocs;
  Timestamp: typeof import('firebase/firestore/lite').Timestamp;
}

let fbPromise: Promise<Fb> | null = null;

// Each import is destructured directly (`const { a } = await import(...)`): that is the pattern the
// bundler recognises to drop unused exports from a lazy chunk.
async function importApp() {
  const { getApps, initializeApp } = await import('firebase/app');
  return { getApps, initializeApp };
}

async function importAuth() {
  const {
    initializeAuth, indexedDBLocalPersistence, signInWithEmailAndPassword, createUserWithEmailAndPassword, sendPasswordResetEmail,
    reauthenticateWithCredential, EmailAuthProvider, deleteUser, signOut,
  } = await import('firebase/auth');
  return {
    initializeAuth, indexedDBLocalPersistence, signInWithEmailAndPassword, createUserWithEmailAndPassword, sendPasswordResetEmail,
    reauthenticateWithCredential, EmailAuthProvider, deleteUser, signOut,
  };
}

async function importFirestore() {
  const { getFirestore, doc, setDoc, serverTimestamp, collection, query, orderBy, documentId, startAfter, limit, getDocs, Timestamp, writeBatch } =
    await import('firebase/firestore/lite');
  return { getFirestore, doc, setDoc, serverTimestamp, collection, query, orderBy, documentId, startAfter, limit, getDocs, Timestamp, writeBatch };
}

async function importFirebase(config: FirebaseOptions): Promise<Fb> {
  const [appMod, authMod, fs] = await Promise.all([importApp(), importAuth(), importFirestore()]);
  const app = appMod.getApps().find(app => app.name === '[DEFAULT]') ?? appMod.initializeApp(config);
  // initializeAuth (not getAuth) with no popup/redirect resolver keeps the bundle small and works
  // in an installed iOS web app; the session is kept in IndexedDB.
  const { initializeAuth, indexedDBLocalPersistence, ...authFns } = authMod;
  const auth = initializeAuth(app, { persistence: indexedDBLocalPersistence });
  const { getFirestore, ...rest } = fs;
  return { auth, db: getFirestore(app), ...authFns, ...rest };
}

function loadFirebase(): Promise<Fb> {
  const config = firebaseConfig;
  if (!config) return Promise.reject(new Error('Sync is not set up in this build.'));
  if (!fbPromise) {
    const p = importFirebase(config);
    p.catch(() => {
      if (fbPromise === p) fbPromise = null;
    });
    fbPromise = p;
  }
  return fbPromise;
}

function firestoreRemote(fb: Fb): SyncRemote {
  const { db } = fb;
  return {
    async writeDayDoc(uid, docId, payload) {
      await fb.setDoc(fb.doc(db, 'users', uid, 'logs', docId), { ...payload, updatedAt: fb.serverTimestamp() }, { merge: true });
    },
    async deleteAllLogs(uid) {
      let total = 0;
      // Each round deletes up to 400 documents; the loop ends when the collection is empty.
      for (let round = 0; round < 1000; round++) {
        const snap = await fb.getDocs(fb.query(fb.collection(db, 'users', uid, 'logs'), fb.limit(400)));
        if (snap.empty) break;
        const batch = fb.writeBatch(db);
        for (const d of snap.docs) batch.delete(d.ref);
        await batch.commit();
        total += snap.size;
      }
      return total;
    },
    async queryLogsSince(uid, cursor, limit) {
      const constraints: QueryConstraint[] = [fb.orderBy('updatedAt'), fb.orderBy(fb.documentId())];
      if (cursor) constraints.push(fb.startAfter(new fb.Timestamp(cursor.seconds, cursor.nanos), cursor.docId));
      constraints.push(fb.limit(limit));
      const snap = await fb.getDocs(fb.query(fb.collection(db, 'users', uid, 'logs'), ...constraints));
      return snap.docs.map((d) => {
        const data = d.data() as { device?: string; day?: string; events?: Record<string, unknown>; updatedAt?: { seconds: number; nanoseconds: number } };
        return {
          id: d.id,
          device: data.device,
          day: data.day,
          events: data.events ?? {},
          updatedAt: { seconds: data.updatedAt?.seconds ?? 0, nanos: data.updatedAt?.nanoseconds ?? 0 },
        };
      });
    },
  };
}

/** Readable message for auth and Firestore errors. */
export function syncErrorMessage(e: unknown): string {
  const code = typeof e === 'object' && e !== null && 'code' in e ? String((e as { code: unknown }).code) : '';
  switch (code) {
    case 'auth/invalid-credential':
    case 'auth/invalid-login-credentials':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
      return 'Wrong email or password.';
    case 'auth/invalid-email':
      return 'That email address does not look right.';
    case 'auth/email-already-in-use':
      return 'An account with that email already exists. Use Sign in instead.';
    case 'auth/weak-password':
      return 'That password is too weak. Use at least 8 characters.';
    case 'auth/operation-not-allowed':
    case 'auth/admin-restricted-operation':
      return 'Creating accounts is turned off for this app.';
    case 'auth/too-many-requests':
      return 'Too many attempts. Wait a few minutes and try again.';
    case 'auth/user-disabled':
      return 'This account is disabled.';
    case 'auth/network-request-failed':
    case 'unavailable':
    case 'deadline-exceeded':
      return 'Cannot reach the sync server. Check the connection.';
    case 'permission-denied':
      return 'The sync server refused access. Sign out and sign in again. If it keeps happening, the Firestore rules of this app may be out of date.';
    case 'resource-exhausted':
    case 'auth/quota-exceeded':
      return "Today's free sync quota is used up. Sync resumes tomorrow.";
    case 'unauthenticated':
      return 'Signed out. Sign in again to sync.';
    default:
      return e instanceof Error && e.message ? e.message : 'Sync failed.';
  }
}

// --- Public API used by the UI -------------------------------------------------------------------

export interface SyncUser {
  email: string;
  uid: string;
}

export type SyncState = 'off' | 'idle' | 'syncing' | 'error' | 'offline';

export interface SyncStatus {
  state: SyncState;
  lastSync?: number;
  error?: string;
  oversized?: number;
  pulled?: number;
}

/** Automatic syncs run at most this often while the app is in use. */
export const AUTO_SYNC_INTERVAL_MS = 30_000;
/** With nothing to push, the timer still pulls this often (other devices' work). */
const IDLE_PULL_INTERVAL_MS = 5 * 60_000;
const USER_HINT_KEY = 'poker-trainer.sync-user';
const lastSyncKey = (uid: string) => 'sync.lastSync.' + uid;
let authEpoch = 0;

function storage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

/** The signed-in account as remembered from the last sign-in, so firebase loads only when needed. */
function readUserHint(): SyncUser | null {
  try {
    const raw = storage()?.getItem(USER_HINT_KEY);
    if (!raw) return null;
    const u = JSON.parse(raw) as Partial<SyncUser>;
    return typeof u.uid === 'string' && typeof u.email === 'string' ? { uid: u.uid, email: u.email } : null;
  } catch {
    return null;
  }
}

let user: SyncUser | null = readUserHint();
let status: SyncStatus = { state: 'off' };
let lastSync: number | undefined;
const listeners = new Set<(s: SyncStatus) => void>();
let inFlight: Promise<SyncResult> | null = null;
let failures = 0;
let nextAllowedAt = 0;
let lastAttemptAt = 0;
let autoStarted = false;
let paused = false;

function setUser(u: SyncUser | null): void {
  user = u;
  try {
    if (u) storage()?.setItem(USER_HINT_KEY, JSON.stringify(u));
    else storage()?.removeItem(USER_HINT_KEY);
  } catch {
    // Private mode or storage full: the session still works until the app is closed.
  }
}

function setStatus(s: SyncStatus): void {
  status = s;
  for (const cb of listeners) {
    try {
      cb(s);
    } catch {
      // A broken listener must not stop sync or the other listeners.
    }
  }
}

const isOffline = (): boolean => typeof navigator !== 'undefined' && navigator.onLine === false;

const ZERO: SyncResult = { pushed: 0, pulled: 0 };

/** True when this build has a Firebase config (and the browser has IndexedDB). */
export function syncAvailable(): boolean {
  return firebaseConfig !== null && typeof indexedDB !== 'undefined';
}

export function currentUser(): SyncUser | null {
  return user ? { ...user } : null;
}

/** Subscribes to sync status changes; the callback gets the current status at once. */
export function onSyncStatus(cb: (s: SyncStatus) => void): () => void {
  listeners.add(cb);
  cb(status);
  return () => {
    listeners.delete(cb);
  };
}

/** Runs a sign-in or sign-up and makes its account the one sync uses, then starts a first sync. */
async function startSession(authenticate: (fb: Fb) => Promise<UserCredential>, email: string): Promise<void> {
  if (!syncAvailable()) throw new Error('Sync is not set up in this build.');
  const epoch = ++authEpoch;
  try {
    const cred = await authenticate(await loadFirebase());
    if (epoch !== authEpoch) return;
    setUser({ email: cred.user.email ?? email, uid: cred.user.uid });
  } catch (e) {
    throw new Error(syncErrorMessage(e));
  }
  failures = 0;
  nextAllowedAt = 0;
  if (!user) return;
  const previous = await getMeta<number>(lastSyncKey(user.uid)).catch(() => undefined);
  if (epoch !== authEpoch) return;
  lastSync = previous;
  setStatus({ state: isOffline() ? 'offline' : 'idle', lastSync });
  void requestSync('manual');
}

export function signIn(email: string, password: string): Promise<void> {
  const address = email.trim();
  return startSession(fb => fb.signInWithEmailAndPassword(fb.auth, address, password), address);
}

/** Creates a new email and password account; the new account is signed in at once. */
export function createAccount(email: string, password: string): Promise<void> {
  const address = email.trim();
  return startSession(fb => fb.createUserWithEmailAndPassword(fb.auth, address, password), address);
}

/** Emails a link to choose a new password. */
export async function sendPasswordReset(email: string): Promise<void> {
  if (!syncAvailable()) throw new Error('Sync is not set up in this build.');
  try {
    const fb = await loadFirebase();
    await fb.sendPasswordResetEmail(fb.auth, email.trim());
  } catch (e) {
    throw new Error(syncErrorMessage(e));
  }
}

export async function signOut(): Promise<void> {
  authEpoch++;
  lastSync = undefined;
  setUser(null);
  setStatus({ state: 'off' });
  if (!syncAvailable()) return;
  // After a restart firebase may not be loaded yet while its saved session still sits in
  // IndexedDB: load it so that session is ended too, not just the local hint.
  try {
    const fb = await loadFirebase();
    await fb.signOut(fb.auth);
  } catch {
    // Offline or the SDK failed to load: the local hint is gone; the next sign-in replaces the session.
  }
}

/** Pending local events not yet pushed (for the settings screen). */
export async function pendingSyncCount(): Promise<number> {
  return (await unsyncedIds()).length;
}

/**
 * Pushes local events and pulls other devices' events now. Resolves with zeros when sync is off or
 * the device is offline (the status says which); rejects with a readable message on errors.
 * Concurrent calls share one run.
 */
export function syncNow(): Promise<SyncResult> {
  if (!inFlight) {
    const epoch = authEpoch;
    const run = withSyncLock(epoch);
    inFlight = run;
    const clear = (): void => {
      if (inFlight === run) inFlight = null;
    };
    run.then(clear, clear);
  }
  return inFlight;
}

async function withSyncLock(epoch: number): Promise<SyncResult> {
  if (typeof navigator === 'undefined' || !navigator.locks || !user) return runSync(epoch);
  return await navigator.locks.request('poker-trainer-sync-' + user.uid, () => runSync(epoch));
}

async function runSync(epoch: number): Promise<SyncResult> {
  if (paused || epoch !== authEpoch) return ZERO;
  if (!syncAvailable() || !user) {
    setStatus({ state: 'off' });
    return ZERO;
  }
  if (isOffline()) {
    setStatus({ state: 'offline', lastSync });
    return ZERO;
  }
  lastAttemptAt = Date.now();
  setStatus({ state: 'syncing', lastSync });
  try {
    const fb = await loadFirebase();
    await fb.auth.authStateReady();
    if (epoch !== authEpoch) return ZERO;
    const u = fb.auth.currentUser;
    if (!u) {
      // The saved session is gone (expired or revoked).
      setUser(null);
      setStatus({ state: 'off' });
      return ZERO;
    }
    if (!user || user.uid !== u.uid) throw new Error('Sync account changed. Sign in again.');
    const res = await syncOnce({ remote: firestoreRemote(fb), uid: u.uid });
    if (epoch !== authEpoch) return ZERO;
    lastSync = Date.now();
    await setMeta(lastSyncKey(u.uid), lastSync).catch(() => undefined);
    if (epoch !== authEpoch) return ZERO;
    failures = 0;
    nextAllowedAt = 0;
    setStatus({ state: 'idle', lastSync, pulled: res.pulled, oversized: oversized.size });
    return res;
  } catch (e) {
    if (epoch !== authEpoch) return ZERO;
    failures++;
    nextAllowedAt = Date.now() + backoffMs(failures);
    const error = syncErrorMessage(e);
    setStatus({ state: isOffline() ? 'offline' : 'error', lastSync, error });
    throw new Error(error);
  }
}

/** Stops all syncing (and waits for a running sync to finish), so the local data can be deleted safely. */
export async function pauseSync(): Promise<void> {
  paused = true;
  try {
    await inFlight;
  } catch {
    // A failed run is over all the same.
  }
}

export function resumeSync(): void {
  paused = false;
}

/**
 * Deletes every synced log of the signed-in account from the server. Call pauseSync() first.
 * Needs the Firestore rules that allow the owner to delete. Resolves with the number of documents deleted.
 */
export async function deleteRemoteLogs(expectedUid: string): Promise<number> {
  const epoch = authEpoch;
  if (!syncAvailable() || user?.uid !== expectedUid) throw new Error('Sync account changed. Check the account before resetting.');
  if (isOffline()) throw new Error('Cannot reach the sync server. Check the connection.');
  try {
    const fb = await loadFirebase();
    await fb.auth.authStateReady();
    const u = fb.auth.currentUser;
    if (!u) throw Object.assign(new Error('Signed out'), { code: 'unauthenticated' });
    if (epoch !== authEpoch || u.uid !== expectedUid) throw new Error('Sync account changed. Check the account before resetting.');
    return await firestoreRemote(fb).deleteAllLogs(expectedUid);
  } catch (e) {
    throw new Error(syncErrorMessage(e));
  }
}

/**
 * Deletes the signed-in account and its synced logs from the server after checking the password.
 * Progress stored on this device is kept. The logs go first, so a failure never leaves orphaned data.
 */
export async function deleteAccount(password: string): Promise<void> {
  if (!syncAvailable() || !user) throw new Error('Sign in first.');
  const { uid, email } = user;
  await pauseSync();
  try {
    const fb = await loadFirebase();
    await fb.auth.authStateReady();
    const u = fb.auth.currentUser;
    if (!u || u.uid !== uid) throw Object.assign(new Error('Signed out'), { code: 'unauthenticated' });
    await fb.reauthenticateWithCredential(u, fb.EmailAuthProvider.credential(email, password));
    await deleteRemoteLogs(uid);
    await fb.deleteUser(u);
    await signOut();
  } catch (e) {
    throw new Error(syncErrorMessage(e));
  } finally {
    resumeSync();
  }
}

type SyncReason = 'start' | 'timer' | 'visible' | 'hidden' | 'online' | 'manual';

/** Decides whether an automatic trigger should sync now (debounce, backoff, nothing to do). */
async function requestSync(reason: SyncReason): Promise<void> {
  if (!syncAvailable() || !user || inFlight || paused) return;
  const now = Date.now();
  if (reason !== 'manual' && reason !== 'online' && now < nextAllowedAt) return;
  if (reason === 'timer' || reason === 'visible' || reason === 'hidden') {
    const pending = (await unsyncedIds().catch(() => [] as string[])).filter(id => !oversized.has(id)).length;
    if (reason === 'hidden' && pending === 0) return;
    if (reason !== 'hidden' && now - lastAttemptAt < AUTO_SYNC_INTERVAL_MS) return;
    if (reason === 'timer' && pending === 0 && now - lastAttemptAt < IDLE_PULL_INTERVAL_MS) return;
  }
  try {
    await syncNow();
  } catch {
    // The status already carries the error; the next trigger retries after the backoff.
  }
}

/**
 * Starts automatic sync (idempotent): once now (app start), every 30 s while the app is visible
 * and there is something to push (a pull every 5 min otherwise), when the app is hidden with
 * events pending, when it becomes visible again, and when the connection comes back. Errors back
 * off exponentially (30 s doubling to 30 min).
 */
export function startAutoSync(): void {
  if (autoStarted || typeof window === 'undefined' || typeof document === 'undefined') return;
  autoStarted = true;
  if (!syncAvailable()) {
    setStatus({ state: 'off' });
    return;
  }
  void (async () => {
    const epoch = authEpoch;
    const previous = user ? await getMeta<number>(lastSyncKey(user.uid)).catch(() => undefined) : undefined;
    if (epoch !== authEpoch) return;
    lastSync = previous;
    if (!user) {
      setStatus({ state: 'off' });
      return;
    }
    setStatus({ state: isOffline() ? 'offline' : 'idle', lastSync });
    await requestSync('start');
  })();
  setInterval(() => {
    if (document.visibilityState === 'visible') void requestSync('timer');
  }, AUTO_SYNC_INTERVAL_MS);
  document.addEventListener('visibilitychange', () => {
    void requestSync(document.visibilityState === 'hidden' ? 'hidden' : 'visible');
  });
  window.addEventListener('online', () => {
    nextAllowedAt = 0;
    void requestSync('online');
  });
  window.addEventListener('offline', () => {
    if (user) setStatus({ state: 'offline', lastSync });
  });
}
