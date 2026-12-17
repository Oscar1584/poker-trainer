import type { ActionEval, ActionId, Confidence, GradeResult, StrategyResult } from './types';

/**
 * The single grading rule. Every grade shown in the app, stored in history or used in tests comes
 * from here, and explanations read the same StrategyResult, so grade and explanation can't disagree.
 */
export const GRADE_RULES = {
  /** Postflop: an action played at least this often is acceptable. */
  acceptableFreq: 0.25,
  /** Postflop: an action losing at most max(minBB, potShare x pot) is acceptable. */
  acceptableLossBB: 0.1,
  acceptableLossPotShare: 0.02,
  /** Frequencies from EVs: actions within 2 x delta of the best are mixed in. */
  mixDeltaBB: 0.05,
  mixDeltaPotShare: 0.01,
  /** Confidence from the gap between the best and second-best action. */
  clearGapBB: 0.5,
  clearGapPotShare: 0.08,
  standardGapBB: 0.15,
  standardGapPotShare: 0.025,
} as const;

export const mixDelta = (pot: number): number => Math.max(GRADE_RULES.mixDeltaBB, GRADE_RULES.mixDeltaPotShare * pot);
export const acceptableLoss = (pot: number): number => Math.max(GRADE_RULES.acceptableLossBB, GRADE_RULES.acceptableLossPotShare * pot);

/**
 * Frequencies derived from EVs: the best action gets the most weight, actions within 2δ of it share
 * in proportion to how close they are, clearly worse actions get 0. Returns freqs in the same order.
 */
export function freqsFromEvs(evs: readonly number[], pot: number): number[] {
  if (!evs.length) return [];
  const best = Math.max(...evs);
  const d2 = 2 * mixDelta(pot);
  const w = evs.map((ev) => Math.max(0, 1 - (best - ev) / d2));
  const s = w.reduce((a, b) => a + b, 0);
  return w.map((x) => x / s);
}

/** Sort, pick the best and compute confidence for postflop model output. */
export function finalizeActions(actions: ActionEval[]): { actions: ActionEval[]; bestId: ActionId } {
  const sorted = [...actions].sort((a, b) => b.ev - a.ev || b.freq - a.freq || a.id.localeCompare(b.id));
  return { actions: sorted, bestId: sorted[0].id };
}

export function confidenceFromGap(actions: readonly ActionEval[], pot: number): Confidence {
  if (actions.length < 2) return 'clear';
  const sorted = [...actions].sort((a, b) => b.ev - a.ev);
  const gap = sorted[0].ev - sorted[1].ev;
  if (gap >= Math.max(GRADE_RULES.clearGapBB, GRADE_RULES.clearGapPotShare * pot)) return 'clear';
  if (gap >= Math.max(GRADE_RULES.standardGapBB, GRADE_RULES.standardGapPotShare * pot)) return 'standard';
  return 'close';
}

/**
 * Known model bias: on the flop the check-back line counts no later-street value, so checking back
 * a strong or medium hand looks worse than it is. Such a check graded as a mistake is shown as
 * uncertain (the grade and EV loss are unchanged).
 */
export function checkBackUndervalued(result: StrategyResult, g: GradeResult): boolean {
  const group = result.facts.heroHandGroup;
  return (
    result.source === 'model-v1' &&
    result.node === 'flop_cbet' &&
    g.grade === 'mistake' &&
    g.chosen === 'check' &&
    (group === 'value' || group === 'medium')
  );
}

/**
 * Confidence to show next to a graded answer. result.confidence describes the gap between the top
 * two options; for a model mistake the gap that matters is best vs the chosen action, so that is
 * used instead. 'uncertain' always wins, and chart answers keep their own confidence.
 */
export function confidenceForChoice(result: StrategyResult, g: GradeResult, pot: number): Confidence {
  if (checkBackUndervalued(result, g)) return 'uncertain';
  if (result.confidence === 'uncertain' || result.source === 'chart' || g.grade !== 'mistake') return result.confidence;
  const gap = g.evLoss;
  if (gap >= Math.max(GRADE_RULES.clearGapBB, GRADE_RULES.clearGapPotShare * pot)) return 'clear';
  if (gap >= Math.max(GRADE_RULES.standardGapBB, GRADE_RULES.standardGapPotShare * pot)) return 'standard';
  return 'close';
}

/**
 * Grade a chosen action. Chart-sourced (preflop) results carry an explicit accepted list
 * (facts.accepted) which is authoritative; the model rules apply otherwise.
 */
export function gradeAction(result: StrategyResult, chosen: ActionId, pot: number): GradeResult {
  const best = result.actions.find((a) => a.id === result.bestId)!;
  const mine = result.actions.find((a) => a.id === chosen);
  if (!mine) throw new Error(`Action ${chosen} is not an option in spot ${result.spotId}`);
  const evLoss = Math.max(0, round4(best.ev - mine.ev));
  let grade: GradeResult['grade'];
  if (chosen === result.bestId) grade = 'best';
  else if (result.source === 'chart') {
    const accepted = (result.facts.accepted as ActionId[] | undefined) ?? [];
    grade = accepted.includes(chosen) ? 'acceptable' : 'mistake';
  } else grade = mine.freq >= GRADE_RULES.acceptableFreq || evLoss <= acceptableLoss(pot) ? 'acceptable' : 'mistake';
  return { grade, evLoss: grade === 'best' ? 0 : evLoss, chosen, bestId: result.bestId };
}

const round4 = (x: number): number => Math.round(x * 10000) / 10000;
