import { describe, expect, it } from 'vitest';
import { confidenceForChoice, gradeAction } from '../src/strategy/grade';
import type { StrategyResult } from '../src/strategy/types';

function result(evs: Record<string, number>, confidence: StrategyResult['confidence'], source: StrategyResult['source'] = 'model-v1'): StrategyResult {
  const actions = Object.entries(evs)
    .map(([id, ev]) => ({ id, ev, freq: 0 }))
    .sort((a, b) => b.ev - a.ev);
  actions[0].freq = 1;
  return { spotId: 'x', source, actions, bestId: actions[0].id, confidence, facts: {} } as unknown as StrategyResult;
}

describe('confidence shown for a choice', () => {
  const pot = 5.9;
  it('uses the best-vs-chosen gap for a model mistake', () => {
    const r = result({ 'bet:medium': 7.13, 'bet:small': 7.04, check: 5.64 }, 'close');
    const g = gradeAction(r, 'check', pot);
    expect(g.grade).toBe('mistake');
    expect(confidenceForChoice(r, g, pot)).toBe('clear');
  });
  it('keeps the result confidence for best and acceptable answers', () => {
    const r = result({ 'bet:medium': 7.13, 'bet:small': 7.1, check: 5.64 }, 'close');
    expect(confidenceForChoice(r, gradeAction(r, 'bet:medium', pot), pot)).toBe('close');
    expect(confidenceForChoice(r, gradeAction(r, 'bet:small', pot), pot)).toBe('close');
  });
  it('never hides an uncertain spot', () => {
    const r = result({ 'bet:medium': 7.13, check: 5.64 }, 'uncertain');
    expect(confidenceForChoice(r, gradeAction(r, 'check', pot), pot)).toBe('uncertain');
  });
});
