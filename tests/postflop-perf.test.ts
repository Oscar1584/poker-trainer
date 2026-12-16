import { describe, expect, it } from 'vitest';
import { parseCards } from '../src/core/cards';
import { clearSolutionCache, getSolution } from '../src/strategy/postflop/engine';
import { solveFlop } from '../src/strategy/postflop/solve';
import { SLOW } from './timing';

/*
 * Timing of a full flop solve (one matchup: all three nodes, every size). Target: under 600ms on a
 * desktop in Node once the code is warm. The assertion is loose so a busy machine does not fail
 * the suite; the real numbers are printed.
 */
describe('flop solve timing', () => {
  it('solves one matchup in well under a second', () => {
    clearSolutionCache();
    const cold = solveFlop('BTN', parseCards('Qh9d4c')).timings.total;
    const times: Record<string, number[]> = { UTG: [], HJ: [], BTN: [] };
    const fresh: number[] = [];
    for (const b of ['As7h2d', 'Kc8d3h', 'Th9h4c', '7s6s5c', 'QdQc4s', 'Jh8d2c']) {
      for (const seat of ['BTN', 'HJ', 'UTG'] as const) {
        const s = solveFlop(seat, parseCards(b));
        times[seat].push(s.timings.total);
        if (seat === 'BTN') fresh.push(s.timings.total); // includes preparing the board
      }
    }
    const med = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
    console.log(
      `cold first solve ${cold.toFixed(0)}ms; median warm: BTN (with board prep) ${med(times.BTN).toFixed(0)}ms, HJ ${med(times.HJ).toFixed(0)}ms, UTG ${med(times.UTG).toFixed(0)}ms; max ${Math.max(...Object.values(times).flat()).toFixed(0)}ms`,
    );
    expect(med(fresh)).toBeLessThan(1500 * SLOW);
    // Cached: a second request is instant.
    getSolution('UTG', parseCards('As7h2d'));
    const t = performance.now();
    getSolution('UTG', parseCards('As7h2d'));
    expect(performance.now() - t).toBeLessThan(5 * SLOW);
  }, 120000);
});
