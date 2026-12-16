import { describe, expect, it } from 'vitest';
import { createMockSession } from '../src/ui/mock/mockController';
import { historyLines, spotToTableView } from '../src/ui/tableView';
import { legalActions } from '../src/strategy/actions';
import { configFor, srpPreflopHistory } from '../src/strategy/game';
import { parseCards } from '../src/core/cards';
import type { Spot } from '../src/strategy/types';
import type { SessionOptions } from '../src/session/types';

const opts: SessionOptions = { mode: 'practice', style: 'guided', modules: ['preflop', 'flop'], newPerDay: 10, maxSpots: 6 };

describe('table view from a spot', () => {
  const cfg = configFor(30);
  const history = [...srpPreflopHistory(cfg, 'BTN', 'call'), { street: 'flop' as const, seat: 'BB' as const, action: { kind: 'check' as const } }];
  const spot: Spot = {
    id: 'x',
    node: 'flop_cbet',
    depth: 30,
    opener: 'BTN',
    defender: 'BB',
    hero: 'BTN',
    heroCards: parseCards('JhTh') as [number, number],
    board: parseCards('As7d2c'),
    history,
    pot: 5.9,
    stacks: { BTN: 27.8, BB: 26.8 },
    toCall: 0,
  };
  it('matches the 30bb game facts', () => {
    const v = spotToTableView(spot);
    expect(v.pot).toBeCloseTo(5.9, 6);
    expect(v.seats.find((s) => s.seat === 'BTN')!.stack).toBeCloseTo(27.8, 6);
    expect(v.seats.find((s) => s.seat === 'BB')!.stack).toBeCloseTo(26.8, 6);
    expect(v.spr!).toBeCloseTo(26.8 / 5.9, 6);
    expect(v.boardSlots).toBe(3);
    expect(v.seats.filter((s) => !s.folded).map((s) => s.seat).sort()).toEqual(['BB', 'BTN']);
    expect(v.seats.find((s) => s.isHero)!.cards).toEqual(spot.heroCards);
    expect(v.seats.find((s) => s.seat === 'BB')!.label).toBe('checks');
    expect(v.seats.every((s) => s.bet === 0)).toBe(true); // preflop bets are in the pot now
  });
  it('writes readable history lines', () => {
    const lines = historyLines(spot);
    expect(lines[0]).toBe('Preflop: folds to BTN, BTN opens 2.2bb, SB folds, BB calls');
    expect(lines[1]).toBe('Flop (5.9bb): BB checks');
  });
});

describe('demo controller', () => {
  it('deals legal spots and grades with the real rule', async () => {
    const c = createMockSession(opts);
    let n = 0;
    for (;;) {
      const p = await c.next();
      if (!p) break;
      n++;
      expect(p.index).toBe(n);
      expect(p.legal.map((l) => l.id)).toEqual(legalActions(p.spot).map((l) => l.id));
      expect(p.guided.length).toBeGreaterThan(0);
      const res = await c.strategy();
      expect(res.actions.map((a) => a.id).sort()).toEqual(p.legal.map((l) => l.id).sort());
      const sum = res.actions.reduce((s, a) => s + a.freq, 0);
      expect(sum).toBeCloseTo(1, 6);
      expect(res.actions[0].id).toBe(res.bestId);
      const worst = res.actions[res.actions.length - 1].id;
      const fb = await c.answer(worst, 1000);
      if (worst === res.bestId) expect(fb.grade.grade).toBe('best');
      else expect(fb.grade.evLoss).toBeGreaterThan(0);
      expect(fb.explanation.short.length).toBeGreaterThan(0);
      expect(Object.keys(res.display!.hero!.classes).length).toBe(169);
    }
    expect(n).toBe(6);
    const s = await c.end();
    expect(s.decisions).toBe(6);
    expect(s.best + s.acceptable + s.mistakes).toBe(6);
  }, 20_000);

  it('opens a postflop spot at pot 5.9 with stacks 27.8 / 26.8', async () => {
    const c = createMockSession({ ...opts, modules: ['flop'], style: 'quick' });
    const p = (await c.next())!;
    expect(p.guided).toEqual([]);
    expect(p.spot.pot).toBeCloseTo(5.9, 6);
    expect(p.table.spr!).toBeCloseTo(4.54, 2);
  });
});
