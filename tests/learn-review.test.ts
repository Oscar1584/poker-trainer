import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { fsrs, generatorParameters, createEmptyCard, Rating } from 'ts-fsrs';
import { DAY_MS, newRating, rateDecision, updateRating, type GlickoRating } from '../src/learn/glicko2';
import { newConceptState, scheduleConcept } from '../src/learn/fsrs';
import { bucketDecisions, bucketStart, deriveState, rollingBbPer100, type DecisionRecord } from '../src/learn/derive';
import { createEvent, mergeEventLists, weightFor, type DecisionEvent, type DecisionMode, type DecisionVariant } from '../src/data/events';
import { allEvents, appendEvents, closeDb, unsyncedIds } from '../src/data/db';
import { mulberry32 } from '../src/core/rng';
import type { Grade } from '../src/strategy/types';

const MIN = 60_000;
const SCALE = 173.7178;

/**
 * Independent Glicko-2 reference (Glickman 2013), unweighted, one period. The volatility equation
 * is solved by plain bisection to high precision instead of the Illinois method.
 */
function refGlicko(p: GlickoRating, games: { r: number; rd: number; score: number }[], tau: number): GlickoRating {
  const mu = (p.r - 1500) / SCALE;
  const phi = p.rd / SCALE;
  const gf = (x: number) => 1 / Math.sqrt(1 + (3 * x * x) / (Math.PI * Math.PI));
  let vInv = 0;
  let s = 0;
  for (const gm of games) {
    const muJ = (gm.r - 1500) / SCALE;
    const gJ = gf(gm.rd / SCALE);
    const E = 1 / (1 + Math.exp(-gJ * (mu - muJ)));
    vInv += gJ * gJ * E * (1 - E);
    s += gJ * (gm.score - E);
  }
  const v = 1 / vInv;
  const delta = v * s;
  const a = Math.log(p.vol * p.vol);
  const f = (x: number) => {
    const ex = Math.exp(x);
    const d = phi * phi + v + ex;
    return (ex * (delta * delta - phi * phi - v - ex)) / (2 * d * d) - (x - a) / (tau * tau);
  };
  // f is strictly decreasing; bracket the root and bisect.
  let lo = a - 1;
  while (f(lo) < 0) lo -= 1;
  let hi = a + 1;
  while (f(hi) > 0) hi += 1;
  for (let i = 0; i < 200; i++) {
    const m = (lo + hi) / 2;
    if (f(m) > 0) lo = m;
    else hi = m;
  }
  const sigma = Math.exp((lo + hi) / 4);
  const phiStar = Math.sqrt(phi * phi + sigma * sigma);
  const phiNew = 1 / Math.sqrt(1 / (phiStar * phiStar) + vInv);
  const muNew = mu + phiNew * phiNew * s;
  return { r: muNew * SCALE + 1500, rd: phiNew * SCALE, vol: sigma };
}

