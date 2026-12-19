/**
 * Derives all progress state by replaying the event log: FSRS schedules, Glicko-2 ratings,
 * concept difficulty, EV-loss statistics and leaks.
 *
 * The replay is deterministic: events are de-duplicated by id and sorted by (t, id) first, and
 * every time-relative number uses `opts.now` (default: time of the last event), never the clock.
 * So any two devices holding the same set of events derive exactly the same state.
 *
 * Rules:
 * - Ratings: every decision with weight > 0 updates the overall rating and one rating per
 *   dimension value (module, position, matchup, boardType, node), all with the same weight and
 *   against the concept's difficulty. Weight-0 decisions (exact repeats) change nothing, not even
 *   the "last played" time used for idle RD growth.
 * - FSRS: only practice decisions with variant 'new' or 'review' review the concept card. Rated
 *   decisions do not, so rated mode measures skill without disturbing the schedule; exact repeats
 *   do not either, because the answer was just shown.
 * - EV-loss aggregates and leaks count only decisions with weight > 0. Exact repeats stay in the
 *   per-decision list (with their weight) and in each session's `answered` count.
 * - Re-grading (opts.regrade) replaces grade / evLoss / bestId everywhere: ratings, difficulty,
 *   FSRS and stats. A re-grade result with an unknown grade or a non-finite loss is ignored.
 * - EV losses below 0 are counted as 0.
 */
import {
  resolveSettings,
  sortEvents,
  type DecisionDims,
  type DecisionEvent,
  type DecisionMode,
  type DecisionVariant,
  type FlagEvent,
  type PokerEvent,
} from '../data/events';
import { effectiveWeight, isEvent } from '../data/events';
import type { ActionId, Grade } from '../strategy/types';
import { DEFAULT_TAU, gradeScore, newRating, rateDecision, type GlickoRating } from './glicko2';
import { DEFAULT_DIFFICULTY_SEED, newDifficulty, spotOpponent, updateDifficulty, type Difficulty } from './difficulty';
import { newConceptState, scheduleConcept, type ConceptState } from './fsrs';

export const DAY_MS = 86_400_000;

/** Dimensions that get their own rating. */
export type RatingDim = 'module' | 'position' | 'matchup' | 'boardType' | 'node';
export const RATING_DIMS: readonly RatingDim[] = ['module', 'position', 'matchup', 'boardType', 'node'];
/** Dimensions with EV-loss breakdowns (rating dims plus hand group). */
export type StatDim = RatingDim | 'handGroup';
export const STAT_DIMS: readonly StatDim[] = [...RATING_DIMS, 'handGroup'];

export interface RatingPoint {
  t: number;
  rating: number;
  rd: number;
}

export interface RatingTrack {
  rating: GlickoRating;
  /** Time of the last weighted decision (for idle RD growth); null before the first. */
  lastT: number | null;
  /** One point per weighted decision. */
  history: RatingPoint[];
  /** Number of weighted decisions. */
  games: number;
}

export interface GradedValues {
  grade: Grade;
  evLoss: number;
  bestId: ActionId;
}

export interface DecisionRecord {
  id: string;
  t: number;
  sessionId: string;
  conceptKey: string;
  dims: DecisionDims;
  chosen: ActionId;
  grade: Grade;
  evLoss: number;
  bestId: ActionId;
  mode: DecisionMode;
  variant: DecisionVariant;
  weight: number;
  /** True if the decision counts in ratings and EV-loss stats (weight > 0). */
  counted: boolean;
}

/** EV-loss aggregate over a set of counted decisions. */
export interface EvAgg {
  n: number;
  evLoss: number;
  best: number;
  acceptable: number;
  mistake: number;
  firstT: number;
  lastT: number;
}

export interface SessionAgg extends EvAgg {
  sessionId: string;
  /** All decisions answered in the session, including exact repeats. */
  answered: number;
  startT: number | null;
  endT: number | null;
  settings?: Record<string, unknown>;
  summary?: Record<string, unknown>;
}

export interface Leak {
  conceptKey: string;
  /** Recency-weighted bb lost (each decision's loss halves every half-life). */
  score: number;
  n: number;
  evLoss: number;
  avgEvLoss: number;
  lastT: number;
  dims: DecisionDims;
  /** Mean loss of the last N decisions vs the N before; null when there are fewer than 2N. */
  improving: boolean | null;
  recentAvg: number | null;
  previousAvg: number | null;
}

