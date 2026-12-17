import { describe, expect, it } from 'vitest';
import { checkBackUndervalued, confidenceForChoice, gradeAction } from '../src/strategy/grade';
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

describe('checking back strong hands on the flop', () => {
  const pot = 5.9;
  const flop = (group: string): StrategyResult =>
    ({ ...result({ 'bet:medium': 7.13, 'bet:small': 7.04, check: 5.64 }, 'clear'), node: 'flop_cbet', facts: { heroHandGroup: group } }) as StrategyResult;
  it('shows a value or medium check-back mistake as uncertain, keeping the grade', () => {
    for (const group of ['value', 'medium']) {
      const r = flop(group);
      const g = gradeAction(r, 'check', pot);
      expect(g.grade).toBe('mistake');
      expect(checkBackUndervalued(r, g)).toBe(true);
      expect(confidenceForChoice(r, g, pot)).toBe('uncertain');
    }
  });
  it('leaves weak hands, bets and other nodes alone', () => {
    const weak = flop('air');
    expect(confidenceForChoice(weak, gradeAction(weak, 'check', pot), pot)).toBe('clear');
    const v = flop('value');
    expect(checkBackUndervalued(v, gradeAction(v, 'bet:small', pot))).toBe(false);
    const turn = { ...flop('value'), node: 'turn_barrel' } as StrategyResult;
    expect(checkBackUndervalued(turn, gradeAction(turn, 'check', pot))).toBe(false);
  });
});
