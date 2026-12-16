/**
 * Loads the event log and the derived progress state for the stats screens. Everything here is
 * loaded lazily (derive pulls in the FSRS library), and the result is cached until the log changes.
 *
 * Development aid: with "demo" in the URL query or hash query (e.g. #/stats?demo) a dev build uses a
 * generated log instead of the real one. Production builds never include the generator.
 */
import type { StoredEvent } from '../data/db';
import type { DecisionEvent } from '../data/events';
import type { DerivedState, GradedValues } from '../learn/derive';
import { adoptLoggedSettings } from './store';

export interface LoadedData {
  events: StoredEvent[];
  state: DerivedState;
  /** Wall-clock time the state was derived at (used as "now" for recency and due dates). */
  now: number;
  demo: boolean;
}

let cached: Promise<LoadedData> | null = null;
let cachedDemo = false;

/** Re-graded values from the last "Re-grade history" run (decision id -> values), if any. */
let regraded: Map<string, GradedValues> | null = null;
export function setRegradeResults(results: Map<string, GradedValues> | null): void {
  regraded = results;
  cached = null;
}

export const isDemoData = (): boolean => import.meta.env.DEV && /[?&]demo\b/.test(location.search + location.hash);

/** Drop the cache (after a session, an import, a sync pull or a reset). */
export function invalidateData(): void {
  cached = null;
}

export function loadData(): Promise<LoadedData> {
  if (cached && cachedDemo !== isDemoData()) cached = null;
  if (!cached) {
    cachedDemo = isDemoData();
    cached = (async () => {
      const derive = await import('../learn/derive');
      const now = Date.now();
      let events: StoredEvent[];
      let demo = false;
      if (import.meta.env.DEV && isDemoData()) {
        const { demoEvents } = await import('./mock/demoEvents');
        events = demoEvents(now);
        demo = true;
      } else {
        const db = await import('../data/db');
        events = await db.allEvents();
      }
      const r = regraded;
      const state = derive.deriveState(events, { now, regrade: r ? (e) => r.get(e.id) ?? null : undefined });
      // Settings recorded on another device arrive as setting events: adopt the latest values.
      if (!demo) adoptLoggedSettings(state.settings);
      return { events, state, now, demo };
    })();
    cached.catch(() => {
      cached = null;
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
  due: number;
  newToday: number;
  decisionsToday: number;
}

export async function todayStats(): Promise<TodayStats> {
  const { state, now } = await loadData();
  const derive = await import('../learn/derive');
  const fsrs = await import('../learn/fsrs');
  const ov = state.ratings.overall;
  const tr = derive.evLossTrend(state.decisions);
  const roll = derive.rollingBbPer100(state.decisions, 100);
  const midnight = startOfToday(now);
  const newKeys = new Set<string>();
  let decisionsToday = 0;
  for (const d of state.decisions) {
    if (d.t < midnight) continue;
    decisionsToday++;
    if (d.variant === 'new') newKeys.add(d.conceptKey);
  }
  return {
    rating: ov.games > 0 ? ov.rating.r : null,
    rd: ov.games > 0 ? ov.rating.rd : null,
    games: ov.games,
    trend: tr ? { start: tr.bbPer100Start, end: tr.bbPer100End } : null,
    recentPer100: roll.length ? roll[roll.length - 1].bbPer100 : null,
    due: fsrs.dueConcepts(state.fsrs.values(), now).length,
    newToday: newKeys.size,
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
