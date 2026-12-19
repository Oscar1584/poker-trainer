import { describe, expect, it } from 'vitest';
import { checkBackUndervalued, confidenceForChoice, confidenceFromGap, decisionGap, gradeAction, sizeGap, solverConfidence } from '../src/strategy/grade';
import type { ActionEval, StrategyResult } from '../src/strategy/types';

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
    const r = result({ 'bet:large': 7.13, 'bet:small': 7.04, check: 5.64 }, 'close');
    const g = gradeAction(r, 'check', pot);
    expect(g.grade).toBe('mistake');
    expect(confidenceForChoice(r, g, pot)).toBe('clear');
  });
  it('keeps the result confidence for best and acceptable answers', () => {
    const r = result({ 'bet:large': 7.13, 'bet:small': 7.1, check: 5.64 }, 'close');
    expect(confidenceForChoice(r, gradeAction(r, 'bet:large', pot), pot)).toBe('close');
    expect(confidenceForChoice(r, gradeAction(r, 'bet:small', pot), pot)).toBe('close');
  });
  it('rates the decision, not the size: close sizes with a clear check-or-bet are clear', () => {
    const actions = [
      { id: 'bet:large', ev: 7.13, freq: 0.5 },
      { id: 'bet:small', ev: 7.1, freq: 0.5 },
      { id: 'check', ev: 5.64, freq: 0 },
    ] as any;
    expect(decisionGap(actions)).toBeCloseTo(1.49, 6);
    expect(confidenceFromGap(actions, pot)).toBe('clear');
    expect(sizeGap(actions)!.gap).toBeCloseTo(0.03, 6);
    expect(confidenceFromGap([{ id: 'check', ev: 2, freq: 1 }, { id: 'bet:small', ev: 1.99, freq: 0 }] as any, pot)).toBe('close');
    expect(sizeGap([{ id: 'check', ev: 2, freq: 1 }, { id: 'bet:small', ev: 1.99, freq: 0 }] as any)).toBeNull();
    expect(decisionGap([{ id: 'call', ev: 1, freq: 1 }, { id: 'raise:3x', ev: 0.7, freq: 0 }, { id: 'fold', ev: 0, freq: 0 }] as any)).toBeCloseTo(0.3, 6);
  });
  it('solver answers rate how consistently the solver plays the hand', () => {
    const acts = (c: number, s: number, l: number) =>
      [
        { id: 'check', ev: 2.0, freq: c },
        { id: 'bet:small', ev: 2.01, freq: s },
        { id: 'bet:large', ev: 2.01, freq: l },
      ] as any;
    // Bets 95% split across sizes: clear, although every EV is within 0.01bb.
    expect(solverConfidence(acts(0.05, 0.5, 0.45), 'bet:small')).toBe('clear');
    expect(solverConfidence(acts(0.2, 0.4, 0.4), 'bet:small')).toBe('standard');
    expect(solverConfidence(acts(0.45, 0.3, 0.25), 'bet:small')).toBe('close');
    // A mistake: how rarely the solver plays the chosen kind.
    const r = { spotId: 'x', source: 'solver', actions: acts(0.05, 0.5, 0.45), bestId: 'bet:small', confidence: 'clear', facts: {} } as unknown as StrategyResult;
    const g = { grade: 'mistake', evLoss: 0.2, chosen: 'check', bestId: 'bet:small' } as const;
    expect(confidenceForChoice(r, g, pot)).toBe('clear');
    const r2 = { ...r, actions: acts(0.25, 0.7, 0.05) } as StrategyResult;
    expect(confidenceForChoice(r2, g, pot)).toBe('standard');
    expect(confidenceForChoice(r2, { ...g, chosen: 'bet:large' }, pot)).toBe('close');
  });
  it('never hides an uncertain spot', () => {
    const r = result({ 'bet:large': 7.13, check: 5.64 }, 'uncertain');
    expect(confidenceForChoice(r, gradeAction(r, 'check', pot), pot)).toBe('uncertain');
  });
});

describe('checking back strong hands on the flop', () => {
  const pot = 5.9;
  const flop = (group: string): StrategyResult =>
    ({ ...result({ 'bet:large': 7.13, 'bet:small': 7.04, check: 5.64 }, 'clear'), node: 'flop_cbet', facts: { heroHandGroup: group } }) as StrategyResult;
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

it('uses the recommended size for both gaps even when another size wins by rounding noise', () => {
  const actions: ActionEval[] = [
    { id: 'bet:large', label: 'Large', action: { kind: 'bet', size: 'large', to: 4 }, ev: 1, freq: 0.2 },
    { id: 'bet:small', label: 'Small', action: { kind: 'bet', size: 'small', to: 2 }, ev: 0.99, freq: 0.8 },
    { id: 'check', label: 'Check', action: { kind: 'check' }, ev: 0.6, freq: 0 },
  ];
  expect(decisionGap(actions, 'bet:small')).toBeCloseTo(0.39);
  expect(sizeGap(actions, 'bet:small')).toMatchObject({ best: { id: 'bet:small' }, gap: 0 });
});