describe('Glicko-2 cross-check', () => {
  it('matches an independent reference on random multi-game periods', () => {
    const rng = mulberry32(77);
    for (let i = 0; i < 400; i++) {
      const p = newRating(1000 + rng() * 1000, 30 + rng() * 300, 0.03 + rng() * 0.08);
      const n = 1 + Math.floor(rng() * 6);
      const games = [];
      for (let j = 0; j < n; j++) {
        const u = rng();
        games.push({ r: 1000 + rng() * 1000, rd: 30 + rng() * 320, score: u < 0.4 ? 0 : u < 0.6 ? 0.5 : u < 0.7 ? 0.75 : 1 });
      }
      const tau = 0.3 + rng() * 0.9;
      const a = updateRating(p, games, { tau });
      const b = refGlicko(p, games, tau);
      // Same phi* cap (350) as the implementation only matters for rd near 350.
      if (Math.sqrt((p.rd / SCALE) ** 2 + b.vol ** 2) * SCALE > 350) continue;
      expect(Math.abs(a.vol - b.vol)).toBeLessThan(1e-6);
      expect(Math.abs(a.r - b.r)).toBeLessThan(1e-3);
      expect(Math.abs(a.rd - b.rd)).toBeLessThan(1e-3);
    }
  });

  it('weights are linear: two half-weight games equal one full-weight game', () => {
    const p = newRating(1580, 120, 0.06);
    const one = updateRating(p, [{ r: 1500, rd: 60, score: 0.75, weight: 1 }], { periodFraction: 0.5 });
    const two = updateRating(
      p,
      [
        { r: 1500, rd: 60, score: 0.75, weight: 0.5 },
        { r: 1500, rd: 60, score: 0.75, weight: 0.5 },
      ],
      { periodFraction: 0.5 },
    );
    expect(two.r).toBeCloseTo(one.r, 9);
    expect(two.rd).toBeCloseTo(one.rd, 9);
    expect(two.vol).toBeCloseTo(one.vol, 9);
  });

  it('volatility solver stays finite and correct at extremes', () => {
    for (const tau of [0.2, 0.5, 1.2]) {
      for (const [rd, oppR, score] of [
        [30, 2500, 1],
        [30, 500, 0],
        [350, 2500, 1],
        [350, 500, 0],
        [30, 1500, 0.75],
      ] as const) {
        const p = newRating(1500, rd, 0.06);
        const games = [{ r: oppR, rd: 30, score }];
        const a = updateRating(p, games, { tau });
        const b = refGlicko(p, games, tau);
        expect(Number.isFinite(a.r) && Number.isFinite(a.rd) && Number.isFinite(a.vol)).toBe(true);
        expect(Math.abs(a.vol - b.vol)).toBeLessThan(1e-6);
      }
    }
  });

  it('long runs stay finite; RD settles near 60-80 while results stay informative', () => {
    const run = (pBest: number, n: number) => {
      let p = newRating();
      let last: number | null = null;
      const rng = mulberry32(3);
      for (let i = 0; i < n; i++) {
        p = rateDecision(p, last, i * MIN, { r: 1500, rd: 60 }, rng() < pBest ? 1 : 0, i % 2 ? 1 : 0.5);
        last = i * MIN;
      }
      return p;
    };
    const even = run(0.5, 5000);
    expect(even.rd).toBeGreaterThan(45);
    expect(even.rd).toBeLessThan(80);
    expect(Math.abs(even.r - 1500)).toBeLessThan(150);
    const strong = run(0.9, 20_000);
    expect(strong.rd).toBeLessThan(100);
    expect(strong.r).toBeGreaterThan(1750);
    expect(strong.r).toBeLessThan(2050);
    // All wins against one fixed opponent: the results stop carrying information, so the rating
    // keeps climbing and RD drifts up to the cap (standard Glicko behaviour), but nothing blows up.
    for (const pBest of [1, 0]) {
      const p = run(pBest, 20_000);
      expect(Number.isFinite(p.r) && Number.isFinite(p.rd) && Number.isFinite(p.vol)).toBe(true);
      expect(p.vol).toBeLessThan(0.07);
      expect(p.rd).toBeLessThanOrEqual(350 + 1e-9);
    }
  });
});

describe('FSRS cross-check against plain ts-fsrs', () => {
  it('matches an unfuzzed scheduler on short intervals and stays within the fuzz band', () => {
    const plain = fsrs(
      generatorParameters({ request_retention: 0.9, enable_fuzz: false, enable_short_term: true, learning_steps: ['10m'], relearning_steps: ['10m'] }),
    );
    const map: Record<Grade, Rating.Again | Rating.Hard | Rating.Good> = { best: Rating.Good, acceptable: Rating.Hard, mistake: Rating.Again };
    const rng = mulberry32(8);
    for (let k = 0; k < 30; k++) {
      const t0 = Date.UTC(2026, 0, 1) + Math.floor(rng() * 300) * DAY_MS;
      let ours = newConceptState(`k${k}`, t0);
      let ref = createEmptyCard(new Date(t0));
      let t = t0;
      for (let i = 0; i < 12; i++) {
        const u = rng();
        const g: Grade = u < 0.6 ? 'best' : u < 0.8 ? 'acceptable' : 'mistake';
        t = Math.max(t, ours.due) + Math.floor(rng() * 3) * DAY_MS;
        const next = scheduleConcept(ours, g, t);
        ref = plain.next(ref, new Date(t), map[g]).card;
        // Memory state must be identical (fuzz only changes the interval).
        expect(next.card.state).toBe(ref.state);
        expect(next.card.stability).toBeCloseTo(ref.stability, 9);
        expect(next.card.difficulty).toBeCloseTo(ref.difficulty, 9);
        const refDays = (ref.due.getTime() - t) / DAY_MS;
        const ourDays = (next.due - t) / DAY_MS;
        if (refDays < 2.5) expect(next.due).toBe(ref.due.getTime());
        else {
          expect(ourDays).toBeGreaterThanOrEqual(refDays * 0.7 - 1);
          expect(ourDays).toBeLessThanOrEqual(refDays * 1.3 + 1);
        }
        // Keep the reference on our (fuzzed) schedule so the two stay in step.
        ref = { ...ref, due: new Date(next.due), scheduled_days: next.card.scheduled_days };
        ours = next;
      }
    }
  });
});

