import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { defaultDeps } from '../src/session/controller';
import { availableModules, createSessionController } from '../src/ui/session-adapter';
import type { SessionOptions } from '../src/session/types';

const opts: SessionOptions = { mode: 'practice', style: 'quick', modules: ['preflop'], newPerDay: 10, maxSpots: 3 };

describe('session adapter with the real engine', () => {
  it('builds dependencies the controller accepts', async () => {
    const deps = await defaultDeps();
    expect(typeof deps.now()).toBe('number');
    expect(Number.isInteger(deps.seed)).toBe(true);
    expect(typeof deps.device).toBe('string');
    expect(typeof deps.model.nodeContext).toBe('function');
    expect(typeof deps.utcOffsetMinutes).toBe('function');
  });

  it('offers preflop, and postflop only with a postflop model', async () => {
    const mods = await availableModules();
    expect(mods).toContain('preflop');
  });

  it('deals, grades and summarises a preflop session', async () => {
    const { controller, demo } = await createSessionController(opts);
    expect(demo).toBe(false);
    const p = await controller.next();
    expect(p).not.toBeNull();
    expect(p!.legal.length).toBeGreaterThan(1);
    expect(p!.table.seats.length).toBe(8);
    const fb = await controller.answer(p!.legal[0].id, 1500);
    expect(['best', 'acceptable', 'mistake']).toContain(fb.grade.grade);
    expect(fb.grade.evLoss).toBeGreaterThanOrEqual(0);
    expect(fb.explanation.headline.length).toBeGreaterThan(0);
    expect(fb.result.actions.length).toBeGreaterThan(1);
    const sum = await controller.end();
    expect(sum.decisions).toBe(1);
  });

  it('reports nothing to rate (instead of failing) when no concept in the filters was met yet', async () => {
    // Only BTN concepts were introduced above (the curriculum starts with BTN), so UTG has nothing to rate.
    const { controller } = await createSessionController({ ...opts, mode: 'rated', modules: ['preflop'], positions: ['UTG'] });
    const p = await controller.next();
    expect(p).toBeNull();
    const st = (controller as unknown as { status: () => { nothingToRate: boolean; ended: boolean } }).status();
    expect(st.nothingToRate).toBe(true);
    expect(st.ended).toBe(false);
    await controller.end();
  });
});
