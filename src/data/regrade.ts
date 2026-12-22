/**
 * Re-grading: when the content changes (a range correction, new solver data), past decisions are
 * graded again with the current strategy. Stored events are never modified (the log is
 * append-only); the new values live in the db 'cache' store, one row per event and content version,
 * and deriveState reads them through its `regrade` option.
 *
 * - `regradeAll` does the work (the strategy runs once per decision per content version).
 * - `storedRegrades` is the cheap read path every screen, export and session uses: it never runs
 *   the strategy.
 *
 * A spot the solver has no answer for (UnsolvedSpotError) is final for this content version: it is
 * stored, and the original grade stands. Any other strategy error (offline, download failed) is
 * not stored, so the next run tries again.
 */
import version from '../../content/version.json';
import type { GradedValues } from '../learn/derive';
import { UnsolvedSpotError } from '../strategy/errors';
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
  /** Decisions with no new grade for good (unsolved spot, chosen option gone): the original grade stands. */
  kept: number;
  /** Decisions the strategy could not answer this time (offline, download failed); a later run retries them. */
  failed: { id: string; error: string }[];
  /** New values per event id, for every decision checked (changed or not). */
  results: Map<string, GradedValues>;
}

/** What is stored for one decision. `kept` rows (and the older `fail` rows) mean: no new grade, final. */
type CachedRegrade = { g: GradedValues } | { kept: string };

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

const isUnsolved = (err: unknown): boolean => err instanceof UnsolvedSpotError;

/** Distinct decisions: those to re-grade (written under another version, or all when forced) and the total. */
function decisionsToGrade(events: readonly unknown[], cv: string, force = false): { todo: DecisionEvent[]; total: number } {
  const seen = new Set<string>();
  const todo: DecisionEvent[] = [];
  for (const e of events) {
    if (!isEvent(e) || e.kind !== 'decision' || seen.has(e.id)) continue;
    seen.add(e.id);
    if (force || e.contentVersion !== cv) todo.push(e);
  }
  return { todo, total: seen.size };
}

/** Records one stored outcome: the new values (and whether they differ) or "kept". */
function tally(e: DecisionEvent, entry: CachedRegrade, into: Pick<RegradeReport, 'results' | 'changed'>): boolean {
  if (!('g' in entry)) return false;
  into.results.set(e.id, entry.g);
  const before = storedValues(e);
  if (!sameGraded(before, entry.g)) into.changed.push({ id: e.id, spotId: e.spot.id, before, after: entry.g });
  return true;
}

/**
 * Grades every stored decision written under another content version (all of them when forced)
 * with the current strategy, and lists what changed.
 */
export async function regradeAll(deps: RegradeDeps = {}): Promise<RegradeReport> {
  const cv = deps.contentVersion ?? CURRENT_CONTENT_VERSION;
  const getStrategy = deps.getStrategy ?? (await import('../strategy')).getStrategy;
  const grade = deps.gradeAction ?? (await import('../strategy/grade')).gradeAction;
  const useCache = deps.useCache ?? true;
  const events = deps.events ?? (await allEvents(deps.dbName));
  const { todo } = decisionsToGrade(events, cv, deps.force);

  const report: RegradeReport = { contentVersion: cv, checked: 0, changed: [], kept: 0, failed: [], results: new Map() };
  // Exact repeats share a spot: compute its strategy once per run.
  const strategies = new Map<string, Promise<StrategyResult>>();
  const cached = useCache && !deps.force ? await readCache(todo.map((e) => regradeCacheKey(e.id, cv)), deps.dbName) : [];
  let pending: { key: string; value: CachedRegrade }[] = [];
  let sliceStart = clock();

  for (let i = 0; i < todo.length; i++) {
    const e = todo[i];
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
        const message = err instanceof Error ? err.message : String(err);
        if (isUnsolved(err)) entry = { kept: message };
        else report.failed.push({ id: e.id, error: message });
      }
      if (result) {
        try {
          const g = grade(result, e.chosen, e.spot.pot);
          entry = { g: { grade: g.grade, evLoss: Math.max(0, g.evLoss), bestId: g.bestId } };
        } catch (err) {
          // Final for this content version (e.g. the chosen option no longer exists).
          entry = { kept: err instanceof Error ? err.message : String(err) };
        }
      }
      if (entry && useCache) pending.push({ key: regradeCacheKey(e.id, cv), value: entry });
    }
    if (entry) {
      if (tally(e, entry, report)) report.checked++;
      else report.kept++;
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

export interface StoredRegrades {
  contentVersion: string;
  /** Distinct decisions in the log. */
  decisions: number;
  /** Stored new values per event id (changed or not). */
  results: Map<string, GradedValues>;
  changed: RegradeChangeEntry[];
  /** Decisions whose original grade stands for good. */
  kept: number;
  /** Decisions written under another version with no stored result yet. */
  outstanding: number;
  /** For deriveState's `regrade` option. */
  regrade: (event: DecisionEvent) => GradedValues | null;
}

/** The re-grades stored for the current content version. Reads the db only; never runs the strategy. */
export async function storedRegrades(events: readonly unknown[], dbName?: string, contentVersion = CURRENT_CONTENT_VERSION): Promise<StoredRegrades> {
  const { todo, total } = decisionsToGrade(events, contentVersion);
  const rows = await readCache(todo.map((e) => regradeCacheKey(e.id, contentVersion)), dbName);
  const out = { results: new Map<string, GradedValues>(), changed: [] as RegradeChangeEntry[] };
  let kept = 0;
  let outstanding = 0;
  todo.forEach((e, i) => {
    const row = rows[i];
    if (!row) outstanding++;
    else if (!tally(e, row, out)) kept++;
  });
  return { contentVersion, decisions: total, ...out, kept, outstanding, regrade: (event) => out.results.get(event.id) ?? null };
}
