import { describe, expect, it } from 'vitest';
import {
  createEvent,
  isEvent,
  isEventLike,
  mergeEventLists,
  resolveSettings,
  sortEvents,
  weightFor,
  type DecisionEvent,
  type DecisionMode,
  type DecisionVariant,
  type EventContext,
  type PokerEvent,
} from '../src/data/events';
import {
  bbPer100,
  bucketDecisions,
  bucketStart,
  bucketTrend,
  deriveState,
  evLossTrend,
  linearTrend,
  rollingBbPer100,
  type DerivedState,
} from '../src/learn/derive';
import { DIFFICULTY_CAP } from '../src/learn/difficulty';
import { mulberry32, shuffle, type Rng } from '../src/core/rng';
import type { Grade, Spot } from '../src/strategy/types';
import { SLOW } from './timing';

const MIN = 60_000;
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 1, 9); // Tuesday 2026-12-01 09:00 UTC

const ctxA: EventContext = { device: 'dev-A', sessionId: 's1', contentVersion: '1' };

function makeSpot(i: number): Spot {
  return {
    id: `spot-${i}`,
    node: 'flop_cbet',
    depth: 30,
    opener: 'BTN',
    defender: 'BB',
    hero: 'BTN',
    heroCards: [48, 44],
    board: [0, 17, 34],
    history: [],
    pot: 5.9,
    stacks: { BTN: 27.8, BB: 26.8 },
    toCall: 0,
  };
}

let idCounter = 0;
interface DecOpts {
  t: number;
  concept?: string;
  grade?: Grade;
  evLoss?: number;
  mode?: DecisionMode;
  variant?: DecisionVariant;
  ctx?: EventContext;
  boardType?: string;
  id?: string;
}
function decision(o: DecOpts): DecisionEvent {
  const mode = o.mode ?? 'practice';
  const variant = o.variant ?? 'review';
  const grade = o.grade ?? 'best';
  return createEvent(
    {
      kind: 'decision',
      spot: makeSpot(idCounter),
      conceptKey: o.concept ?? 'c1',
      dims: { module: 'flop', node: 'flop_cbet', position: 'BTN', matchup: 'BTNvBB', boardType: o.boardType ?? 'dry_A', handGroup: 'medium' },
      chosen: grade === 'best' ? 'bet:small' : 'check',
      grade,
      evLoss: o.evLoss ?? (grade === 'best' ? 0 : grade === 'acceptable' ? 0.05 : 0.4),
      bestId: 'bet:small',
      confidence: 'standard',
      answerMs: 4000,
      mode,
      variant,
      weight: weightFor(mode, variant),
      guided: false,
      street: 'flop',
    },
    o.ctx ?? ctxA,
    o.t,
    o.id ?? `e-${String(idCounter++).padStart(6, '0')}`,
  );
}

/** Random realistic log: several concepts, mixed modes, a few sessions over many days. */
function randomLog(rng: Rng, n: number, concepts = 20, ctx: EventContext = ctxA, prefix = 'r'): PokerEvent[] {
  const out: PokerEvent[] = [];
  let t = T0;
  for (let i = 0; i < n; i++) {
    t += Math.floor(rng() * 5 * MIN) + (rng() < 0.01 ? 3 * DAY : 0);
    const u = rng();
    const grade: Grade = u < 0.6 ? 'best' : u < 0.8 ? 'acceptable' : 'mistake';
    const v = rng();
    const variant: DecisionVariant = v < 0.2 ? 'new' : v < 0.7 ? 'review' : v < 0.8 ? 'relearn_exact' : 'rated';
    out.push(
      decision({
        t,
        concept: `c${Math.floor(rng() * concepts)}`,
        grade,
        evLoss: grade === 'best' ? 0 : rng() * (grade === 'mistake' ? 1.5 : 0.1),
        mode: variant === 'rated' ? 'rated' : 'practice',
        variant,
        boardType: rng() < 0.5 ? 'dry_A' : 'wet_low',
        ctx: { ...ctx, sessionId: `${prefix}-s${Math.floor(i / 50)}` },
        id: `${prefix}-${String(i).padStart(6, '0')}`,
      }),
    );
  }
  return out;
}

