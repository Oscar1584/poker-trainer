import type { Card } from '../../core/cards';
import type { ActionId } from '../types';
import type { Bucket } from './buckets';

/** What happens after one of the hero's bets or raises, by kind of hand (facts.coach.actions). */
export interface CoachAction {
  /** Share of the opponent's range that folds. */
  fold: number;
  /** Hero equity against the hands that continue, and against the hands that fold. */
  eqCont?: number;
  eqFold?: number;
  conts: Bucket[];
  /** Largest group among hands that fold more often to this bet than to the smaller one. */
  extraFolds?: Bucket;
  /** Actual responses in dealt suits. Better/worse refers to strength right now. */
  worseCall?: [Card, Card];
  worseFold?: [Card, Card];
  betterFold?: [Card, Card];
  betterContinue?: [Card, Card];
}

/** Spot facts the explanations are written from (facts.coach). */
export interface CoachFacts {
  /** The opponent's range at this point, by kind of hand. */
  villainRange: Bucket[];
  /** Share of the opponent's range the hero's hand beats right now. */
  beatNow: number;
  actions: Record<string, CoachAction>;
  /** A single card swap with a contrasting strategy at this exact node. */
  comparison?: {
    cards: [Card, Card]; action: ActionId; frequency: number; equity: number; hand: string;
    /** A possible opponent holding ahead of exactly one of the two hands right now. */
    opponent?: [Card, Card]; ahead?: boolean;
  };
  /** The other regular bet from the same decision, conditional on the same cards. */
  otherBet?: { potFraction: number; range: Bucket[] };
}

export type { Bucket };
