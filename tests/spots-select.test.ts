import { describe, expect, it } from 'vitest';
import { parseCards } from '../src/core/cards';
import { mulberry32, rngFromString } from '../src/core/rng';
import { createEvent, weightFor, type DecisionEvent } from '../src/data/events';
import { DAY_MS, deriveState } from '../src/learn/derive';
import { parseConceptKey } from '../src/spots/concepts';
import { fullCurriculum } from '../src/spots/curriculum';
import { buildPreflopSpot, type GeneratedSpot } from '../src/spots/generate';
import {
  coverageBoost,
  instructiveness,
  interleave,
  planPractice,
  PracticeQueue,
  RatedPicker,
  ratedCandidates,
  RELEARN_MAX_GAP,
  RELEARN_MIN_GAP,
} from '../src/spots/select';
import type { Grade, StrategyResult } from '../src/strategy/types';
import { preflopStrategy } from '../src/strategy/preflop';

const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const ctx = { device: 'test', sessionId: 's1', contentVersion: 'test' };
const spot = buildPreflopSpot('pf_rfi', 'BTN', parseCards('AsKd') as [number, number]);
let n = 0;

function decision(conceptKey: string, t: number, grade: Grade, mode: 'practice' | 'rated' = 'practice', variant: DecisionEvent['variant'] = 'new'): DecisionEvent {
  const p = parseConceptKey(conceptKey);
  return createEvent(
    {
      kind: 'decision',
      spot,
      conceptKey,
      dims: { module: p.module, node: p.node, position: p.hero, matchup: p.matchup },
      chosen: 'raise:open',
      grade,
      evLoss: grade === 'mistake' ? 0.5 : 0,
      bestId: 'raise:open',
      confidence: 'clear',
      answerMs: 1000,
      mode,
      variant,
      weight: weightFor(mode, variant),
      guided: false,
    },
    ctx,
    t,
    `e${n++}`,
  );
}

describe('practice plan', () => {
  const cur = fullCurriculum();

  it('takes new concepts in curriculum order up to the daily limit (soft)', () => {
    const derived = deriveState([], { now: T0 });
    const plan = planPractice({ derived, now: T0, newPerDay: 10 });
    expect(plan.due).toEqual([]);
    expect(plan.fresh).toEqual(cur.slice(0, 10));
    expect(plan.moreNew[0]).toBe(cur[10]);
    expect(plan.introducedToday).toBe(0);
  });

  it('counts concepts already introduced today against the limit', () => {
    const events = [decision(cur[0], T0 - 3600_000, 'best'), decision(cur[1], T0 - 3500_000, 'best'), decision(cur[2], T0 - 2 * DAY_MS, 'best')];
    const derived = deriveState(events, { now: T0 });
    const plan = planPractice({ derived, now: T0, newPerDay: 5 });
    expect(plan.introducedToday).toBe(2);
    expect(plan.fresh.length).toBe(3);
    // Introduced concepts are never offered as new again.
    for (const k of cur.slice(0, 3)) expect(plan.fresh).not.toContain(k);
    expect(plan.fresh[0]).toBe(cur[3]);
    // Past the limit: nothing new today, but more is available on request.
    const full = planPractice({ derived, now: T0, newPerDay: 2 });
    expect(full.fresh).toEqual([]);
    expect(full.moreNew.length).toBeGreaterThan(0);
  });

  it('lists due concepts most overdue first and respects the filter', () => {
    const a = cur[0];
    const b = cur[2];
    const c = cur.find((k) => k.startsWith('pf_bb_vs_open') && k !== b)!;
    const events = [decision(a, T0 - 30 * DAY_MS, 'best'), decision(b, T0 - 40 * DAY_MS, 'best'), decision(c, T0 - 35 * DAY_MS, 'best')];
    const derived = deriveState(events, { now: T0 });
    const plan = planPractice({ derived, now: T0, newPerDay: 0 });
    expect(plan.due).toEqual([b, c, a]);
    const bbOnly = planPractice({ derived, now: T0, newPerDay: 0, filter: { positions: ['BB'] } });
    expect(bbOnly.due).toEqual([c]);
  });

  it('a mistake makes the concept due again soon (FSRS update)', () => {
    const k = cur[0];
    const good = deriveState([decision(k, T0, 'best')], { now: T0 });
    const bad = deriveState([decision(k, T0, 'mistake')], { now: T0 });
    expect(bad.fsrs.get(k)!.due).toBeLessThanOrEqual(good.fsrs.get(k)!.due);
    // Exact repeats do not touch FSRS.
    const withRepeat = deriveState([decision(k, T0, 'mistake'), decision(k, T0 + 60_000, 'best', 'practice', 'relearn_exact')], { now: T0 });
    expect(withRepeat.fsrs.get(k)!.reps).toBe(bad.fsrs.get(k)!.reps);
  });

  it('interleaves due and new concepts evenly', () => {
    const items = interleave(['d1', 'd2', 'd3', 'd4'], ['n1', 'n2']);
    expect(items.map((i) => i.conceptKey)).toEqual(['d1', 'd2', 'n1', 'd3', 'd4', 'n2']);
    expect(items.filter((i) => i.variant === 'new').length).toBe(2);
    expect(interleave([], ['n1']).map((i) => i.variant)).toEqual(['new']);
  });
});