export interface RegradeChange {
  id: string;
  before: GradedValues;
  after: GradedValues;
}

export interface DeriveOptions {
  /** Re-grade a decision against current content; null keeps the stored values. */
  regrade?: (event: DecisionEvent) => GradedValues | null;
  /** Starting difficulty for a concept, taken at its first decision. Default 1500. */
  seedDifficulty?: (conceptKey: string, event: DecisionEvent) => number;
  /** Reference time for recency weighting. Default: time of the last event. */
  now?: number;
  /** Leak recency half-life in days. Default 14. */
  leakHalfLifeDays?: number;
  /** N for the leak "improving" comparison (last N vs previous N). Default 10. */
  leakWindow?: number;
  /** Glicko-2 tau. Default 0.5. */
  tau?: number;
}

export interface DerivedState {
  fsrs: Map<string, ConceptState>;
  ratings: {
    overall: RatingTrack;
    dims: Record<RatingDim, Map<string, RatingTrack>>;
  };
  /** Concept difficulty (seed and current rating). */
  difficulty: Map<string, Difficulty>;
  /** Every decision in replay order, including weight-0 repeats. */
  decisions: DecisionRecord[];
  evLoss: {
    total: EvAgg;
    bySession: Map<string, SessionAgg>;
    byConcept: Map<string, EvAgg>;
    byDim: Record<StatDim, Map<string, EvAgg>>;
  };
  leaks: Leak[];
  flags: FlagEvent[];
  settings: Record<string, unknown>;
  regraded: RegradeChange[];
  /** Reference time used for recency (opts.now or the last event's time; 0 for an empty log). */
  now: number;
  /** Number of distinct valid events replayed. */
  eventCount: number;
}

const newTrack = (): RatingTrack => ({ rating: newRating(), lastT: null, history: [], games: 0 });

const newAgg = (): EvAgg => ({ n: 0, evLoss: 0, best: 0, acceptable: 0, mistake: 0, firstT: Infinity, lastT: -Infinity });

function addToAgg(a: EvAgg, t: number, grade: Grade, evLoss: number): void {
  a.n++;
  a.evLoss += evLoss;
  a[grade]++;
  if (t < a.firstT) a.firstT = t;
  if (t > a.lastT) a.lastT = t;
}

function getOr<K, V>(m: Map<K, V>, k: K, make: () => V): V {
  let v = m.get(k);
  if (v === undefined) {
    v = make();
    m.set(k, v);
  }
  return v;
}

/** A usable re-grade result: known grade, finite EV loss and a best action. */
const isGraded = (r: GradedValues | null | undefined): r is GradedValues =>
  !!r &&
  (r.grade === 'best' || r.grade === 'acceptable' || r.grade === 'mistake') &&
  typeof r.evLoss === 'number' &&
  Number.isFinite(r.evLoss) &&
  typeof r.bestId === 'string';

const sameGrade = (a: GradedValues, b: GradedValues): boolean =>
  a.grade === b.grade && a.bestId === b.bestId && Math.abs(a.evLoss - b.evLoss) <= 1e-9;

function newSession(sessionId: string): SessionAgg {
  return { ...newAgg(), sessionId, answered: 0, startT: null, endT: null };
}

