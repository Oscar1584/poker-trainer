import { describe, expect, it } from 'vitest';
import { confidenceForChoice, gradeAction, solverConfidence } from '../src/strategy/grade';
import type { StrategyResult } from '../src/strategy/types';

const POT = 5.9;

/** Checks and two bet sizes with nearly the same EV, played with the given frequencies. */
const options = (check: number, small: number, large: number) =>
  [
    { id: 'check', ev: 1.8, freq: check },
    { id: 'bet:small', ev: 2.01, freq: small },
    { id: 'bet:large', ev: 2.01, freq: large },
  ] as StrategyResult['actions'];

const answer = (actions: StrategyResult['actions'], more: Partial<StrategyResult> = {}): StrategyResult =>
  ({ spotId: 'x', source: 'solver', actions, bestId: 'bet:small', confidence: solverConfidence(actions, 'bet:small'), facts: {}, ...more }) as StrategyResult;

describe('confidence', () => {
  it('rates how consistently the solver plays the hand, whatever the size', () => {
    // Bets 95% of the time, split across sizes: clear.
    expect(solverConfidence(options(0.05, 0.5, 0.45), 'bet:small')).toBe('clear');
    expect(solverConfidence(options(0.2, 0.4, 0.4), 'bet:small')).toBe('standard');
    expect(solverConfidence(options(0.45, 0.3, 0.25), 'bet:small')).toBe('close');
  });

  it('for a mistake, rates how rarely the solver makes the chosen kind of play', () => {
    const mistake = { grade: 'mistake', evLoss: 0.2, chosen: 'check', bestId: 'bet:small' } as const;
    expect(confidenceForChoice(answer(options(0.05, 0.5, 0.45)), mistake)).toBe('clear');
    expect(confidenceForChoice(answer(options(0.25, 0.7, 0.05)), mistake)).toBe('standard');
    expect(confidenceForChoice(answer(options(0.25, 0.7, 0.05)), { ...mistake, chosen: 'bet:large' })).toBe('close');
  });

  it('keeps the confidence of the answer for a good choice, a chart answer and a rare spot', () => {
    const close = answer(options(0.45, 0.3, 0.25));
    for (const id of ['bet:small', 'bet:large']) expect(confidenceForChoice(close, gradeAction(close, id, POT))).toBe('close');
    const rare = answer(options(0.02, 0.5, 0.48), { confidence: 'uncertain' });
    expect(gradeAction(rare, 'check', POT).grade).toBe('mistake');
    expect(confidenceForChoice(rare, gradeAction(rare, 'check', POT))).toBe('uncertain');
    const chart = answer(options(0.02, 0.5, 0.48), { source: 'chart', confidence: 'standard' });
    expect(confidenceForChoice(chart, gradeAction(chart, 'check', POT))).toBe('standard');
  });
});