let seq = 0;
function dec(t: number, o: { evLoss?: number; grade?: Grade; mode?: DecisionMode; variant?: DecisionVariant } = {}): DecisionEvent {
  const mode = o.mode ?? 'practice';
  const variant = o.variant ?? 'review';
  const grade = o.grade ?? 'mistake';
  return createEvent(
    {
      kind: 'decision',
      spot: { id: 's', node: 'flop_cbet', depth: 30, opener: 'BTN', defender: 'BB', hero: 'BTN', heroCards: [48, 44], board: [0, 17, 34], history: [], pot: 5.9, stacks: {}, toCall: 0 },
      conceptKey: 'c',
      dims: { module: 'flop', node: 'flop_cbet', position: 'BTN', matchup: 'BTNvBB' },
      chosen: 'check',
      grade,
      evLoss: o.evLoss ?? 0.5,
      bestId: 'bet:small',
      confidence: 'standard',
      answerMs: 1000,
      mode,
      variant,
      weight: weightFor(mode, variant),
      guided: false,
    },
    { device: 'd', sessionId: 's1', contentVersion: '1' },
    t,
    `x-${String(seq++).padStart(6, '0')}`,
  );
}

describe('chart buckets across daylight saving time', () => {
  // Central European Time: +60 in winter, +120 from the last Sunday of March to the last Sunday of October.
  const cet = (t: number): number => {
    const d = new Date(t);
    const y = d.getUTCFullYear();
    const lastSunday = (m: number) => {
      const end = Date.UTC(y, m + 1, 0);
      return end - new Date(end).getUTCDay() * DAY_MS;
    };
    const start = lastSunday(2) + 1 * 3_600_000;
    const stop = lastSunday(9) + 1 * 3_600_000;
    return t >= start && t < stop ? 120 : 60;
  };

  it('a summer decision at 00:30 local lands on its own local day', () => {
    const t = Date.UTC(2026, 6, 14, 22, 30); // 15 July 00:30 CEST
    expect(bucketStart(t, 'day', cet).key).toBe('2026-07-15');
    expect(bucketStart(t, 'day', cet).start).toBe(Date.UTC(2026, 6, 14, 22, 0));
    expect(bucketStart(t, 'day', 120).key).toBe('2026-07-15');
  });

  it('a week spanning the clock change forms one bucket starting at local Monday midnight', () => {
    // Week of Monday 2026-10-19 .. Sunday 2026-10-25; clocks go back on Sunday 25 October.
    const before = Date.UTC(2026, 9, 19, 8); // Monday, CEST
    const after = Date.UTC(2026, 9, 25, 22, 30); // Sunday 23:30 CET
    const ds = [before, after].map((t) => ({ t, counted: true, evLoss: 1 }) as DecisionRecord);
    const weeks = bucketDecisions(ds, 'week', cet);
    expect(weeks.map((w) => [w.key, w.n])).toEqual([['2026-10-19', 2]]);
    expect(weeks[0].start).toBe(Date.UTC(2026, 9, 18, 22, 0)); // Monday 00:00 CEST
    const months = bucketDecisions(
      [Date.UTC(2026, 2, 1, 0, 0), Date.UTC(2026, 2, 31, 21, 30)].map((t) => ({ t, counted: true, evLoss: 1 }) as DecisionRecord),
      'month',
      cet,
    );
    expect(months.map((m) => [m.key, m.n, m.start])).toEqual([['2026-03', 2, Date.UTC(2026, 1, 28, 23, 0)]]);
  });
});

describe('derive data hygiene', () => {
  it('negative or invalid EV losses never reduce the totals', () => {
    const s = deriveState([dec(1000, { evLoss: -0.3 }), dec(2000, { evLoss: 0.5 })]);
    expect(s.evLoss.total.evLoss).toBeCloseTo(0.5, 12);
    expect(s.decisions[0].evLoss).toBe(0);
    // A re-grader returning a bad value is ignored for that decision.
    const r = deriveState([dec(1000, { evLoss: 0.2 })], {
      regrade: () => ({ grade: 'mistake', evLoss: Number.NaN, bestId: 'bet:small' }),
    });
    expect(r.evLoss.total.evLoss).toBeCloseTo(0.2, 12);
    expect(r.regraded).toEqual([]);
    const neg = deriveState([dec(1000, { evLoss: 0.2 })], {
      regrade: () => ({ grade: 'acceptable', evLoss: -1e-12, bestId: 'bet:small' }),
    });
    expect(neg.decisions[0].evLoss).toBe(0);
    expect(neg.evLoss.total.acceptable).toBe(1);
  });
});

