/**
 * Concept difficulty ratings.
 *
 * Each concept (e.g. "c-bet small with medium hands on dry A-high boards") is treated as an
 * opponent the player plays against. Its starting rating is seeded from the strategy model
 * (harder spots seed higher). With only one player there is not enough data to rate concepts
 * freely, so difficulty moves slowly (Elo with a small K) and never leaves +-150 of its seed.
 */
import { expectedScore, type GlickoRating } from './glicko2';

/** Elo K-factor for concept difficulty (per full-weight decision). */
export const DIFFICULTY_K = 4;
/** Maximum distance from the seed rating. */
export const DIFFICULTY_CAP = 150;
/** Fixed RD used when a concept acts as the opponent in the player's Glicko update. */
export const SPOT_RD = 60;
/** Seed used when the caller provides none. */
export const DEFAULT_DIFFICULTY_SEED = 1500;

export interface Difficulty {
  seed: number;
  rating: number;
}

export const newDifficulty = (seed: number = DEFAULT_DIFFICULTY_SEED): Difficulty => ({ seed, rating: seed });

/** The concept as an opponent for the player's Glicko-2 update. */
export const spotOpponent = (d: Difficulty): { r: number; rd: number } => ({ r: d.rating, rd: SPOT_RD });

/**
 * Elo-style update after a decision. `playerScore` is the player's score (1 / 0.75 / 0); the
 * concept "scores" 1 - playerScore. If the player keeps beating a concept it drifts down, and if
 * they keep failing it drifts up, but only by K * weight per decision and within the cap.
 * Uses the player's pre-decision rating so the result does not depend on update order.
 */
export function updateDifficulty(d: Difficulty, player: GlickoRating, playerScore: number, weight: number): Difficulty {
  const w = Math.min(1, Math.max(0, weight));
  if (w <= 0) return d;
  const eConcept = 1 - expectedScore(player, { r: d.rating, rd: SPOT_RD });
  const raw = d.rating + DIFFICULTY_K * w * (1 - playerScore - eConcept);
  const rating = Math.min(d.seed + DIFFICULTY_CAP, Math.max(d.seed - DIFFICULTY_CAP, raw));
  return { seed: d.seed, rating };
}
