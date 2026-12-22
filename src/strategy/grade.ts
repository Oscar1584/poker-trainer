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
  /**
   * Solver answers: a kind of play (check or bet; fold, call or raise; any size) the solver uses at
   * most this often with the hand is a mistake, however small its EV cost. Solver EV gaps are mostly
   * a fraction of a percent of the pot, so the loss rule alone would accept almost anything; the
   * kind of play is the fundamental decision. Sizes keep the loss rule.
   */
  solverRareKindFreq: 0.1,
  /** Below this EV loss the solver is indifferent (rounding noise), so no mistake. */
  solverNoiseBB: 0.02,
} as const;

export const acceptableLoss = (pot: number): number => Math.max(GRADE_RULES.acceptableLossBB, GRADE_RULES.acceptableLossPotShare * pot);

/** Options sorted by EV, best first. */
export function finalizeActions(actions: ActionEval[]): { actions: ActionEval[]; bestId: ActionId } {
  const sorted = [...actions].sort((a, b) => b.ev - a.ev || b.freq - a.freq || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { actions: sorted, bestId: sorted[0].id };
}

/** Kind of decision an action belongs to: bet and raise sizes (and all-in) are one kind, check and call another. */
export function actionKind(id: ActionId): 'fold' | 'passive' | 'aggressive' {
  if (id === 'fold') return 'fold';
  if (id === 'check' || id === 'call') return 'passive';
  return 'aggressive';
}

/** The solver's frequency (for the hero's exact hand) of every action of the same kind as `id`. */
export function kindFreq(actions: readonly ActionEval[], id: ActionId): number {
  const kind = actionKind(id);
  return actions.reduce((s, a) => s + (actionKind(a.id) === kind ? a.freq : 0), 0);
}

/**
 * Confidence for solver answers. At equilibrium the EV gaps between checking and betting are
 * mostly a fraction of a percent of the pot, so the gap alone means not much; how consistently the solver
 * plays this hand's kind of action (check or bet; fold, call or raise) is the useful signal.
 */
export const SOLVER_CONF = { clearFreq: 0.9, standardFreq: 0.7 } as const;
export function solverConfidence(actions: readonly ActionEval[], bestId: ActionId): Confidence {
  const f = kindFreq(actions, bestId);
  return f >= SOLVER_CONF.clearFreq ? 'clear' : f >= SOLVER_CONF.standardFreq ? 'standard' : 'close';
}

/**
 * Confidence to show next to a graded answer. result.confidence describes the best play; for a
 * solver mistake, how rarely the solver plays the chosen kind of action says more.
 */
export function confidenceForChoice(result: StrategyResult, g: GradeResult): Confidence {
  if (result.confidence === 'uncertain' || result.source === 'chart' || g.grade !== 'mistake') return result.confidence;
  const f = kindFreq(result.actions, g.chosen);
  return f <= 1 - SOLVER_CONF.clearFreq ? 'clear' : f <= 1 - SOLVER_CONF.standardFreq ? 'standard' : 'close';
}

/**
 * Grade a chosen action. Chart-sourced (preflop) results carry an explicit accepted list
 * (facts.accepted) which is authoritative; solver answers follow the rules above.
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
  } else if (kindFreq(result.actions, chosen) <= GRADE_RULES.solverRareKindFreq && evLoss > GRADE_RULES.solverNoiseBB) {
    grade = 'mistake';
  } else grade = mine.freq >= GRADE_RULES.acceptableFreq || evLoss <= acceptableLoss(pot) ? 'acceptable' : 'mistake';
  return { grade, evLoss: grade === 'best' ? 0 : evLoss, chosen, bestId: result.bestId };
}

const round4 = (x: number): number => Math.round(x * 10000) / 10000;
