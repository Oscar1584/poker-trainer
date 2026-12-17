import { describe, expect, it } from 'vitest';
import { createSession } from '../src/session/controller';
import { availableModules, curriculum, getModule } from '../src/spots/curriculum';
import { createFakePostflopModel } from '../src/spots/fakeModel';
import { modelSupports } from '../src/strategy/capabilities';
import { preflopStrategy } from '../src/strategy/preflop';

// No capability mock here: the Turn and Full hand modules follow src/strategy/capabilities.ts.
describe('Turn and Full hand availability', () => {
  it('both modules are offered exactly when the model answers the turn', () => {
    const on = modelSupports('turn');
    expect(availableModules().includes('turn')).toBe(on);
    expect(availableModules().includes('hand')).toBe(on);
    expect(getModule('turn')!.available).toBe(on);
    expect(getModule('hand')!.available).toBe(on);
    expect(curriculum({ modules: ['turn'] }).length > 0).toBe(on);
  });

  it('a full-hand session deals nothing while the turn is off', async () => {
    const events: unknown[] = [];
    const s = createSession(
      { mode: 'practice', style: 'quick', modules: ['hand'], newPerDay: 10 },
      {
        getStrategy: async (spot) => preflopStrategy(spot),
        model: createFakePostflopModel(),
        db: { append: async (e) => void events.push(e), all: async () => [] },
        now: () => 0,
        seed: 1,
        modelStreets: ['preflop', 'flop'],
      },
    );
    expect(await s.next()).toBeNull();
  });
});
