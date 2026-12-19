/**
 * Progress is stored as an append-only event log. Ratings, FSRS state and EV-loss stats are never
 * stored; they are derived by replaying the log (src/learn/derive.ts). Two devices' logs merge by
 * taking the union of event ids, so every event must be immutable once written.
 *
 * Versioning: every event carries `schemaVersion`. New fields may be added as optional without a
 * bump; a breaking change bumps the version and derive learns to read both.
 */
import type { StrategyResult, ActionId, Confidence, Grade, Module, NodeId, Seat, Spot, Street } from '../strategy/types';

export const SCHEMA_VERSION = 1 as const;

/** Fields shared by every event. */
export interface EventBase {
  /** Random UUID, unique across devices. */
  id: string;
  /** Creation time, ms since epoch. */
  t: number;
  /** Device id of the device that wrote the event. */
  device: string;
  sessionId: string;
  schemaVersion: number;
  /** Content version (strategy model + ranges) in force when the event was written. */
  contentVersion: string;
}

/** Practice decisions feed FSRS; rated decisions only feed the rating. */
export type DecisionMode = 'practice' | 'rated';

/**
 * Why the spot was shown:
 * - new: a concept seen for the first time (practice)
 * - review: an FSRS review of a concept seen before (practice)
 * - relearn_exact: the exact same spot again right after a mistake (no rating or FSRS effect)
 * - rated: a rated-mode spot
 */
export type DecisionVariant = 'new' | 'review' | 'relearn_exact' | 'rated';

/** Rating weight: exact repeat 0, fresh practice spot 0.5, rated spot 1. */
export type DecisionWeight = 0 | 0.5 | 1;

/** Dimensions a decision is filed under for ratings and EV-loss breakdowns. */
export interface DecisionDims {
  module: Module;
  node: NodeId;
  /** Hero seat. */
  position: Seat;
  /** e.g. "BTNvBB". */
  matchup: string;
  boardType?: string;
  handGroup?: string;
}

export interface DecisionEvent extends EventBase {
  kind: 'decision';
  spot: Spot;
  conceptKey: string;
  dims: DecisionDims;
  chosen: ActionId;
  grade: Grade;
  /** bb lost vs the best action (>= 0). */
  evLoss: number;
  source?: StrategyResult['source'];
  bestId: ActionId;
  confidence: Confidence;
  answerMs: number;
  mode: DecisionMode;
  variant: DecisionVariant;
  weight: DecisionWeight;
  /** True if the decision was made with guided hints shown. */
  guided: boolean;
  /** Set when the decision is part of a full-hand run. */
  fullHandId?: string;
  street?: Street;
}

/** "This spot looks wrong" report, reviewed later against the content. */
export interface FlagEvent extends EventBase {
  kind: 'flag';
  spotId: string;
  spot: Spot;
  note: string;
  chosen?: ActionId;
}

export interface SessionStartEvent extends EventBase {
  kind: 'session_start';
  settings: Record<string, unknown>;
}

export interface SessionEndEvent extends EventBase {
  kind: 'session_end';
  summary: Record<string, unknown>;
}

/** A user setting. The latest event per key wins (by t, then id). */
export interface SettingEvent extends EventBase {
  kind: 'setting';
  key: string;
  value: unknown;
}

export type PokerEvent = DecisionEvent | FlagEvent | SessionStartEvent | SessionEndEvent | SettingEvent;
export type EventKind = PokerEvent['kind'];

/** Distributes Omit over the union so each event type keeps its own fields. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** An event without the base fields; `createEvent` fills them in. */
export type EventBody = DistributiveOmit<PokerEvent, keyof EventBase>;

export interface EventContext {
  device: string;
  sessionId: string;
  contentVersion: string;
}

export const newEventId = (): string => crypto.randomUUID();

/** Builds a full event from its body plus device/session context. */
export function createEvent<B extends EventBody>(
  body: B,
  ctx: EventContext,
  t: number = Date.now(),
  id: string = newEventId(),
): B & EventBase {
  return {
    ...body,
    id,
    t,
    device: ctx.device,
    sessionId: ctx.sessionId,
    schemaVersion: SCHEMA_VERSION,
    contentVersion: ctx.contentVersion,
  };
}