describe('practice queue', () => {
  const gen: GeneratedSpot = { spot, conceptKey: 'pf_rfi|BTN|offsuit_broadway' };
  const result = preflopStrategy(spot);

  it('puts the exact spot back 5-10 spots later with weight 0', () => {
    for (let seed = 0; seed < 50; seed++) {
      const keys = Array.from({ length: 20 }, (_, i) => ({ conceptKey: `k${i}`, variant: 'new' as const }));
      const q = new PracticeQueue(keys, mulberry32(seed));
      q.next(); // shown and answered wrong
      const gap = q.requeueExact(gen.conceptKey, gen, result);
      expect(gap).toBeGreaterThanOrEqual(RELEARN_MIN_GAP);
      expect(gap).toBeLessThanOrEqual(RELEARN_MAX_GAP);
      let pos = 0;
      let item = q.next();
      while (item && item.variant !== 'relearn_exact') {
        pos++;
        item = q.next();
      }
      expect(item).not.toBeNull();
      expect(pos + 1).toBe(gap); // the repeat is the gap-th spot after the mistake
      expect(item!.repeat).toMatchObject({ generated: gen, result }); // exactly the same spot and answer
      expect(weightFor('practice', item!.variant)).toBe(0);
    }
  });

  it('goes to the end when fewer spots are left, and stops after repeated misses', () => {
    const q = new PracticeQueue([{ conceptKey: 'a', variant: 'new' }], rngFromString('x'));
    q.next();
    q.requeueExact('a', gen, result);
    expect(q.length).toBe(1);
    const it = q.next()!;
    expect(it.variant).toBe('relearn_exact');
    expect(q.requeueExact('a', gen, result, it.repeat!.repeats)).toBeGreaterThan(0);
    const again = q.next()!;
    expect(q.requeueExact('a', gen, result, again.repeat!.repeats)).toBe(-1);
  });

  it('can append more new concepts (continue past the daily limit)', () => {
    const q = new PracticeQueue([], rngFromString('y'));
    expect(q.next()).toBeNull();
    q.appendNew(['x', 'y']);
    expect(q.pendingConcepts()).toEqual(['x', 'y']);
    expect(q.next()!.variant).toBe('new');
  });
});

describe('rated mode', () => {
  const cur = fullCurriculum();

  it('only uses concepts introduced in practice', () => {
    const introduced = [cur[0], cur[5], cur[7]];
    const derived = deriveState(introduced.map((k, i) => decision(k, T0 - i * 1000, 'best')), { now: T0 });
    const cands = ratedCandidates(derived);
    expect(new Set(cands)).toEqual(new Set(introduced));
    const picker = new RatedPicker(cands, derived.decisions, rngFromString('r'));
    for (let i = 0; i < 100; i++) {
      const k = picker.next(T0 + i * 1000)!;
      expect(introduced).toContain(k);
      picker.record(k, T0 + i * 1000);
    }
    expect(new RatedPicker([], [], rngFromString('r')).next(T0)).toBeNull();
    expect(ratedCandidates(derived, { positions: ['BB'] }).every((k) => parseConceptKey(k).hero === 'BB')).toBe(true);
  });

  it('prefers positions and board types not seen for a while', () => {
    const a = 'pf_rfi|BTN|suited_aces';
    const b = 'pf_bb_vs_open|UTGvBB|small_pairs';
    // a was rated a minute ago, b ten days ago.
    const hist = deriveState([decision(a, T0 - 60_000, 'best', 'rated', 'rated'), decision(b, T0 - 10 * DAY_MS, 'best', 'rated', 'rated'), decision(a, T0 - 20 * DAY_MS, 'best')], { now: T0 }).decisions;
    const picker = new RatedPicker([a, b], hist, rngFromString('cov'));
    expect(picker.weight(b, T0)).toBeGreaterThan(3 * picker.weight(a, T0));
    let nb = 0;
    for (let i = 0; i < 200; i++) if (new RatedPicker([a, b], hist, rngFromString(`c${i}`)).next(T0) === b) nb++;
    expect(nb).toBeGreaterThan(150);
    expect(coverageBoost(null)).toBe(4);
    expect(coverageBoost(0)).toBe(1);
  });
});

describe('instructiveness', () => {
  const res = (evs: number[], source: StrategyResult['source'] = 'solver'): StrategyResult => ({
    spotId: 'x',
    node: 'flop_cbet',
    actions: evs.map((ev, i) => ({ id: `a${i}`, action: { kind: 'check' }, label: '', ev, freq: 0 })),
    bestId: 'a0',
    confidence: 'standard',
    facts: {},
    source,
    contentVersion: 'test',
  });
  it('prefers a moderate gap between the two best actions', () => {
    expect(instructiveness(res([1, 0.7]), 5.9)).toBe(1); // 5% of the pot
    expect(instructiveness(res([1, 0.999]), 5.9)).toBeLessThan(0.5); // coin flip
    expect(instructiveness(res([5, 0]), 5.9)).toBeLessThan(0.5); // trivial
    expect(instructiveness(res([5, 0], 'chart'), 5.9)).toBe(1); // preflop handles this when dealing
  });
});
