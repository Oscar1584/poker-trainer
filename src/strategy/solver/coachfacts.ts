import type { Bucket } from './buckets';

/** What happens after one of the hero's bets or raises, by kind of hand (facts.coach.actions). */
export interface CoachAction {
  /** Share of the opponent's range that folds. */
  fold: number;
  /** Hero equity against the hands that continue, and against the hands that fold. */
  eqCont?: number;
  eqFold?: number;
  folds: Bucket[];
  conts: Bucket[];
}

/** Spot facts the explanations are written from (facts.coach). */
export interface CoachFacts {
  /** The opponent's range at this point, by kind of hand, with the hero's equity against each. */
  villainRange: Bucket[];
  /** Share of the opponent's range the hero's hand beats right now. */
  beatNow: number;
  actions: Record<string, CoachAction>;
  /** The hero's clean outs to a straight or flush, and its made hand kind (core/handclass MadeKind). */
  outs: number;
  made: string;
  /** Share of the hero's whole range that bets or raises here. */
  /** The group the hero's own hand falls in (bucketOf). */
  heroBucket?: string;
  rangeAggr: number;
}

export type { Bucket };
