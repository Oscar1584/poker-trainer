import type { Card } from '../../core/cards';
import { ALL_CLASSES, CLASS_COMBOS, COMBO_CARDS } from '../../core/hands';
import type { ActionId, RangeCell, RangeDisplay } from '../types';
import { GROUPS } from './groups';

const r3 = (x: number) => Math.round(x * 1000) / 1000;

/** Average over live combos for the weight, and over the reaching range for actions and hand groups. */
export function rangeDisplay(
  side: { loc: Int32Array; group: ArrayLike<number> },
  blocked: readonly Card[],
  label: string,
  reach: (i: number) => number,
  actions?: { ids: ActionId[]; freq: (i: number, k: number) => number },
): RangeDisplay {
  const classes: Record<string, RangeCell> = {};
  for (const cls of ALL_CLASSES) {
    let live = 0;
    let weight = 0;
    const sums = new Array<number>(actions?.ids.length ?? 0).fill(0);
    const hit = new Array<number>(GROUPS.length).fill(0);
    for (const c of CLASS_COMBOS.get(cls)!) {
      const [x, y] = COMBO_CARDS[c];
      if (blocked.includes(x) || blocked.includes(y)) continue;
      live++;
      const i = side.loc[c];
      if (i < 0) continue;
      const w = reach(i);
      if (w <= 0) continue;
      weight += w;
      if (actions) for (let k = 0; k < sums.length; k++) sums[k] += w * actions.freq(i, k);
      const group = side.group[i];
      hit[group < 0 ? GROUPS.indexOf('air') : group] += w;
    }
    if (!weight) continue;
    const cell: RangeCell = { weight: r3(weight / live) };
    if (actions) cell.actions = Object.fromEntries(actions.ids.map((id, k) => [id, r3(sums[k] / weight)]));
    cell.hit = Object.fromEntries(GROUPS.flatMap((group, k) => {
      const share = r3(hit[k] / weight);
      return share ? [[group, share]] : [];
    }));
    classes[cls] = cell;
  }
  return { label, classes };
}
