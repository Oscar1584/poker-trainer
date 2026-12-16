import { describe, expect, it } from 'vitest';
import { Rating, State } from 'ts-fsrs';
import {
  dueConcepts,
  fsrsRating,
  isNew,
  newConceptState,
  retrievability,
  scheduleConcept,
  type ConceptState,
} from '../src/learn/fsrs';
import type { Grade } from '../src/strategy/types';

const MIN = 60_000;
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 0, 5, 12);

/** Reviews a concept repeatedly, each time when it falls due. */
function run(key: string, grades: Grade[], start = T0): ConceptState {
  let s = newConceptState(key, start);
  let t = start;
  for (const g of grades) {
    t = Math.max(t, s.due);
    s = scheduleConcept(s, g, t);
  }
  return s;
}

describe('FSRS concept scheduling', () => {
  it('maps grades to ratings', () => {
    expect(fsrsRating('best')).toBe(Rating.Good);
    expect(fsrsRating('acceptable')).toBe(Rating.Hard);
    expect(fsrsRating('mistake')).toBe(Rating.Again);
  });

  it('new concepts are new until reviewed', () => {
    const s = newConceptState('k', T0);
    expect(isNew(s)).toBe(true);
    expect(isNew(undefined)).toBe(true);
    const r = scheduleConcept(s, 'best', T0);
    expect(isNew(r)).toBe(false);
    expect(r.reps).toBe(1);
    expect(r.lastReview).toBe(T0);
    expect(r.due).toBe(r.card.due.getTime());
    expect(s.card.state).toBe(State.New); // input untouched
  });

  it('uses a 10 minute learning step and a 10 minute relearning step', () => {
    const miss = scheduleConcept(newConceptState('k', T0), 'mistake', T0);
    expect(miss.card.state).toBe(State.Learning);
    expect(miss.due - T0).toBe(10 * MIN);
    // Good on the only learning step graduates to Review (days away).
    const grad = scheduleConcept(miss, 'best', T0 + 10 * MIN);
    expect(grad.card.state).toBe(State.Review);
    expect(grad.due - (T0 + 10 * MIN)).toBeGreaterThanOrEqual(DAY);
    // A lapse in Review goes to Relearning for 10 minutes.
    const t = grad.due;
    const lapse = scheduleConcept(grad, 'mistake', t);
    expect(lapse.card.state).toBe(State.Relearning);
    expect(lapse.lapses).toBe(1);
    expect(lapse.due - t).toBe(10 * MIN);
  });

  it('a mistake on a review concept schedules it sooner than a best answer', () => {
    const s = run('cbet:dry-A-high:medium', ['best', 'best', 'best', 'best']);
    expect(s.card.state).toBe(State.Review);
    const t = s.due + DAY;
    const good = scheduleConcept(s, 'best', t);
    const hard = scheduleConcept(s, 'acceptable', t);
    const again = scheduleConcept(s, 'mistake', t);
    expect(again.due).toBeLessThan(hard.due);
    expect(hard.due).toBeLessThan(good.due);
    expect(again.lapses).toBe(s.lapses + 1);
  });

  it('is deterministic with fuzz on (same inputs, same due dates)', () => {
    const grades: Grade[] = ['best', 'best', 'acceptable', 'best', 'mistake', 'best', 'best', 'best'];
    const a = run('concept-a', grades);
    const b = run('concept-a', grades);
    expect(b.due).toBe(a.due);
    expect(b.card.stability).toBe(a.card.stability);
  });

  it('fuzz varies between concepts (seeded per concept)', () => {
    const grades: Grade[] = ['best', 'best', 'best', 'best', 'best'];
    const dues = new Set<number>();
    for (let i = 0; i < 20; i++) {
      const s = run(`concept-${i}`, grades);
      dues.add(s.due - (s.lastReview ?? 0));
    }
    expect(dues.size).toBeGreaterThan(1);
  });

  it('lists due concepts, most overdue first, skipping new and not-yet-due ones', () => {
    const a = scheduleConcept(newConceptState('a', T0), 'mistake', T0); // due T0+10m
    const b = scheduleConcept(newConceptState('b', T0), 'mistake', T0 + MIN); // due T0+11m
    const c = run('c', ['best', 'best']); // due days later
    const n = newConceptState('n', T0);
    const due = dueConcepts([c, b, n, a], T0 + 20 * MIN);
    expect(due.map((s) => s.conceptKey)).toEqual(['a', 'b']);
    expect(dueConcepts(new Map([['a', a]]).values(), T0)).toEqual([]);
  });

  it('retrievability is high right after a review and falls over time', () => {
    const s = run('r', ['best', 'best', 'best']);
    const t = s.lastReview!;
    const r1 = retrievability(s, t + DAY);
    const r2 = retrievability(s, t + 60 * DAY);
    expect(r1).toBeGreaterThan(r2);
    expect(retrievability(newConceptState('x', T0), T0)).toBe(0);
  });
});
