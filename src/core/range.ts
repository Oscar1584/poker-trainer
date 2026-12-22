import { type Card, CardSet } from './cards';
import { CLASS_COMBOS, COMBO_CARDS, COMBO_CLASS, NUM_COMBOS } from './hands';

/** A range is a weight (0..1) per combo index (1326). */
export type Range = Float64Array;

export const emptyRange = (): Range => new Float64Array(NUM_COMBOS);

/** Build a range from per-class weights, e.g. { AA: 1, AKs: 1, A5s: 0.5 }. */
export function rangeFromClasses(weights: Record<string, number> | Map<string, number>): Range {
  const r = emptyRange();
  const entries = weights instanceof Map ? weights.entries() : Object.entries(weights);
  for (const [cls, w] of entries) {
    const combos = CLASS_COMBOS.get(cls);
    if (!combos) throw new Error(`Unknown hand class: ${cls}`);
    for (const ci of combos) r[ci] = w;
  }
  return r;
}

/** Copy of the range with every combo that uses a dead card set to 0. */
export function removeDead(range: Range, dead: readonly Card[]): Range {
  const set = CardSet.of(dead);
  const r = new Float64Array(range);
  for (let i = 0; i < NUM_COMBOS; i++) {
    if (r[i] === 0) continue;
    const [a, b] = COMBO_CARDS[i];
    if (set.has(a) || set.has(b)) r[i] = 0;
  }
  return r;
}

/** Total weighted combos. */
export function rangeSize(range: Range): number {
  let s = 0;
  for (let i = 0; i < NUM_COMBOS; i++) s += range[i];
  return s;
}

export { COMBO_CLASS };