/** Comparable snapshot of the derived state (Maps to arrays, Dates to numbers). */
function snapshot(s: DerivedState): string {
  return JSON.stringify(s, (_k, v) => {
    if (v instanceof Map) return [...v.entries()];
    if (v instanceof Date) return v.getTime();
    if (v === Infinity || v === -Infinity) return String(v);
    return v;
  });
}

describe('events', () => {
  it('validates events and keeps unknown future kinds as event-like', () => {
    const e = decision({ t: T0 });
    expect(isEvent(e)).toBe(true);
    expect(isEvent({ ...e, grade: 'great' })).toBe(false);
    expect(isEvent({ ...e, id: undefined })).toBe(false);
    expect(isEvent(null)).toBe(false);
    const future = { ...e, kind: 'river_drill', schemaVersion: 2 };
    expect(isEvent(future)).toBe(false);
    expect(isEventLike(future)).toBe(true);
  });

  it('weights: exact repeat 0, practice 0.5, rated 1', () => {
    expect(weightFor('practice', 'relearn_exact')).toBe(0);
    expect(weightFor('practice', 'new')).toBe(0.5);
    expect(weightFor('practice', 'review')).toBe(0.5);
    expect(weightFor('rated', 'rated')).toBe(1);
  });

  it('sorts by t then id, independent of input order and locale', () => {
    const es = [
      decision({ t: 2, id: 'b' }),
      decision({ t: 1, id: 'z' }),
      decision({ t: 2, id: 'B' }),
      decision({ t: 2, id: 'a' }),
    ];
    const sorted = sortEvents(es);
    expect(sorted.map((e) => e.id)).toEqual(['z', 'B', 'a', 'b']);
    expect(es[0].id).toBe('b'); // copy, not in place
  });

  it('merging two device logs gives the union by id', () => {
    const rng = mulberry32(11);
    const a = randomLog(rng, 200, 10, { ...ctxA, device: 'A' }, 'A');
    const b = randomLog(rng, 150, 10, { ...ctxA, device: 'B' }, 'B');
    const shared = a.slice(0, 30); // already synced to B
    const merged = mergeEventLists(a, [...b, ...shared]);
    expect(merged.length).toBe(350);
    expect(new Set(merged.map((e) => e.id)).size).toBe(350);
    expect(mergeEventLists(b, a).map((e) => e.id)).toEqual(merged.map((e) => e.id));
    // Merging is idempotent.
    expect(mergeEventLists(merged, a, b).length).toBe(350);
    // Derived state of the merge does not depend on which side merged.
    expect(snapshot(deriveState(mergeEventLists(a, b)))).toBe(snapshot(deriveState(mergeEventLists(b, a))));
  });

  it('settings: last writer wins by t then id', () => {
    const s = (t: number, id: string, value: unknown) => createEvent({ kind: 'setting', key: 'theme', value }, ctxA, t, id);
    const es = [s(5, 'b', 'light'), s(5, 'a', 'dark'), s(3, 'z', 'blue'), createEvent({ kind: 'setting', key: 'sound', value: false }, ctxA, 1, 'x')];
    expect(resolveSettings(es)).toEqual({ theme: 'light', sound: false });
    expect(deriveState(shuffle(mulberry32(1), es.slice())).settings).toEqual({ theme: 'light', sound: false });
  });
});

