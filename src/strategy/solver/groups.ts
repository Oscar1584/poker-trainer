import type { HandClass } from '../../core/handclass';
import type { HandGroup } from '../types';

/*
 * Hand groups (strong, medium, weak, draw, nothing): how strong a hand is within its own range on
 * this board. Concepts, stats and the range grids are keyed by them.
 */

export const GROUPS: readonly HandGroup[] = ['value', 'medium', 'weak', 'draw', 'air'];

const STRONG_MADE: ReadonlySet<string> = new Set(['straight_flush', 'quads', 'full_house', 'flush', 'straight', 'set', 'trips', 'two_pair', 'overpair', 'top_pair']);
const NO_PAIR: ReadonlySet<string> = new Set(['ace_high', 'king_high', 'no_pair']);

/** Clean outs that make a hand below top pair a draw. */
const DRAW_MIN_OUTS = 8;
/** Percentile within the player's own range, and equity against the other range. */
const VALUE = { percentile: 0.75, equity: 0.62 };
const MEDIUM = { percentile: 0.45, equity: 0.45 };
/** Turn ranges are narrow, so there equity alone also makes a pair or better strong or medium. */
const TURN_VALUE_EQUITY = 0.75;
const TURN_MEDIUM_EQUITY = 0.55;

export function groupOf(hc: HandClass, percentile: number, equity: number, turn: boolean): HandGroup {
  const paired = !NO_PAIR.has(hc.made) && hc.made !== 'board_plays';
  if (hc.outs >= DRAW_MIN_OUTS && !STRONG_MADE.has(hc.made)) return 'draw';
  if (percentile >= VALUE.percentile && equity >= VALUE.equity) return 'value';
  if (turn && paired && equity >= TURN_VALUE_EQUITY) return 'value';
  if (percentile >= MEDIUM.percentile && equity >= MEDIUM.equity) return 'medium';
  if (turn && paired && equity >= TURN_MEDIUM_EQUITY) return 'medium';
  if (paired) return 'weak';
  return hc.made === 'board_plays' && equity >= 0.3 ? 'weak' : 'air';
}

/** Weighted percentile (0..1) of each hand by equity. Hands with equal equity share one. */
export function weightedPercentiles(weights: Float64Array, equity: Float64Array): Float64Array {
  const order = Array.from(weights.keys()).sort((a, b) => equity[a] - equity[b] || a - b);
  const total = weights.reduce((sum, w) => sum + w, 0);
  const out = new Float64Array(weights.length);
  let below = 0;
  for (let start = 0; start < order.length; ) {
    let end = start;
    let tied = 0;
    while (end < order.length && equity[order[end]] === equity[order[start]]) tied += weights[order[end++]];
    const percentile = total > 0 ? (below + tied / 2) / total : 0;
    for (let i = start; i < end; i++) out[order[i]] = percentile;
    below += tied;
    start = end;
  }
  return out;
}
