/**
 * Groups decisions to show where EV is lost. Only counted decisions are used.
 */
import type { DecisionRecord } from './derive';

/** Decisions per half of the trend: the last 10 are compared with the 10 before. */
const TREND_WINDOW = 10;

export interface LossTrend {
  /** Mean bb lost per decision over the last decisions, and over as many before them. */
  recent: number;
  previous: number;
}

export interface LossGroup {
  key: string;
  /** First decision of the group, to build a label from. */
  first: DecisionRecord;
  n: number;
  best: number;
  acceptable: number;
  mistakes: number;
  evLoss: number;
  /** Null while the group has too few decisions to compare. */
  trend: LossTrend | null;
}

const mean = (xs: readonly number[]): number => xs.reduce((s, x) => s + x, 0) / xs.length;

function lossTrend(losses: readonly number[]): LossTrend | null {
  if (losses.length < 2 * TREND_WINDOW) return null;
  return { recent: mean(losses.slice(-TREND_WINDOW)), previous: mean(losses.slice(-2 * TREND_WINDOW, -TREND_WINDOW)) };
}

/** Groups decisions (oldest first) by a key, most bb lost first. Decisions without a key are left out. */
export function groupLosses(decisions: readonly DecisionRecord[], keyOf: (d: DecisionRecord) => string | undefined): LossGroup[] {
  const members = new Map<string, DecisionRecord[]>();
  for (const d of decisions) {
    const key = d.counted ? keyOf(d) : undefined;
    if (!key) continue;
    const list = members.get(key);
    if (list) list.push(d);
    else members.set(key, [d]);
  }
  const groups = [...members].map(([key, list]): LossGroup => {
    const losses = list.map((d) => d.evLoss);
    const count = (grade: DecisionRecord['grade']) => list.filter((d) => d.grade === grade).length;
    return {
      key,
      first: list[0],
      n: list.length,
      best: count('best'),
      acceptable: count('acceptable'),
      mistakes: count('mistake'),
      evLoss: losses.reduce((s, x) => s + x, 0),
      trend: lossTrend(losses),
    };
  });
  return groups.sort((a, b) => b.evLoss - a.evLoss || b.n - a.n || (a.key < b.key ? -1 : 1));
}
