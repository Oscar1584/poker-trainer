/**
 * Re-grading: when the content changes (a range correction, a model update, solver EVs later),
 * past decisions are graded again with the current strategy. Stored events are never modified
 * (the log is append-only); this module returns the new values, and deriveState uses them through
 * its `regrade` option. Results are cached in the db 'cache' store per event and content version,
 * so the strategy runs once per decision per content version.
 */
import version from '../../content/version.json';
import type { GradedValues } from '../learn/derive';
import { getStrategy as currentStrategy } from '../strategy';
import { gradeAction as currentGrade } from '../strategy/grade';
import type { ActionId, GradeResult, Spot, StrategyResult } from '../strategy/types';
import { allEvents, openDb } from './db';
import { isEvent, type DecisionEvent } from './events';

export const CURRENT_CONTENT_VERSION: string = version.contentVersion;

export interface RegradeDeps {
  /** Events to re-grade (default: every stored event). */
  events?: readonly unknown[];
  dbName?: string;
  getStrategy?: (spot: Spot) => Promise<StrategyResult>;
  gradeAction?: (result: StrategyResult, chosen: ActionId, pot: number) => GradeResult;
  /** The version to grade against (default: content/version.json). */
  contentVersion?: string;
  /** Re-grade every decision, also those written under the current version, ignoring the cache. */
  force?: boolean;
  /** Read and write the db cache (default true). */
  useCache?: boolean;
  onProgress?: (done: number, total: number) => void;
}

export interface RegradeChangeEntry {
  id: string;
  spotId: string;
  before: GradedValues;
  after: GradedValues;
}

export interface RegradeReport {
  contentVersion: string;
  /** Decisions graded again (from the cache or the strategy). */
  checked: number;
  /** Decisions whose grade, EV loss or best action changed. */
  changed: RegradeChangeEntry[];
  /** Decisions that could not be re-graded (e.g. the chosen option no longer exists); stored values stand. */
  failed: { id: string; error: string }[];
  /** New values per event id, for every decision checked (changed or not). */
  results: Map<string, GradedValues>;
}

type CachedRegrade = { g: GradedValues } | { fail: string };

export const regradeCacheKey = (eventId: string, contentVersion: string): string => `regrade:${contentVersion}:${eventId}`;

const sameGraded = (a: GradedValues, b: GradedValues): boolean =>
  a.grade === b.grade && a.bestId === b.bestId && Math.abs(a.evLoss - b.evLoss) <= 1e-9;

/** Work done between two yields to the UI (ms). */
const SLICE_MS = 30;
const clock = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/** Lets the browser render and handle input before the next slice. */
function yieldToUi(): Promise<void> {
  const s = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  if (s && typeof s.yield === 'function') return s.yield();
  return new Promise<void>((r) => setTimeout(r, 0));
}

const storedValues = (e: DecisionEvent): GradedValues => ({ grade: e.grade, evLoss: Math.max(0, e.evLoss), bestId: e.bestId });

/**
 * Grades every stored decision written under another content version (all of them when forced)
 * with the current strategy, and lists what changed.
 */