/** Replays the log and returns all derived progress state. Input order does not matter. */
export function deriveState(events: readonly unknown[], opts: DeriveOptions = {}): DerivedState {
  const tau = opts.tau ?? DEFAULT_TAU;

  // Keep only valid events of the current schema, sort, then de-duplicate by id (re-synced copies).
  // Sorting first means that if two different payloads ever share an id, the earlier one (by t)
  // wins whatever the input order, so the replay stays deterministic.
  const valid: PokerEvent[] = [];
  for (const e of events) if (isEvent(e)) valid.push(e);
  const seen = new Set<string>();
  const sorted: PokerEvent[] = [];
  for (const e of sortEvents(valid)) {
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    sorted.push(e);
  }

  const fsrsStates = new Map<string, ConceptState>();
  const overall = newTrack();
  const dimTracks = {} as Record<RatingDim, Map<string, RatingTrack>>;
  for (const d of RATING_DIMS) dimTracks[d] = new Map();
  const difficulty = new Map<string, Difficulty>();
  const decisions: DecisionRecord[] = [];
  const total = newAgg();
  const bySession = new Map<string, SessionAgg>();
  const byConcept = new Map<string, EvAgg>();
  const byDim = {} as Record<StatDim, Map<string, EvAgg>>;
  for (const d of STAT_DIMS) byDim[d] = new Map();
  const flags: FlagEvent[] = [];
  const regraded: RegradeChange[] = [];
  // Per-concept loss series for leaks (counted decisions only).
  const leakT = new Map<string, number[]>();
  const leakLoss = new Map<string, number[]>();
  const leakDims = new Map<string, DecisionDims>();

  const updateTrack = (track: RatingTrack, t: number, opp: { r: number; rd: number }, score: number, w: number) => {
    track.rating = rateDecision(track.rating, track.lastT, t, opp, score, w, tau);
    track.lastT = t;
    track.games++;
    track.history.push({ t, rating: track.rating.r, rd: track.rating.rd });
  };

  for (const e of sorted) {
    switch (e.kind) {
      case 'decision': {
        // EV loss is never negative; tiny negative values (float noise) or bad data count as 0.
        const stored: GradedValues = { grade: e.grade, evLoss: Math.max(0, e.evLoss), bestId: e.bestId };
        let g = stored;
        if (opts.regrade) {
          const r = opts.regrade(e);
          if (isGraded(r)) {
            const after: GradedValues = { grade: r.grade, evLoss: Math.max(0, r.evLoss), bestId: r.bestId };
            if (!sameGrade(stored, after)) {
              g = after;
              regraded.push({ id: e.id, before: stored, after });
            }
          }
        }
        const w = effectiveWeight(e);
        const counted = w > 0;
        const ck = e.conceptKey;

        let diff = difficulty.get(ck);
        if (!diff) {
          // A bad seed (NaN, Infinity) would turn every rating into NaN for the rest of the replay.
          const seed = opts.seedDifficulty ? opts.seedDifficulty(ck, e) : DEFAULT_DIFFICULTY_SEED;
          diff = newDifficulty(Number.isFinite(seed) ? seed : DEFAULT_DIFFICULTY_SEED);
          difficulty.set(ck, diff);
        }

        if (counted) {
          const score = gradeScore(g.grade);
          const opp = spotOpponent(diff);
          const playerBefore = overall.rating;
          updateTrack(overall, e.t, opp, score, w);
          for (const d of RATING_DIMS) {
            const value = e.dims[d];
            if (value === undefined || value === '') continue;
            updateTrack(getOr(dimTracks[d], value, newTrack), e.t, opp, score, w);
          }
          difficulty.set(ck, updateDifficulty(diff, playerBefore, score, w));
        }

        if (e.mode === 'practice' && (e.variant === 'new' || e.variant === 'review')) {
          const prev = fsrsStates.get(ck) ?? newConceptState(ck, e.t);
          fsrsStates.set(ck, scheduleConcept(prev, g.grade, e.t));
        }

        decisions.push({
          id: e.id,
          t: e.t,
          sessionId: e.sessionId,
          conceptKey: ck,
          dims: e.dims,
          chosen: e.chosen,
          grade: g.grade,
          evLoss: g.evLoss,
          bestId: g.bestId,
          mode: e.mode,
          variant: e.variant,
          weight: w,
          counted,
        });

        const sess = getOr(bySession, e.sessionId, () => newSession(e.sessionId));
        sess.answered++;
        if (counted) {
          addToAgg(total, e.t, g.grade, g.evLoss);
          addToAgg(sess, e.t, g.grade, g.evLoss);
          addToAgg(getOr(byConcept, ck, newAgg), e.t, g.grade, g.evLoss);
          for (const d of STAT_DIMS) {
            const value = e.dims[d];
            if (value === undefined || value === '') continue;
            addToAgg(getOr(byDim[d], value, newAgg), e.t, g.grade, g.evLoss);
          }
          getOr(leakT, ck, () => []).push(e.t);
          getOr(leakLoss, ck, () => []).push(g.evLoss);
          leakDims.set(ck, e.dims);
        }
        break;
      }
      case 'flag':
        flags.push(e);
        break;
      case 'session_start': {
        const s = getOr(bySession, e.sessionId, () => newSession(e.sessionId));
        s.startT = e.t;
        s.settings = e.settings;
        break;
      }
      case 'session_end': {
        const s = getOr(bySession, e.sessionId, () => newSession(e.sessionId));
        s.endT = e.t;
        s.summary = e.summary;
        break;
      }
      case 'setting':
        break;
    }
  }

  const now = opts.now ?? (sorted.length ? sorted[sorted.length - 1].t : 0);
  const leaks = computeLeaks(leakT, leakLoss, leakDims, now, opts.leakHalfLifeDays ?? 14, opts.leakWindow ?? 10);

  return {
    fsrs: fsrsStates,
    ratings: { overall, dims: dimTracks },
    difficulty,
    decisions,
    evLoss: { total, bySession, byConcept, byDim },
    leaks,
    flags,
    settings: resolveSettings(sorted),
    regraded,
    now,
    eventCount: sorted.length,
  };
}

