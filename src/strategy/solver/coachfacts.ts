import type { Card } from '../../core/cards';
import type { ActionId } from '../types';
import type { Bucket } from './buckets';

/** A typical opponent hand, in dealt suits. */
export type Example = [Card, Card];

/** What happens after one of the hero's bets or raises, against the hero's exact cards. */
export interface CoachAction {
  /** Share of the opponent's hands that folds. */
  fold: number;
  /** Hero equity against the hands that continue. */
  eqCont?: number;
  /** Typical hands by response. Better and worse refer to strength right now. */
  worseCall?: Example;
  worseFold?: Example;
  betterFold?: Example;
  betterContinue?: Example;
}

/** Solver facts the explanations are written from (facts.coach). */
export interface CoachFacts {
  /** The opponent's hands at this point, by kind. */
  villainRange: Bucket[];
  /** Share of the opponent's hands that the hero beats right now. */
  beatNow: number;
  /** Typical opponent hands that are behind and ahead of the hero right now. */
  behind?: Example;
  ahead?: Example;
  actions: Record<ActionId, CoachAction>;
  /** The same spot with one card changed, where the solver clearly plays differently. */
  comparison?: { cards: Example; action: ActionId; equity: number; hand: string };
}