describe('deriveState', () => {
  it('handles an empty log', () => {
    const s = deriveState([]);
    expect(s.ratings.overall.rating.r).toBe(1500);
    expect(s.decisions).toEqual([]);
    expect(s.leaks).toEqual([]);
    expect(s.now).toBe(0);
  });

  it('weight-0 decisions never change ratings or difficulty', () => {
    const rng = mulberry32(5);
    const base = randomLog(rng, 300).filter((e) => e.kind !== 'decision' || e.weight > 0);
    const repeats: PokerEvent[] = [];
    for (let i = 0; i < 100; i++) {
      repeats.push(
        decision({
          t: T0 + Math.floor(rng() * 40 * DAY),
          concept: `c${i % 7}`,
          grade: i % 2 ? 'mistake' : 'best',
          variant: 'relearn_exact',
          id: `rep-${i}`,
        }),
      );
    }
    const a = deriveState(base);
    const b = deriveState([...base, ...repeats], { now: a.now });
    expect(b.ratings.overall).toEqual(a.ratings.overall);
    expect(b.leaks).toEqual(a.leaks);
    expect(b.evLoss.total).toEqual(a.evLoss.total);
    expect(b.evLoss.byConcept).toEqual(a.evLoss.byConcept);
    expect(b.evLoss.byDim).toEqual(a.evLoss.byDim);
    expect(b.ratings.dims).toEqual(a.ratings.dims);
    expect(b.difficulty).toEqual(a.difficulty);
    expect(b.fsrs).toEqual(a.fsrs); // relearn_exact does not review FSRS either
    expect(b.decisions.length).toBe(a.decisions.length + 100);
    expect(b.decisions.filter((d) => !d.counted).length).toBe(100);
  });

  it('a weight-0 repeat does not reset the idle clock', () => {
    const e1 = decision({ t: T0, grade: 'best', variant: 'rated', mode: 'rated' });
    const rep = decision({ t: T0 + 10 * DAY, variant: 'relearn_exact' });
    const e2 = decision({ t: T0 + 20 * DAY, grade: 'best', variant: 'rated', mode: 'rated' });
    const with0 = deriveState([e1, rep, e2]);
    const without = deriveState([e1, e2]);
    expect(with0.ratings.overall).toEqual(without.ratings.overall);
  });

  it('replay is deterministic: shuffled input gives identical derived state', () => {
    const log = randomLog(mulberry32(99), 2000, 30);
    log.push(createEvent({ kind: 'flag', spotId: 'spot-1', spot: makeSpot(1), note: 'looks off' }, ctxA, T0 + 5 * MIN, 'flag-1'));
    log.push(createEvent({ kind: 'session_start', settings: { module: 'flop' } }, { ...ctxA, sessionId: 'r-s0' }, T0, 'ss-0'));
    log.push(createEvent({ kind: 'session_end', summary: { n: 50 } }, { ...ctxA, sessionId: 'r-s0' }, T0 + DAY, 'se-0'));
    const ref = snapshot(deriveState(log));
    for (let seed = 1; seed <= 3; seed++) {
      const shuffled = shuffle(mulberry32(seed), log.slice());
      expect(snapshot(deriveState(shuffled))).toBe(ref);
    }
    // Duplicates (re-synced copies) are ignored.
    expect(snapshot(deriveState([...log, ...log.slice(0, 500)]))).toBe(ref);
  });

  it('updates overall and each dimension rating, with history points', () => {
    const es = [
      decision({ t: T0, grade: 'best', boardType: 'dry_A' }),
      decision({ t: T0 + MIN, grade: 'mistake', boardType: 'wet_low' }),
      decision({ t: T0 + 2 * MIN, grade: 'best', boardType: 'dry_A', variant: 'rated', mode: 'rated' }),
    ];
    const s = deriveState(es);
    expect(s.ratings.overall.history.length).toBe(3);
    expect(s.ratings.overall.games).toBe(3);
    expect(s.ratings.dims.boardType.get('dry_A')!.history.length).toBe(2);
    expect(s.ratings.dims.boardType.get('wet_low')!.history.length).toBe(1);
    expect(s.ratings.dims.boardType.get('wet_low')!.rating.r).toBeLessThan(1500);
    expect(s.ratings.dims.module.get('flop')!.games).toBe(3);
    expect(s.ratings.dims.matchup.get('BTNvBB')!.rating).toEqual(s.ratings.overall.rating);
    expect(s.ratings.dims.node.get('flop_cbet')).toBeDefined();
    expect(s.ratings.dims.position.get('BTN')).toBeDefined();
  });

  it('only practice new/review decisions update FSRS', () => {
    const es = [
      decision({ t: T0, concept: 'p', variant: 'new' }),
      decision({ t: T0 + MIN, concept: 'r', variant: 'rated', mode: 'rated' }),
      decision({ t: T0 + 2 * MIN, concept: 'x', variant: 'relearn_exact' }),
      decision({ t: T0 + 3 * MIN, concept: 'p', variant: 'review', grade: 'mistake' }),
    ];
    const s = deriveState(es);
    expect([...s.fsrs.keys()]).toEqual(['p']);
    expect(s.fsrs.get('p')!.reps).toBe(2);
    // 'best' on a new concept graduates it straight to Review (single 10m learning step),
    // so the mistake three minutes later is a lapse.
    expect(s.fsrs.get('p')!.lapses).toBe(1);
    expect(s.difficulty.has('r')).toBe(true);
  });

  it('seeds difficulty from the caller and keeps it within the cap', () => {
    const es: PokerEvent[] = [];
    for (let i = 0; i < 3000; i++) es.push(decision({ t: T0 + i * MIN, concept: i % 2 ? 'hard' : 'easy', grade: i % 2 ? 'mistake' : 'best', variant: 'rated', mode: 'rated' }));
    const seeds: Record<string, number> = { hard: 1800, easy: 1250 };
    const s = deriveState(es, { seedDifficulty: (k) => seeds[k] });
    const hard = s.difficulty.get('hard')!;
    const easy = s.difficulty.get('easy')!;
    expect(hard.seed).toBe(1800);
    expect(easy.seed).toBe(1250);
    expect(hard.rating).toBeGreaterThan(1800);
    expect(hard.rating).toBeLessThanOrEqual(1800 + DIFFICULTY_CAP);
    expect(easy.rating).toBeLessThan(1250);
    expect(easy.rating).toBeGreaterThanOrEqual(1250 - DIFFICULTY_CAP);
  });

  it('aggregates EV loss per session, concept and dimension, excluding exact repeats', () => {
    const es = [
      decision({ t: T0, concept: 'a', grade: 'mistake', evLoss: 1 }),
      decision({ t: T0 + MIN, concept: 'a', grade: 'mistake', evLoss: 0.5, variant: 'relearn_exact' }),
      decision({ t: T0 + 2 * MIN, concept: 'b', grade: 'acceptable', evLoss: 0.1, ctx: { ...ctxA, sessionId: 's2' } }),
      decision({ t: T0 + 3 * MIN, concept: 'b', grade: 'best', evLoss: 0, ctx: { ...ctxA, sessionId: 's2' }, boardType: 'wet_low' }),
    ];
    const s = deriveState(es);
    expect(s.evLoss.total.n).toBe(3);
    expect(s.evLoss.total.evLoss).toBeCloseTo(1.1, 12);
    expect(s.evLoss.total.mistake).toBe(1);
    expect(s.evLoss.bySession.get('s1')!.n).toBe(1);
    expect(s.evLoss.bySession.get('s1')!.answered).toBe(2);
    expect(s.evLoss.bySession.get('s2')!.evLoss).toBeCloseTo(0.1, 12);
    expect(s.evLoss.byConcept.get('a')!.evLoss).toBe(1);
    expect(s.evLoss.byDim.boardType.get('dry_A')!.n).toBe(2);
    expect(s.evLoss.byDim.boardType.get('wet_low')!.n).toBe(1);
    expect(s.evLoss.byDim.handGroup.get('medium')!.n).toBe(3);
  });

  it('records sessions and flags', () => {
    const es: PokerEvent[] = [
      createEvent({ kind: 'session_start', settings: { mode: 'quick' } }, ctxA, T0, 'ss'),
      decision({ t: T0 + MIN }),
      createEvent({ kind: 'flag', spotId: 'spot-x', spot: makeSpot(0), note: 'raise should be fine', chosen: 'raise:3x' }, ctxA, T0 + 2 * MIN, 'fl'),
      createEvent({ kind: 'session_end', summary: { n: 1 } }, ctxA, T0 + 3 * MIN, 'se'),
    ];
    const s = deriveState(es);
    const sess = s.evLoss.bySession.get('s1')!;
    expect(sess.startT).toBe(T0);
    expect(sess.endT).toBe(T0 + 3 * MIN);
    expect(sess.settings).toEqual({ mode: 'quick' });
    expect(s.flags.map((f) => f.id)).toEqual(['fl']);
  });

  it('ranks leaks by recency-weighted EV loss and flags improvement', () => {
    const es: PokerEvent[] = [];
    // Old big losses on "old"; recent moderate losses on "recent"; "fixing" gets better.
    for (let i = 0; i < 5; i++) es.push(decision({ t: T0 + i * MIN, concept: 'old', grade: 'mistake', evLoss: 1 }));
    for (let i = 0; i < 5; i++) es.push(decision({ t: T0 + 60 * DAY + i * MIN, concept: 'recent', grade: 'mistake', evLoss: 1 }));
    for (let i = 0; i < 20; i++) {
      es.push(decision({ t: T0 + 59 * DAY + i * MIN, concept: 'fixing', grade: i < 10 ? 'mistake' : 'acceptable', evLoss: i < 10 ? 0.3 : 0.02 }));
    }
    const s = deriveState(es);
    expect(s.leaks[0].conceptKey).toBe('recent');
    const old = s.leaks.find((l) => l.conceptKey === 'old')!;
    expect(old.score).toBeLessThan(old.evLoss * 0.06); // ~4 half-lives ago
    const fixing = s.leaks.find((l) => l.conceptKey === 'fixing')!;
    expect(fixing.improving).toBe(true);
    expect(fixing.recentAvg).toBeCloseTo(0.02, 12);
    expect(fixing.previousAvg).toBeCloseTo(0.3, 12);
    expect(s.leaks.find((l) => l.conceptKey === 'recent')!.improving).toBeNull();
    // opts.now changes recency, nothing else.
    const later = deriveState(es, { now: T0 + 400 * DAY });
    expect(later.leaks[0].score).toBeLessThan(s.leaks[0].score);
  });

  it('re-grades decisions and reports the changes', () => {
    const es = [
      decision({ t: T0, concept: 'a', grade: 'mistake', evLoss: 0.8, id: 'd1' }),
      decision({ t: T0 + MIN, concept: 'a', grade: 'best', evLoss: 0, id: 'd2' }),
      decision({ t: T0 + 2 * MIN, concept: 'b', grade: 'best', evLoss: 0, id: 'd3', mode: 'rated', variant: 'rated' }),
    ];
    const plain = deriveState(es);
    const re = deriveState(es, {
      regrade: (e) =>
        e.id === 'd1'
          ? { grade: 'acceptable', evLoss: 0.05, bestId: 'check' }
          : e.id === 'd2'
            ? { grade: e.grade, evLoss: e.evLoss, bestId: e.bestId } // unchanged
            : null,
    });
    expect(re.regraded).toEqual([
      { id: 'd1', before: { grade: 'mistake', evLoss: 0.8, bestId: 'bet:small' }, after: { grade: 'acceptable', evLoss: 0.05, bestId: 'check' } },
    ]);
    expect(re.evLoss.total.evLoss).toBeCloseTo(0.05, 12);
    expect(re.decisions[0].grade).toBe('acceptable');
    expect(re.ratings.overall.rating.r).toBeGreaterThan(plain.ratings.overall.rating.r);
    expect(re.fsrs.get('a')!.card.stability).not.toBe(plain.fsrs.get('a')!.card.stability);
    expect(plain.regraded).toEqual([]);
  });
});