function mean(xs: readonly number[], from: number, to: number): number {
  let s = 0;
  for (let i = from; i < to; i++) s += xs[i];
  return s / (to - from);
}

function computeLeaks(
  times: Map<string, number[]>,
  losses: Map<string, number[]>,
  dims: Map<string, DecisionDims>,
  now: number,
  halfLifeDays: number,
  window: number,
): Leak[] {
  const halfLifeMs = halfLifeDays * DAY_MS;
  const out: Leak[] = [];
  for (const [ck, ts] of times) {
    const ls = losses.get(ck)!;
    let score = 0;
    let sum = 0;
    for (let i = 0; i < ts.length; i++) {
      const age = Math.max(0, now - ts[i]);
      score += ls[i] * Math.pow(0.5, age / halfLifeMs);
      sum += ls[i];
    }
    if (score <= 0) continue;
    const n = ts.length;
    let recentAvg: number | null = null;
    let previousAvg: number | null = null;
    let improving: boolean | null = null;
    if (window > 0 && n >= 2 * window) {
      recentAvg = mean(ls, n - window, n);
      previousAvg = mean(ls, n - 2 * window, n - window);
      improving = recentAvg < previousAvg;
    }
    out.push({
      conceptKey: ck,
      score,
      n,
      evLoss: sum,
      avgEvLoss: sum / n,
      lastT: ts[n - 1],
      dims: dims.get(ck)!,
      improving,
      recentAvg,
      previousAvg,
    });
  }
  out.sort((a, b) => b.score - a.score || (a.conceptKey < b.conceptKey ? -1 : a.conceptKey > b.conceptKey ? 1 : 0));
  return out;
}

// ---------------------------------------------------------------------------------------------
// EV-loss helpers for charts.

export type Period = 'day' | 'week' | 'month';

export interface Bucket {
  /** Local calendar label of the bucket start: "2026-12-14" (day/week) or "2026-12" (month). */
  key: string;
  /** Bucket start as ms epoch (local midnight expressed in UTC). */
  start: number;
  n: number;
  evLoss: number;
  /** bb lost per 100 decisions. */
  bbPer100: number;
}

/** bb lost per 100 decisions. */
export const bbPer100 = (evLoss: number, n: number): number => (n > 0 ? (100 * evLoss) / n : 0);

const pad2 = (n: number): string => (n < 10 ? `0${n}` : `${n}`);

/**
 * Local time offset from UTC in minutes (e.g. +60 for CET). Either a fixed number, or a function of
 * the instant so daylight saving time is respected; in a browser:
 * `(t) => -new Date(t).getTimezoneOffset()`.
 */
export type UtcOffset = number | ((t: number) => number);

const offsetMs = (o: UtcOffset, t: number): number => (typeof o === 'number' ? o : o(t)) * 60_000;

/**
 * Start of the local day / week / month containing t. Weeks start on Monday. With a function
 * offset, the offset is read at t (to find the local calendar date) and again at the local
 * midnight that starts the bucket, which can differ when the clocks changed in between.
 */