describe('outbox and sync echoes', () => {
  const names: string[] = [];
  afterEach(async () => {
    for (const n of names.splice(0)) await closeDb(n);
  });

  it('an event that comes back from the server leaves the outbox', async () => {
    const name = `review-db-${Date.now()}`;
    names.push(name);
    const e = dec(5000);
    const other = dec(6000);
    await appendEvents([e, other], { dbName: name });
    expect((await unsyncedIds(name)).length).toBe(2);
    // The push succeeded but markSynced never ran (tab closed); the next pull returns the event.
    expect(await appendEvents([e], { dbName: name, fromRemote: true })).toEqual([]);
    expect(await unsyncedIds(name)).toEqual([other.id]);
  });
});

describe('review regressions', () => {
  it('a non-finite difficulty seed falls back to the default instead of poisoning every rating', () => {
    for (const bad of [Number.NaN, Infinity, -Infinity]) {
      const s = deriveState([dec(1000), dec(2000, { grade: 'best', evLoss: 0 })], { seedDifficulty: () => bad });
      expect(s.difficulty.get('c')!.seed).toBe(1500);
      expect(Number.isFinite(s.ratings.overall.rating.r)).toBe(true);
      expect(Number.isFinite(s.ratings.overall.rating.rd)).toBe(true);
      for (const tr of s.ratings.dims.node.values()) expect(Number.isFinite(tr.rating.r)).toBe(true);
    }
  });

  it('two different payloads under one id give the same result in any input order', () => {
    const a = { ...dec(1000, { grade: 'best', evLoss: 0 }), id: 'dup' };
    const b = { ...dec(5000, { grade: 'mistake', evLoss: 1 }), id: 'dup' };
    const s1 = deriveState([a, b]);
    const s2 = deriveState([b, a]);
    expect(s1.evLoss.total.evLoss).toBe(s2.evLoss.total.evLoss);
    expect(s1.decisions).toEqual(s2.decisions);
    expect(s1.decisions[0].t).toBe(1000);
    expect(mergeEventLists([a], [b])).toEqual(mergeEventLists([b], [a]));
    expect(mergeEventLists([b, a]).map((e) => e.t)).toEqual([1000]);
  });

  it('rolling bb/100 never dips below zero from float drift', () => {
    const ds: DecisionRecord[] = [];
    for (let i = 0; i < 50_000; i++) ds.push({ t: i, counted: true, evLoss: i < 49_000 ? 0.1 + (i % 7) * 0.0371 : 0 } as DecisionRecord);
    const r = rollingBbPer100(ds, 100);
    for (const p of r) expect(p.bbPer100).toBeGreaterThanOrEqual(0);
    expect(r[r.length - 1].bbPer100).toBe(0);
  });

  it('first FSRS answers on a new concept: best graduates to ~2 days, acceptable 15 min, mistake 10 min', () => {
    const t0 = Date.UTC(2026, 0, 1, 12);
    const best = scheduleConcept(newConceptState('k', t0), 'best', t0);
    const ok = scheduleConcept(newConceptState('k', t0), 'acceptable', t0);
    const bad = scheduleConcept(newConceptState('k', t0), 'mistake', t0);
    expect((best.due - t0) / DAY_MS).toBeGreaterThanOrEqual(1);
    expect(ok.due - t0).toBe(15 * MIN);
    expect(bad.due - t0).toBe(10 * MIN);
    // A lapse on a review card goes to relearning for 10 minutes.
    const lapse = scheduleConcept(best, 'mistake', best.due);
    expect(lapse.due - best.due).toBe(10 * MIN);
    expect(lapse.lapses).toBe(1);
  });

  it('beating and losing to an equal concept move the rating by the same amount', () => {
    const p = newRating(1500, 60);
    const up = rateDecision(p, 0, 1, { r: 1500, rd: 60 }, 1, 1);
    const down = rateDecision(p, 0, 1, { r: 1500, rd: 60 }, 0, 1);
    expect(up.r - 1500).toBeCloseTo(1500 - down.r, 9);
    expect(up.rd).toBeCloseTo(down.rd, 12);
  });
});

describe('store races', () => {
  const names: string[] = [];
  afterEach(async () => {
    for (const n of names.splice(0)) await closeDb(n);
  });

  it('two concurrent appends of the same event store it once', async () => {
    const name = `review-race-${Date.now()}`;
    names.push(name);
    const e = dec(10);
    const [x, y] = await Promise.all([appendEvents([e], { dbName: name }), appendEvents([e], { dbName: name })]);
    expect([...x, ...y]).toEqual([e.id]);
    expect((await allEvents(name)).length).toBe(1);
    expect(await unsyncedIds(name)).toEqual([e.id]);
  });

  it('an event pulled from the server and later re-appended locally is not pushed again', async () => {
    const name = `review-remote-${Date.now()}`;
    names.push(name);
    const e = dec(20);
    await appendEvents([e], { dbName: name, fromRemote: true });
    expect(await appendEvents([e], { dbName: name })).toEqual([]);
    expect(await unsyncedIds(name)).toEqual([]);
  });
});