describe('EV-loss chart helpers', () => {
  it('bb/100 and least-squares trend', () => {
    expect(bbPer100(1.5, 300)).toBeCloseTo(0.5, 12);
    expect(bbPer100(1, 0)).toBe(0);
    const tr = linearTrend([0, 1, 2, 3], [1, 3, 5, 7])!;
    expect(tr.slope).toBeCloseTo(2, 12);
    expect(tr.intercept).toBeCloseTo(1, 12);
    expect(linearTrend([1], [1])).toBeNull();
    expect(linearTrend([2, 2], [1, 3])).toBeNull();
  });

  it('buckets by local day, Monday-start week and month', () => {
    // 2026-12-06 is a Sunday. 23:30 UTC on Sunday is 00:30 Monday at UTC+1.
    const sunLate = Date.UTC(2026, 11, 6, 23, 30);
    expect(bucketStart(sunLate, 'day', 0).key).toBe('2026-12-06');
    expect(bucketStart(sunLate, 'day', 60).key).toBe('2026-12-07');
    expect(bucketStart(sunLate, 'week', 0).key).toBe('2026-11-30');
    expect(bucketStart(sunLate, 'week', 60).key).toBe('2026-12-07');
    expect(bucketStart(sunLate, 'week', 60).start).toBe(Date.UTC(2026, 11, 7) - 60 * MIN);
    expect(bucketStart(sunLate, 'month', 0).key).toBe('2026-12');
    expect(bucketStart(Date.UTC(2026, 11, 31, 23, 30), 'month', 60).key).toBe('2027-01');
    expect(bucketStart(Date.UTC(2027, 0, 1, 0, 30), 'week', 0).key).toBe('2026-12-28');

    const es = [
      decision({ t: Date.UTC(2026, 11, 1, 10), grade: 'mistake', evLoss: 1 }),
      decision({ t: Date.UTC(2026, 11, 1, 11), grade: 'best', evLoss: 0 }),
      decision({ t: Date.UTC(2026, 11, 2, 11), grade: 'mistake', evLoss: 0.5 }),
      decision({ t: Date.UTC(2026, 11, 2, 12), grade: 'mistake', evLoss: 9, variant: 'relearn_exact' }),
      decision({ t: Date.UTC(2026, 11, 9, 12), grade: 'acceptable', evLoss: 0.1 }),
    ];
    const s = deriveState(es);
    const days = bucketDecisions(s.decisions, 'day');
    expect(days.map((b) => [b.key, b.n])).toEqual([
      ['2026-12-01', 2],
      ['2026-12-02', 1],
      ['2026-12-09', 1],
    ]);
    expect(days[0].bbPer100).toBeCloseTo(50, 12);
    const weeks = bucketDecisions(s.decisions, 'week');
    expect(weeks.map((b) => [b.key, b.n])).toEqual([
      ['2026-11-30', 3],
      ['2026-12-07', 1],
    ]);
    expect(bucketDecisions(s.decisions, 'month').length).toBe(1);
    expect(bucketTrend(days)!.slope).toBeLessThan(0);
  });

  it('EV-loss trend over decisions and rolling bb/100', () => {
    const es: PokerEvent[] = [];
    for (let i = 0; i < 200; i++) es.push(decision({ t: T0 + i * MIN, grade: 'mistake', evLoss: 1 - i / 200 }));
    const s = deriveState(es);
    const tr = evLossTrend(s.decisions)!;
    expect(tr.slope).toBeCloseTo(-1 / 200, 9);
    expect(tr.bbPer100Start).toBeCloseTo(100, 6);
    expect(tr.bbPer100End).toBeCloseTo(0.5, 6);
    const roll = rollingBbPer100(s.decisions, 100);
    expect(roll.length).toBe(200);
    expect(roll[0].bbPer100).toBeCloseTo(100, 9);
    expect(roll[199].bbPer100).toBeCloseTo(100 * (1 - 149.5 / 200), 9);
  });
});

