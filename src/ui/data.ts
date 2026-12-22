/**
 * Loads the event log and the derived progress state for the stats screens. Everything here is
 * loaded lazily (derive pulls in the FSRS library), and the result is cached until the log changes.
 *
 * Development aid: with "demo" in the URL query or hash query (e.g. #/stats?demo) a dev build uses a
 * generated log instead of the real one. Production builds never include the generator.
 */
import type { StoredEvent } from '../data/db';
import type { DecisionEvent } from '../data/events';
import type { StoredRegrades } from '../data/regrade';
import type { DerivedState } from '../learn/derive';
import { adoptLoggedSettings, createStore, sessionStore } from './store';

export interface LoadedData {
  events: StoredEvent[];
  state: DerivedState;
  /** Stored re-grades for the current content version (empty in demo mode). */
  regrades: StoredRegrades | null;
  /** Wall-clock time the state was derived at (used as "now" for recency and due dates). */
  now: number;
  demo: boolean;
}

export const dataVersion = createStore(0);
let cached: Promise<LoadedData> | null = null;
let cachedDemo = false;

export const isDemoData = (): boolean => import.meta.env.DEV && /[?&]demo\b/.test(location.search + location.hash);

/** Drop the cache (after a session, an import, a sync pull or a reset). */
export function invalidateData(): void {
  cached = null;
  dataVersion.set(n => n + 1);
}

// --- Background re-grading ---------------------------------------------------------------------

export type RegradeRun = { phase: 'idle' } | { phase: 'running'; done: number; total: number } | { phase: 'stopped' };

/** What the background re-grade is doing; the Flags screen shows it next to the stored results. */
export const regradeRun = createStore<RegradeRun>({ phase: 'idle' });
let regrading = false;
let regradeAgain = false;
let waitingForSession: (() => void) | null = null;

/**
 * Runs the outstanding re-grades in the background: one run at a time, and after the current
 * session if one is open. Safe to call whenever events may have been added.
 */
export function runPendingRegrades(): void {
  if (regrading) {
    regradeAgain = true;
    return;
  }
  if (sessionStore.get()) {
    waitingForSession ??= sessionStore.subscribe((s) => {
      if (s) return;
      waitingForSession?.();
      waitingForSession = null;
      runPendingRegrades();
    });
    return;
  }
  regrading = true;
  void (async () => {
    try {
      do {
        regradeAgain = false;
        const [db, regrade] = await Promise.all([import('../data/db'), import('../data/regrade')]);
        const events = await db.allEvents();
        const { outstanding } = await regrade.storedRegrades(events);
        if (!outstanding) {
          regradeRun.set({ phase: 'idle' });
          continue;
        }
        regradeRun.set({ phase: 'running', done: 0, total: outstanding });
        await regrade.regradeAll({ events, onProgress: (done, total) => regradeRun.set({ phase: 'running', done, total }) });
        const left = (await regrade.storedRegrades(events)).outstanding;
        regradeRun.set({ phase: left ? 'stopped' : 'idle' });
        if (left < outstanding) invalidateData();
      } while (regradeAgain);
    } catch (err) {
      console.warn('Re-grading stopped', err);
      regradeRun.set({ phase: 'stopped' });
    } finally {
      regrading = false;
    }
  })();
}

/** Starts the background re-grade now, and again whenever events are added or the connection returns. */
export function startAutoRegrade(): void {
  runPendingRegrades();
  dataVersion.subscribe(runPendingRegrades);
  addEventListener('online', runPendingRegrades);
}

export function loadData(): Promise<LoadedData> {
  if (cached && cachedDemo !== isDemoData()) cached = null;
  if (!cached) {
    cachedDemo = isDemoData();
    const version = dataVersion.get();
    cached = (async () => {
      const derive = await import('../learn/derive');
      const now = Date.now();
      let events: StoredEvent[];
      let demo = false;
      let regrades: StoredRegrades | null = null;
      if (import.meta.env.DEV && isDemoData()) {
        const { demoEvents } = await import('./demoEvents');
        events = demoEvents(now);
        demo = true;
      } else {
        const db = await import('../data/db');
        events = await db.allEvents();
        regrades = await (await import('../data/regrade')).storedRegrades(events);
      }
      const state = derive.deriveState(events, { now, regrade: regrades?.regrade });
      // Settings recorded on another device arrive as setting events: adopt the latest values.
      if (!demo && version === dataVersion.get()) adoptLoggedSettings(state.settings);
      return { events, state, regrades, now, demo };
    })();
    cached.catch(() => {
      if (version === dataVersion.get()) cached = null;
    });
  }
  return cached;
}

/** Local midnight today. */
export function startOfToday(now: number): number {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

export interface TodayStats {
  rating: number | null;
  rd: number | null;
  games: number;
  /** Fitted bb lost per 100 decisions at the start and end of the history; null with < 2 decisions. */
  trend: { start: number; end: number } | null;
  /** bb/100 over the last 100 counted decisions. */
  recentPer100: number | null;
  decisionsToday: number;
}

export async function todayStats(): Promise<TodayStats> {
  const { state, now } = await loadData();
  const derive = await import('../learn/derive');
  const ov = state.ratings.overall;
  const tr = derive.evLossTrend(state.decisions);
  const roll = derive.rollingBbPer100(state.decisions, 100);
  const midnight = startOfToday(now);
  let decisionsToday = 0;
  for (const d of state.decisions) {
    if (d.t < midnight) continue;
    decisionsToday++;
  }
  return {
    rating: ov.games > 0 ? ov.rating.r : null,
    rd: ov.games > 0 ? ov.rating.rd : null,
    games: ov.games,
    trend: tr ? { start: tr.bbPer100Start, end: tr.bbPer100End } : null,
    recentPer100: roll.length ? roll[roll.length - 1].bbPer100 : null,
    decisionsToday,
  };
}

/** Raw decision events by id (the derived records do not carry the spot). */
export function decisionEventsById(events: readonly StoredEvent[]): Map<string, DecisionEvent> {
  const m = new Map<string, DecisionEvent>();
  for (const e of events) if (e.kind === 'decision') m.set(e.id, e as DecisionEvent);
  return m;
}

/** conceptKey -> name, collected from session summaries that stored names. */
export function conceptNamesFromSummaries(events: readonly StoredEvent[]): Map<string, string> {
  const m = new Map<string, string>();
  for (const e of events) {
    if (e.kind !== 'session_end') continue;
    const leaks = (e as { summary?: { topLeaks?: unknown } }).summary?.topLeaks;
    if (!Array.isArray(leaks)) continue;
    for (const l of leaks) {
      if (l && typeof l.conceptKey === 'string' && typeof l.conceptName === 'string') m.set(l.conceptKey, l.conceptName);
    }
  }
  return m;
}
