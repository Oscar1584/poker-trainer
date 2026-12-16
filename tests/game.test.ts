import { describe, expect, it } from 'vitest';
import { configFor, replay, srpPreflopHistory, applyAction } from '../src/strategy/game';

describe('chip accounting at 30bb', () => {
  const cfg = configFor(30);
  for (const opener of ['UTG', 'HJ', 'BTN'] as const) {
    it(`${opener} opens 2.2, BB calls: pot 5.9, stacks 27.8 / 26.8`, () => {
      const st = replay(cfg, srpPreflopHistory(cfg, opener));
      expect(st.pot).toBeCloseTo(5.9, 6);
      expect(st.stacks[opener]).toBeCloseTo(27.8, 6);
      expect(st.stacks.BB).toBeCloseTo(26.8, 6);
      expect(st.stacks.SB).toBeCloseTo(29.5, 6);
      expect(st.folded.has('SB')).toBe(true);
    });
  }
  it('BB facing an open needs 1.2 to win 4.7 (20.3%)', () => {
    const st = replay(cfg, srpPreflopHistory(cfg, 'BTN', 'none'));
    expect(st.pot).toBeCloseTo(4.7, 6);
    const toCall = st.lastAggressorTo - (st.streetBets.BB ?? 0);
    expect(toCall).toBeCloseTo(1.2, 6);
    expect(toCall / (st.pot + toCall)).toBeCloseTo(0.2034, 3);
  });
  it('flop bet and call adds to pot; all-in caps at stack', () => {
    let st = replay(cfg, srpPreflopHistory(cfg, 'BTN'));
    st = applyAction(st, { street: 'flop', seat: 'BB', action: { kind: 'check' } });
    st = applyAction(st, { street: 'flop', seat: 'BTN', action: { kind: 'bet', size: 'small', to: 2 } });
    st = applyAction(st, { street: 'flop', seat: 'BB', action: { kind: 'call' } });
    expect(st.pot).toBeCloseTo(9.9, 6);
    st = applyAction(st, { street: 'turn', seat: 'BB', action: { kind: 'check' } });
    st = applyAction(st, { street: 'turn', seat: 'BTN', action: { kind: 'allin' } });
    expect(st.stacks.BTN).toBeCloseTo(1, 6); // only 24.8 can be called
    st = applyAction(st, { street: 'turn', seat: 'BB', action: { kind: 'call' } });
    expect(st.stacks.BB).toBe(0);
    expect(st.pot).toBeCloseTo(9.9 + 24.8 + 24.8, 6);
  });
});
