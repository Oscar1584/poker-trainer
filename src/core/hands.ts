import { type Card, RANKS, makeCard, rankOf, suitOf } from './cards';

/**
 * 169 starting-hand classes ("AA", "AKs", "AKo") and 1326 two-card combos.
 * Combo index: for c1 > c2, index = c1 * (c1 - 1) / 2 + c2  (0..1325).
 */
export const NUM_COMBOS = 1326;

export const comboIndex = (a: Card, b: Card): number => {
  const hi = a > b ? a : b;
  const lo = a > b ? b : a;
  return (hi * (hi - 1)) / 2 + lo;
};

/** combo index -> [higher card, lower card] */
export const COMBO_CARDS: readonly (readonly [Card, Card])[] = (() => {
  const out: [Card, Card][] = new Array(NUM_COMBOS);
  for (let hi = 1; hi < 52; hi++) for (let lo = 0; lo < hi; lo++) out[comboIndex(hi, lo)] = [hi, lo];
  return out;
})();

/** Hand class name for two cards, e.g. "AKs", "T9o", "77". Higher rank first. */
export function handClassOf(a: Card, b: Card): string {
  let r1 = rankOf(a);
  let r2 = rankOf(b);
  if (r1 < r2) [r1, r2] = [r2, r1];
  if (r1 === r2) return RANKS[r1] + RANKS[r2];
  return RANKS[r1] + RANKS[r2] + (suitOf(a) === suitOf(b) ? 's' : 'o');
}

/** All 169 classes in the usual 13x13 grid order: row i, col j (A first). Pairs on the diagonal,
 * suited above (col > row), offsuit below. */
export const GRID: readonly (readonly string[])[] = (() => {
  const g: string[][] = [];
  for (let i = 12; i >= 0; i--) {
    const row: string[] = [];
    for (let j = 12; j >= 0; j--) {
      if (i === j) row.push(RANKS[i] + RANKS[j]);
      else if (j < i) row.push(RANKS[i] + RANKS[j] + 's');
      else row.push(RANKS[j] + RANKS[i] + 'o');
    }
    g.push(row);
  }
  return g;
})();

export const ALL_CLASSES: readonly string[] = GRID.flat();

/** Combos (as combo indices) belonging to a hand class. */
export function combosOfClass(cls: string): number[] {
  const r1 = RANKS.indexOf(cls[0]);
  const r2 = RANKS.indexOf(cls[1]);
  const kind = cls.length === 2 ? 'p' : cls[2];
  const out: number[] = [];
  for (let s1 = 0; s1 < 4; s1++)
    for (let s2 = 0; s2 < 4; s2++) {
      if (kind === 'p' && s2 <= s1) continue;
      if (kind === 's' && s1 !== s2) continue;
      if (kind === 'o' && s1 === s2) continue;
      out.push(comboIndex(makeCard(r1, s1), makeCard(r2, s2)));
    }
  return out;
}

export const CLASS_COMBOS: ReadonlyMap<string, readonly number[]> = new Map(
  ALL_CLASSES.map((c) => [c, combosOfClass(c)]),
);

/** combo index -> hand class */
export const COMBO_CLASS: readonly string[] = COMBO_CARDS.map(([a, b]) => handClassOf(a, b));

export const classComboCount = (cls: string): number => (cls.length === 2 ? 6 : cls[2] === 's' ? 4 : 12);