/** Rating weight implied by mode and variant (stored on the event so replays never recompute it). */
export function weightFor(mode: DecisionMode, variant: DecisionVariant): DecisionWeight {
  if (variant === 'relearn_exact') return 0;
  return mode === 'rated' ? 1 : 0.5;
}

/**
 * Weight a stored decision carries in the rating replay. Guided questions can hint at the answer,
 * so a rated decision made with them (possible before Rated always played Quick) counts like
 * practice.
 */
export function effectiveWeight(e: Pick<DecisionEvent, 'weight' | 'mode' | 'guided'>): number {
  const w = Math.min(1, Math.max(0, e.weight));
  return e.mode === 'rated' && e.guided ? Math.min(w, weightFor('practice', 'new')) : w;
}

const KINDS: ReadonlySet<string> = new Set<EventKind>(['decision', 'flag', 'session_start', 'session_end', 'setting']);
const GRADES: ReadonlySet<string> = new Set<Grade>(['best', 'acceptable', 'mistake']);
const VARIANTS: ReadonlySet<string> = new Set<DecisionVariant>(['new', 'review', 'relearn_exact', 'rated']);

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null;
const isStr = (x: unknown): x is string => typeof x === 'string';
const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/**
 * Valid base fields and some string kind. Used when storing or syncing so events written by a newer
 * app version (unknown kinds or schema versions) are kept, not dropped.
 */
export function isEventLike(x: unknown): x is EventBase & { kind: string } {
  return (
    isObj(x) &&
    isStr(x.id) &&
    x.id.length > 0 &&
    isNum(x.t) &&
    isStr(x.device) &&
    isStr(x.sessionId) &&
    isNum(x.schemaVersion) &&
    isStr(x.contentVersion) &&
    isStr(x.kind)
  );
}

/** A known event of the current schema with its required fields present. */
export function isEvent(x: unknown): x is PokerEvent {
  if (!isEventLike(x) || x.schemaVersion !== SCHEMA_VERSION || !KINDS.has(x.kind)) return false;
  const e = x as unknown as Record<string, unknown>;
  switch (x.kind) {
    case 'decision':
      return (
        isObj(e.spot) &&
        isStr(e.conceptKey) &&
        isObj(e.dims) &&
        isStr(e.chosen) &&
        isStr(e.grade) &&
        GRADES.has(e.grade) &&
        isNum(e.evLoss) &&
        isStr(e.bestId) &&
        isNum(e.weight) &&
        isStr(e.variant) &&
        VARIANTS.has(e.variant) &&
        (e.mode === 'practice' || e.mode === 'rated')
      );
    case 'flag':
      return isStr(e.spotId) && isObj(e.spot) && isStr(e.note);
    case 'session_start':
      return isObj(e.settings);
    case 'session_end':
      return isObj(e.summary);
    case 'setting':
      return isStr(e.key) && 'value' in e;
    default:
      return false;
  }
}

/** Total order on events: by time, then id (plain code-unit comparison, never locale-dependent). */
export function compareEvents(a: { t: number; id: string }, b: { t: number; id: string }): number {
  if (a.t !== b.t) return a.t - b.t;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Sorted copy (by t, then id). Deterministic for any input order. */
export function sortEvents<E extends { t: number; id: string }>(events: readonly E[]): E[] {
  return events.slice().sort(compareEvents);
}

/**
 * Union by id of any number of logs, sorted. If two different copies ever share an id, the earlier
 * one (by t) is kept, whatever the order of the lists.
 */
export function mergeEventLists<E extends { t: number; id: string }>(...lists: readonly (readonly E[])[]): E[] {
  const seen = new Set<string>();
  const out: E[] = [];
  for (const e of sortEvents(lists.flat())) {
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    out.push(e);
  }
  return out;
}

/** Current value of every setting: last writer wins by (t, id). */
export function resolveSettings(events: readonly PokerEvent[]): Record<string, unknown> {
  const latest = new Map<string, SettingEvent>();
  for (const e of events) {
    if (e.kind !== 'setting') continue;
    const prev = latest.get(e.key);
    if (!prev || compareEvents(prev, e) < 0) latest.set(e.key, e);
  }
  const out: Record<string, unknown> = {};
  for (const [k, e] of latest) out[k] = e.value;
  return out;
}
