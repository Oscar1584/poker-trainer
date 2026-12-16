/**
 * Spaced repetition per concept, using ts-fsrs (FSRS-6 default weights).
 *
 * A concept card is reviewed whenever a practice decision on that concept is graded:
 * best -> Good, acceptable -> Hard, mistake -> Again. Rated-mode decisions and exact repeats do
 * not touch the schedule (see derive.ts).
 *
 * Interval fuzz is on, but seeded from (concept key, review time, reps), so replaying the same
 * log always produces the same due dates on every device.
 */
import { createEmptyCard, fsrs, generatorParameters, Rating, State, StrategyMode } from 'ts-fsrs';
import type { AbstractScheduler, Card, Grade as FsrsGrade } from 'ts-fsrs';
import type { Grade } from '../strategy/types';
import { hashString } from '../core/rng';

export const REQUEST_RETENTION = 0.9;
export const LEARNING_STEPS = ['10m'] as const;
export const RELEARNING_STEPS = ['10m'] as const;

/** Card plus the concept key; the key travels on the card so the seed strategy can read it. */
type KeyedCard = Card & { conceptKey: string };

/** Fuzz seed: depends only on the concept, the review time and the review count. */
function conceptSeed(this: AbstractScheduler): string {
  // current / review_time are protected in the typings but are what the seed strategy is meant to read.
  const self = this as unknown as { current: KeyedCard; review_time: Date };
  return `${hashString(self.current.conceptKey ?? '')}_${self.review_time.getTime()}_${self.current.reps}`;
}

const scheduler = fsrs(
  generatorParameters({
    request_retention: REQUEST_RETENTION,
    enable_fuzz: true,
    enable_short_term: true,
    learning_steps: [...LEARNING_STEPS],
    relearning_steps: [...RELEARNING_STEPS],
  }),
).useStrategy(StrategyMode.SEED, conceptSeed);

export interface ConceptState {
  conceptKey: string;
  /** ts-fsrs card (stability, difficulty, state, due, ...). */
  card: Card;
  /** Next due time, ms epoch (same as card.due). */
  due: number;
  /** Time of the last review, ms epoch; null if never reviewed. */
  lastReview: number | null;
  reps: number;
  lapses: number;
}

export { State as CardState };

/** Map our grades onto FSRS ratings. */
export function fsrsRating(grade: Grade): FsrsGrade {
  return grade === 'best' ? Rating.Good : grade === 'acceptable' ? Rating.Hard : Rating.Again;
}

/** A never-reviewed concept, due immediately. */
export function newConceptState(conceptKey: string, time: number): ConceptState {
  const card = createEmptyCard(new Date(time));
  return { conceptKey, card, due: time, lastReview: null, reps: 0, lapses: 0 };
}

/** True if the concept has never been reviewed. */
export const isNew = (state: ConceptState | undefined): boolean => !state || state.card.state === State.New;

/**
 * Review a concept at `time` with the given grade and return its new state.
 * Pure: the input state is not modified.
 */
export function scheduleConcept(state: ConceptState, grade: Grade, time: number): ConceptState {
  const keyed: KeyedCard = { ...state.card, conceptKey: state.conceptKey };
  const { card } = scheduler.next(keyed, time, fsrsRating(grade));
  const clean: Card = {
    due: card.due,
    stability: card.stability,
    difficulty: card.difficulty,
    elapsed_days: card.elapsed_days,
    scheduled_days: card.scheduled_days,
    learning_steps: card.learning_steps,
    reps: card.reps,
    lapses: card.lapses,
    state: card.state,
    last_review: card.last_review,
  };
  return {
    conceptKey: state.conceptKey,
    card: clean,
    due: clean.due.getTime(),
    lastReview: time,
    reps: clean.reps,
    lapses: clean.lapses,
  };
}

/** Reviewed concepts that are due at `now`, most overdue first (ties by key, deterministic). */
export function dueConcepts(states: Iterable<ConceptState>, now: number): ConceptState[] {
  const out: ConceptState[] = [];
  for (const s of states) if (!isNew(s) && s.due <= now) out.push(s);
  out.sort((a, b) => a.due - b.due || (a.conceptKey < b.conceptKey ? -1 : a.conceptKey > b.conceptKey ? 1 : 0));
  return out;
}

/** Probability of recalling the concept at `now` (0 for never-reviewed concepts). */
export function retrievability(state: ConceptState, now: number): number {
  if (isNew(state)) return 0;
  return scheduler.get_retrievability(state.card, new Date(now), false);
}