export function bucketStart(t: number, period: Period, utcOffsetMinutes: UtcOffset = 0): { key: string; start: number } {
  const offT = offsetMs(utcOffsetMinutes, t);
  const d = new Date(t + offT); // read with UTC getters = local wall-clock time
  let y = d.getUTCFullYear();
  let m = d.getUTCMonth();
  let day = d.getUTCDate();
  if (period === 'week') {
    const dow = (d.getUTCDay() + 6) % 7; // Monday = 0
    const monday = new Date(Date.UTC(y, m, day - dow));
    y = monday.getUTCFullYear();
    m = monday.getUTCMonth();
    day = monday.getUTCDate();
  } else if (period === 'month') {
    day = 1;
  }
  const localMidnight = Date.UTC(y, m, day);
  let start = localMidnight - offT;
  if (typeof utcOffsetMinutes === 'function') {
    // Start from yesterday's offset to choose the earlier midnight on a repeated hour.
    start = localMidnight - offsetMs(utcOffsetMinutes, start - DAY_MS);
    const localTime = (utc: number) => utc + offsetMs(utcOffsetMinutes, utc);
    if (localTime(start) !== localMidnight) {
      // The offset changed. Midnight may not exist, so find the first instant of the local date.
      let lo = start - DAY_MS;
      let hi = start + DAY_MS;
      while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        if (localTime(mid) < localMidnight) lo = mid;
        else hi = mid;
      }
      start = hi;
    }
  }
  const key = period === 'month' ? `${y}-${pad2(m + 1)}` : `${y}-${pad2(m + 1)}-${pad2(day)}`;
  return { key, start };
}

/** Groups counted decisions into local day / week / month buckets, oldest first. */
export function bucketDecisions(
  decisions: readonly DecisionRecord[],
  period: Period,
  utcOffsetMinutes: UtcOffset = 0,
): Bucket[] {
  // Keyed by the local calendar label, so one local week or month is one bucket across a clock change.
  const map = new Map<string, Bucket>();
  for (const d of decisions) {
    if (!d.counted) continue;
    const { key, start } = bucketStart(d.t, period, utcOffsetMinutes);
    let b = map.get(key);
    if (!b) {
      b = { key, start, n: 0, evLoss: 0, bbPer100: 0 };
      map.set(key, b);
    }
    b.n++;
    b.evLoss += d.evLoss;
  }
  const out = [...map.values()].sort((a, b) => a.start - b.start);
  for (const b of out) b.bbPer100 = bbPer100(b.evLoss, b.n);
  return out;
}

export interface Trend {
  slope: number;
  intercept: number;
  n: number;
}

/** Ordinary least-squares line y = intercept + slope * x. Null with fewer than 2 distinct x. */
export function linearTrend(xs: ArrayLike<number>, ys: ArrayLike<number>): Trend | null {
  const n = Math.min(xs.length, ys.length);
  if (n < 2) return null;
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < n; i++) {
    sx += xs[i];
    sy += ys[i];
  }
  const mx = sx / n;
  const my = sy / n;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx;
    sxx += dx * dx;
    sxy += dx * (ys[i] - my);
  }
  if (sxx === 0) return null;
  const slope = sxy / sxx;
  return { slope, intercept: my - slope * mx, n };
}

/** Trend of bb/100 across buckets (x = bucket index). */
export function bucketTrend(buckets: readonly Bucket[]): Trend | null {
  return linearTrend(
    buckets.map((_, i) => i),
    buckets.map((b) => b.bbPer100),
  );
}

export interface EvLossTrend extends Trend {
  /** Fitted bb/100 at the first and at the last counted decision. */
  bbPer100Start: number;
  bbPer100End: number;
}

/**
 * Least-squares trend of EV loss per decision against decision number (counted decisions only),
 * expressed as bb lost per 100 decisions at the start and at the end of the fitted line.
 */
export function evLossTrend(decisions: readonly DecisionRecord[]): EvLossTrend | null {
  const ys: number[] = [];
  for (const d of decisions) if (d.counted) ys.push(d.evLoss);
  const xs = ys.map((_, i) => i);
  const tr = linearTrend(xs, ys);
  if (!tr) return null;
  return {
    ...tr,
    bbPer100Start: 100 * tr.intercept,
    bbPer100End: 100 * (tr.intercept + tr.slope * (ys.length - 1)),
  };
}

/** Points for a rolling bb/100 chart over the last `window` counted decisions. */
export function rollingBbPer100(decisions: readonly DecisionRecord[], window = 100): { t: number; bbPer100: number }[] {
  const out: { t: number; bbPer100: number }[] = [];
  const losses: number[] = [];
  let sum = 0;
  for (const d of decisions) {
    if (!d.counted) continue;
    losses.push(d.evLoss);
    sum += d.evLoss;
    if (losses.length > window) sum -= losses[losses.length - 1 - window];
    // The running sum drifts by float rounding; never let it show as a tiny negative loss.
    out.push({ t: d.t, bbPer100: bbPer100(Math.max(0, sum), Math.min(window, losses.length)) });
  }
  return out;
}
