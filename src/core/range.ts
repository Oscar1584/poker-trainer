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

/** Per-class average weight (for 13x13 grids). Dead combos count as absent. */
export function classWeights(range: Range): Map<string, { weight: number; combos: number; live: number }> {
  const m = new Map<string, { weight: number; combos: number; live: number }>();
  for (const [cls, combos] of CLASS_COMBOS) {
    let w = 0;
    let live = 0;
    for (const ci of combos) {
      w += range[ci];
      if (range[ci] > 0) live++;
    }
    m.set(cls, { weight: combos.length ? w / combos.length : 0, combos: w, live });
  }
  return m;
}

/** Multiply two ranges elementwise (e.g. range x action frequency). */
export function scaleRange(range: Range, freq: ArrayLike<number>): Range {
  const r = emptyRange();
  for (let i = 0; i < NUM_COMBOS; i++) r[i] = range[i] * freq[i];
  return r;
}

export { COMBO_CLASS };
