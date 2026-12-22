/**
 * Scores how much EV a player is likely to lose in every kind of spot, to pick what to train.
 *
 * There are over a thousand concepts and few answers for each, so a concept is scored from its
 * parts: position, matchup, decision, board (or turn card), hand type, plus the concept itself. The
 * expected loss is the player's average plus what each part adds or saves. The parts are fitted
 * together (ridge regression by coordinate descent), so a loss that comes from one part is not
 * blamed on the others that happen to go with it.
 *
 * Small samples count less: each part is pulled towards adding nothing, as if PRIOR_SPOTS average
 * spots had been played there. That is a strong pull because one answer counts in every part it
 * has. Recent answers count more, so a leak that is fixed fades out.
 */
import { type ConceptParts, parseConceptKey } from '../spots/concepts';
import type { DecisionRecord } from './derive';

/** Average spots every part starts with. */
export const PRIOR_SPOTS = 30;
/** An answer counts half as much after this many later answers. */
export const HALF_LIFE = 300;
/** Counted answers needed before the scores say something about the player. */
export const MIN_SPOTS = 20;
/** Passes over the parts. The fit has settled well before this. */
const PASSES = 25;

export type WeakPart = 'position' | 'matchup' | 'decision' | 'board' | 'hand' | 'concept';

const PART_OF: Record<WeakPart, (p: ConceptParts) => string | undefined> = {
  position: (p) => p.hero,
  // Opening is not against one player yet, so it is a matchup of its own.
  matchup: (p) => (p.node === 'pf_rfi' ? `${p.hero} opening` : `${p.hero}|${p.matchup}`),
  decision: (p) => p.node,
  board: (p) => p.boardType ?? p.turnTag,
  hand: (p) => p.group,
  concept: (p) => p.key,
};
const PARTS = Object.keys(PART_OF) as WeakPart[];

interface Played {
  n: number;
  loss: number;
  /** Expected loss per spot with the current fit. */
  fit: number;
}

interface Level {
  part: WeakPart;
  /** A concept that has this part, to build a name from. */
  example: string;
  n: number;
  /** bb per spot this part adds to the average. */
  extra: number;
  played: Played[];
}

export interface Weakness {
  /** Counted answers behind the scores. */
  spots: number;
  /** Average bb lost per spot, recent answers first. */
  average: number;
  /** Expected bb lost per spot of a concept, played before or not. */
  score(conceptKey: string): number;
  /** The part of this kind that adds the most, or null when none adds anything. */
  weakest(part: WeakPart): { example: string; extra: number } | null;
}

/** Fits the scores to the counted decisions (oldest first). */
export function weakness(decisions: readonly DecisionRecord[]): Weakness {
  const counted = decisions.filter((d) => d.counted);
  const concepts = new Map<string, Played>();
  let n = 0;
  let loss = 0;
  counted.forEach((d, i) => {
    const w = 0.5 ** ((counted.length - 1 - i) / HALF_LIFE);
    const c = concepts.get(d.conceptKey) ?? { n: 0, loss: 0, fit: 0 };
    c.n += w;
    c.loss += w * d.evLoss;
    concepts.set(d.conceptKey, c);
    n += w;
    loss += w * d.evLoss;
  });
  const average = n ? loss / n : 0;

  const levels = new Map<string, Level>();
  const levelKey = (part: WeakPart, p: ConceptParts): string | null => {
    const id = PART_OF[part](p);
    return id === undefined ? null : `${part}:${id}`;
  };
  for (const part of PARTS)
    for (const [key, played] of concepts) {
      played.fit = average;
      const id = levelKey(part, parseConceptKey(key));
      if (!id) continue;
      const level = levels.get(id) ?? { part, example: key, n: 0, extra: 0, played: [] };
      level.n += played.n;
      level.played.push(played);
      levels.set(id, level);
    }

  for (let pass = 0; pass < PASSES; pass++)
    for (const level of levels.values()) {
      const unexplained = level.played.reduce((s, c) => s + c.loss - c.n * c.fit, 0);
      const extra = (unexplained + level.n * level.extra) / (level.n + PRIOR_SPOTS);
      for (const c of level.played) c.fit += extra - level.extra;
      level.extra = extra;
    }

  return {
    spots: counted.length,
    average,
    score(conceptKey) {
      const p = parseConceptKey(conceptKey);
      const extra = PARTS.reduce((s, part) => s + (levels.get(levelKey(part, p) ?? '')?.extra ?? 0), 0);
      return Math.max(0, average + extra);
    },
    weakest(part) {
      let worst: Level | null = null;
      for (const level of levels.values()) if (level.part === part && level.extra > (worst?.extra ?? 0)) worst = level;
      return worst && { example: worst.example, extra: worst.extra };
    },
  };
}
