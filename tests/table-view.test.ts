import { expect, it } from 'vitest';
import { tableView } from '../src/session/tableView';
import { flopSpot } from './helpers/spots';

it('shows the pot, stacks and cards of a flop spot', () => {
  const spot = flopSpot('BTN', 'As7d2c', 'JhTh');
  const v = tableView(spot);
  const seat = (name: string) => v.seats.find((s) => s.seat === name)!;
  expect(v.pot).toBeCloseTo(5.9, 6);
  expect(seat('BTN').stack).toBeCloseTo(27.8, 6);
  expect(seat('BB').stack).toBeCloseTo(26.8, 6);
  expect(v.spr).toBe(4.5); // 26.8 / 5.9
  expect(v.boardSlots).toBe(3);
  expect(v.seats.filter((s) => !s.folded).map((s) => s.seat).sort()).toEqual(['BB', 'BTN']);
  expect(v.seats.find((s) => s.isHero)!.cards).toEqual(spot.heroCards);
  expect(seat('BB')).toMatchObject({ label: 'checks', cards: 'back' });
  expect(v.seats.every((s) => s.bet === 0)).toBe(true); // preflop bets are in the pot now
});