describe('performance', () => {
  it('replays 50,000 decisions in under 1.5 s', () => {
    const rng = mulberry32(2026);
    const log = randomLog(rng, 50_000, 500);
    const shuffled = shuffle(mulberry32(1), log.slice());
    deriveState(shuffled.slice(0, 2000)); // warm-up
    // Best of 3, timed in CPU time of this process: other test files running in parallel (the
    // real-model tests use every core) stretch wall-clock time but not the work done here.
    let ms = Infinity;
    let wall = Infinity;
    let s = deriveState([]);
    for (let k = 0; k < 3 && ms >= 1500; k++) {
      const t0 = performance.now();
      const c0 = process.cpuUsage();
      s = deriveState(shuffled);
      const c = process.cpuUsage(c0);
      wall = Math.min(wall, performance.now() - t0);
      ms = Math.min(ms, (c.user + c.system) / 1000);
    }
    console.log(`deriveState: 50,000 decisions, 500 concepts in ${ms.toFixed(0)} ms CPU (${wall.toFixed(0)} ms wall)`);
    expect(s.decisions.length).toBe(50_000);
    expect(ms).toBeLessThan(1500 * SLOW);
  });
});

it('starts at the first valid minute when the clock jumps over midnight', () => {
  const boundary = Date.UTC(2026, 2, 29);
  const transition = boundary - 45 * 60000;
  expect(bucketStart(boundary + 3600000, 'day', t => t < transition ? 30 : 90).start).toBe(transition);
});

it('takes the first midnight when an offset change repeats the hour', () => {
  const boundary = Date.UTC(2026, 9, 25);
  expect(bucketStart(boundary + 3600000, 'day', t => t < boundary ? 60 : 0).start).toBe(boundary - 3600000);
});
