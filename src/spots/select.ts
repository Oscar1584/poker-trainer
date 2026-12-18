import type { DecisionRecord, DerivedState, UtcOffset } from '../learn/derive';
import { bucketStart, DAY_MS } from '../learn/derive';
import { dueConcepts } from '../learn/fsrs';
import type { Rng } from '../core/rng';
import { pickWeighted } from '../core/rng';
import type { Variant } from '../session/types';
import type { StrategyResult } from '../strategy/types';
import { type ConceptFilter, matchesFilter, parseConceptKey } from './concepts';
import { curriculum as curriculumFor, curriculumIndex } from './curriculum';
import type { GeneratedSpot } from './generate';

/*
 * Spot selection for a session.
 * - Practice: concepts due in FSRS plus new concepts from the curriculum (up to an optional
 *   new-per-day limit), interleaved. The controller shuffles both lists, so sessions start on a
 *   random spot, and refills the queue with random known concepts when it runs out (no limit set). After a mistake the
 *   exact same spot comes back 5-10 spots later (variant 'relearn_exact', weight 0).
 * - Rated: fresh spots from concepts already introduced in practice, weighted towards the positions,
 *   board types and concepts seen least recently in rated play.
 * - Instructiveness: postflop spots whose best and second-best actions are neither trivially far
 *   apart nor a coin flip are preferred (cheap re-draw, at most 3 tries, in the controller).
 */

export interface QueueItem {
  /** Unique within the session. */
  uid: string;
  conceptKey: string;
  variant: Variant;
  /** Set for exact repeats: the spot to show again, with its strategy when known. */
  repeat?: { generated: GeneratedSpot; result?: StrategyResult; repeats: number };
}

export interface PracticePlanInput {
  derived: DerivedState;
  now: number;
  /** Optional cap on new concepts today; unset = no cap. */
  newPerDay?: number;
  filter?: ConceptFilter;
  utcOffsetMinutes?: UtcOffset;
  /** Override for tests; default = the curriculum of the available modules. */
  curriculum?: readonly string[];
}

export interface PracticePlan {
  /** Due concepts, most overdue first. */
  due: string[];
  /** New concepts for today, in curriculum order. */
  fresh: string[];
  /** Further new concepts beyond today's limit, in curriculum order. */
  moreNew: string[];
  /** Distinct concepts introduced today before this plan was made. */
  introducedToday: number;
  /** Concepts already introduced in practice. */
  introduced: Set<string>;
  /** Every curriculum concept that matches the filter. */
  pool: string[];
}

/** Start of the local day containing `now`. */
export const dayStartOf = (now: number, utcOffsetMinutes: UtcOffset = 0): number => bucketStart(now, 'day', utcOffsetMinutes).start;

/** Concepts introduced (first practice decision with variant 'new') since `since`. */
export function newIntroducedSince(decisions: readonly DecisionRecord[], since: number): Set<string> {
  const out = new Set<string>();
  for (const d of decisions) if (d.mode === 'practice' && d.variant === 'new' && d.t >= since) out.add(d.conceptKey);
  return out;
}

export function planPractice(input: PracticePlanInput): PracticePlan {
  const { derived, now, filter } = input;
  const cur = input.curriculum ?? curriculumFor(filter);
  const inCurriculum = new Set(cur);
  const introduced = new Set(derived.fsrs.keys());
  const due = dueConcepts(derived.fsrs.values(), now)
    .map((s) => s.conceptKey)
    .filter((k) => inCurriculum.has(k) && matchesFilter(k, filter));
  const today = newIntroducedSince(derived.decisions, dayStartOf(now, input.utcOffsetMinutes));
  const left = input.newPerDay === undefined ? Infinity : Math.max(0, input.newPerDay - today.size);
  const pool = cur.filter((k) => matchesFilter(k, filter));
  const notYet = pool.filter((k) => !introduced.has(k));
  return { due, fresh: notYet.slice(0, left), moreNew: notYet.slice(left), introducedToday: today.size, introduced, pool };
}

/** Due and new concepts spread evenly through one list. */
export function interleave(due: readonly string[], fresh: readonly string[]): { conceptKey: string; variant: Variant }[] {
  const out: { conceptKey: string; variant: Variant }[] = [];
  const total = due.length + fresh.length;
  let i = 0;
  let j = 0;
  for (let k = 0; k < total; k++) {
    const wantNew = j < fresh.length && (i >= due.length || Math.floor(((k + 1) * fresh.length) / total) > j);
    if (wantNew) out.push({ conceptKey: fresh[j++], variant: 'new' });
    else out.push({ conceptKey: due[i++], variant: 'review' });
  }
  return out;
}

export const RELEARN_MIN_GAP = 5;
export const RELEARN_MAX_GAP = 10;
/** An exact repeat that is answered wrong again comes back at most this many times. */
export const RELEARN_MAX_REPEATS = 2;

export class PracticeQueue {
  private pending: QueueItem[] = [];
  private seq = 0;
  private readonly rng: Rng;

  constructor(items: { conceptKey: string; variant: Variant }[], rng: Rng) {
    this.rng = rng;
    for (const it of items) this.pending.push({ uid: this.uid(), ...it });
  }

  private uid(): string {
    return `q${this.seq++}`;
  }