export async function regradeAll(deps: RegradeDeps = {}): Promise<RegradeReport> {
  const cv = deps.contentVersion ?? CURRENT_CONTENT_VERSION;
  const getStrategy = deps.getStrategy ?? currentStrategy;
  const grade = deps.gradeAction ?? currentGrade;
  const useCache = deps.useCache ?? true;
  const events = deps.events ?? (await allEvents(deps.dbName));

  const seen = new Set<string>();
  const todo: DecisionEvent[] = [];
  for (const e of events) {
    if (!isEvent(e) || e.kind !== 'decision' || seen.has(e.id)) continue;
    seen.add(e.id);
    if (deps.force || e.contentVersion !== cv) todo.push(e);
  }

  const report: RegradeReport = { contentVersion: cv, checked: 0, changed: [], failed: [], results: new Map() };
  // Exact repeats share a spot: compute its strategy once per run.
  const strategies = new Map<string, Promise<StrategyResult>>();
  const cached = useCache && !deps.force ? await readCache(todo.map((e) => regradeCacheKey(e.id, cv)), deps.dbName) : [];
  let pending: { key: string; value: CachedRegrade }[] = [];
  let sliceStart = clock();

  for (let i = 0; i < todo.length; i++) {
    const e = todo[i];
    const key = regradeCacheKey(e.id, cv);
    let entry: CachedRegrade | undefined = cached[i];
    if (!entry) {
      let result: StrategyResult | null = null;
      try {
        let p = strategies.get(e.spot.id);
        if (!p) {
          p = getStrategy(e.spot);
          strategies.set(e.spot.id, p);
        }
        result = await p;
      } catch (err) {
        strategies.delete(e.spot.id);
        // The strategy could not run (module not built yet, offline chunk load, worker timeout):
        // not cached, so the next run tries again.
        entry = { fail: err instanceof Error ? err.message : String(err) };
      }
      if (e.source === 'solver' && result?.source === 'model-v1') {
        // Offline fallback is useful for new drills, but must not replace a recorded solver grade.
        entry = { fail: 'Solver data unavailable. Try again when connected.' };
      } else if (result) {
        try {
          const g = grade(result, e.chosen, e.spot.pot);
          entry = { g: { grade: g.grade, evLoss: Math.max(0, g.evLoss), bestId: g.bestId } };
        } catch (err) {
          // Deterministic for this content version (e.g. the chosen option no longer exists).
          entry = { fail: err instanceof Error ? err.message : String(err) };
        }
        if (useCache) pending.push({ key, value: entry });
      }
    }
    entry ??= { fail: 'no strategy result' };
    if ('g' in entry) {
      report.checked++;
      report.results.set(e.id, entry.g);
      const before = storedValues(e);
      if (!sameGraded(before, entry.g)) report.changed.push({ id: e.id, spotId: e.spot.id, before, after: entry.g });
    } else {
      report.failed.push({ id: e.id, error: entry.fail });
    }
    deps.onProgress?.(i + 1, todo.length);
    // Save progress now and then (an interrupted run resumes from the cache) and give the UI a
    // turn after each slice of work. Slicing by time, not by count: a timer yield costs 4–16 ms,
    // which would dominate when most results come from the cache.
    const sliceDone = clock() - sliceStart >= SLICE_MS;
    if (pending.length >= 200 || (sliceDone && pending.length > 0)) {
      await writeCache(pending, deps.dbName);
      pending = [];
    }
    if (sliceDone) {
      await yieldToUi();
      sliceStart = clock();
    }
  }
  await writeCache(pending, deps.dbName);
  if (useCache && !report.failed.length) {
    const db = await openDb(deps.dbName);
    // Delete obsolete versions in one indexed operation, without loading every cache key.
    await db.delete('cache', IDBKeyRange.bound('regrade:', 'regrade:' + cv, false, true));
  }
  return report;
}

/** Cache entries for many keys in one transaction (same order as `keys`). */
async function readCache(keys: readonly string[], dbName?: string): Promise<(CachedRegrade | undefined)[]> {
  if (keys.length === 0) return [];
  const db = await openDb(dbName);
  const tx = db.transaction('cache', 'readonly');
  const rows = await Promise.all(keys.map((k) => tx.store.get(k)));
  await tx.done;
  return rows.map((r) => r?.value as CachedRegrade | undefined);
}

async function writeCache(entries: readonly { key: string; value: CachedRegrade }[], dbName?: string): Promise<void> {
  if (entries.length === 0) return;
  const db = await openDb(dbName);
  const tx = db.transaction('cache', 'readwrite');
  await Promise.all([...entries.map((e) => tx.store.put(e)), tx.done]);
}

/** A synchronous re-grade lookup for deriveState's `regrade` option, from a finished report. */
export function regraderFrom(report: Pick<RegradeReport, 'results'>): (event: DecisionEvent) => GradedValues | null {
  return (event) => report.results.get(event.id) ?? null;
}

/**
 * Runs regradeAll (cached) and returns the function to pass as deriveState's `regrade` option,
 * together with the report (the "what changed" list).
 */
export async function loadRegrader(
  deps: RegradeDeps = {},
): Promise<{ regrade: (event: DecisionEvent) => GradedValues | null; report: RegradeReport }> {
  const report = await regradeAll(deps);
  return { regrade: regraderFrom(report), report };
}