  get length(): number {
    return this.pending.length;
  }
  peek(): QueueItem | undefined {
    return this.pending[0];
  }
  next(): QueueItem | null {
    return this.pending.shift() ?? null;
  }
  /** Concept keys still waiting (fresh variants only). */
  pendingConcepts(): string[] {
    return this.pending.filter((p) => !p.repeat).map((p) => p.conceptKey);
  }

  appendNew(keys: readonly string[]): void {
    this.append(keys, 'new');
  }

  append(keys: readonly string[], variant: Variant): void {
    for (const k of keys) this.pending.push({ uid: this.uid(), conceptKey: k, variant });
  }

  /**
   * After a mistake: the exact same spot comes back after `gap` (5-10) more spots. If fewer spots are
   * left it goes to the end of the queue. Returns the gap, or -1 if it has come back often enough.
   */
  requeueExact(conceptKey: string, generated: GeneratedSpot, result?: StrategyResult, repeats = 0): number {
    if (repeats >= RELEARN_MAX_REPEATS) return -1;
    const gap = RELEARN_MIN_GAP + Math.floor(this.rng() * (RELEARN_MAX_GAP - RELEARN_MIN_GAP + 1));
    const item: QueueItem = { uid: this.uid(), conceptKey, variant: 'relearn_exact', repeat: { generated, result, repeats: repeats + 1 } };
    // `gap` spots after the one just answered: gap - 1 spots are shown in between.
    const at = Math.min(gap - 1, this.pending.length);
    this.pending.splice(at, 0, item);
    return gap;
  }
}

// ---------------------------------------------------------------------------------------------
// Rated mode

/** Concepts introduced in practice that pass the filter and belong to an available module. */
export function ratedCandidates(derived: DerivedState, filter?: ConceptFilter): string[] {
  const out: string[] = [];
  for (const k of derived.fsrs.keys()) if (curriculumIndex(k) !== Infinity && matchesFilter(k, filter)) out.push(k);
  return out.sort((a, b) => curriculumIndex(a) - curriculumIndex(b));
}

/** Coverage boost from the time since something was last seen (never seen = the maximum, 4). */
export const coverageBoost = (ageMs: number | null): number => (ageMs === null ? 4 : 1 + 3 * (1 - Math.exp(-Math.max(0, ageMs) / (3 * DAY_MS))));

export class RatedPicker {
  private readonly lastPos = new Map<string, number>();
  private readonly lastBoard = new Map<string, number>();
  private readonly lastConcept = new Map<string, number>();
  private lastPicked: string | null = null;

  constructor(
    private readonly candidates: readonly string[],
    history: readonly DecisionRecord[],
    private readonly rng: Rng,
  ) {
    for (const d of history) if (d.mode === 'rated') this.record(d.conceptKey, d.t);
    this.lastPicked = null;
  }

  private static boardKey(key: string): string {
    const p = parseConceptKey(key);
    return p.boardType ?? p.turnTag ?? p.module;
  }

  record(key: string, t: number): void {
    const p = parseConceptKey(key);
    this.lastPos.set(p.hero, Math.max(t, this.lastPos.get(p.hero) ?? -Infinity));
    const b = RatedPicker.boardKey(key);
    this.lastBoard.set(b, Math.max(t, this.lastBoard.get(b) ?? -Infinity));
    this.lastConcept.set(key, Math.max(t, this.lastConcept.get(key) ?? -Infinity));
    this.lastPicked = key;
  }

  weight(key: string, now: number): number {
    const age = (m: Map<string, number>, k: string) => (m.has(k) ? now - m.get(k)! : null);
    const p = parseConceptKey(key);
    let w = coverageBoost(age(this.lastPos, p.hero)) * coverageBoost(age(this.lastBoard, RatedPicker.boardKey(key))) * coverageBoost(age(this.lastConcept, key));
    if (key === this.lastPicked) w *= 0.1;
    return w;
  }

  /** Next concept, or null if there is nothing introduced to rate. */
  next(now: number): string | null {
    if (!this.candidates.length) return null;
    const i = pickWeighted(
      this.rng,
      this.candidates.map((k) => this.weight(k, now)),
    );
    return this.candidates[i];
  }
}

// ---------------------------------------------------------------------------------------------
// Instructiveness

export const INSTRUCTIVE_BAND = { minGapPotShare: 0.02, maxGapPotShare: 0.25, floor: 0.15 } as const;

/**
 * 0..1: how instructive a postflop spot is from the gap between the best and second-best action,
 * relative to the pot. 1 inside the band, lower for coin flips and trivial decisions. Chart
 * (preflop) spots return 1: their instructiveness is handled when the hand is dealt.
 */
export function instructiveness(result: StrategyResult, pot: number): number {
  if (result.source === 'chart' || result.actions.length < 2) return 1;
  const evs = result.actions.map((a) => a.ev).sort((a, b) => b - a);
  const rel = (evs[0] - evs[1]) / Math.max(1, pot);
  const B = INSTRUCTIVE_BAND;
  if (rel < B.minGapPotShare) return Math.max(B.floor, rel / B.minGapPotShare);
  if (rel > B.maxGapPotShare) return Math.max(B.floor, B.maxGapPotShare / rel);
  return 1;
}
