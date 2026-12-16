import { COMBO_CARDS, NUM_COMBOS } from '../../core/hands';
import type { PreparedBoard } from '../../equity/prepared';

/**
 * Exact two-sided bucket scores on a prepared board (src/equity/prepared.ts): one walk over the
 * stored runout order gives every combo's wins against every bucket of the other side's range,
 * with card removal. Order format: low 11 bits combo index, bit 15 set on the first combo of each
 * tie group.
 */

const GROUP_START = 0x8000;
const COMBO_MASK = 0x07ff;

export interface LiveSet {
  /** Global combo indices of the live combos, ascending. */
  idx: Int32Array;
  /** Local index per global combo (-1 = not live). */
  loc: Int16Array;
  ca: Int32Array;
  cb: Int32Array;
  n: number;
}

/** Live set of combos with weight in any of the given ranges, minus board-dead combos. */
export function liveSet(prep: PreparedBoard, ranges: readonly ArrayLike<number>[]): LiveSet {
  const loc = new Int16Array(NUM_COMBOS).fill(-1);
  const tmp: number[] = [];
  for (let i = 0; i < NUM_COMBOS; i++) {
    if (prep.strengthNow[i] === 0) continue;
    let any = false;
    for (const r of ranges) if (r[i] > 0) any = true;
    if (!any) continue;
    loc[i] = tmp.length;
    tmp.push(i);
  }
  const idx = Int32Array.from(tmp);
  const ca = Int32Array.from(tmp, (i) => COMBO_CARDS[i][0]);
  const cb = Int32Array.from(tmp, (i) => COMBO_CARDS[i][1]);
  return { idx, loc, ca, cb, n: idx.length };
}

/** Runout order restricted to a live set: local indices, bit 15 on the first live combo of each tie group. */
export interface CompactOrder {
  data: Uint16Array;
  /** start of runout r = off[r]; end = off[r + 1]. */
  off: Int32Array;
  runoutCount: number;
}

export function compactOrder(prep: PreparedBoard, live: LiveSet): CompactOrder {
  const { order, runoutCount, rowLength: ROW } = prep;
  const loc = live.loc;
  const off = new Int32Array(runoutCount + 1);
  let total = 0;
  for (let k = 0, e = order.length; k < e; k++) if (loc[order[k] & COMBO_MASK] >= 0) total++;
  const data = new Uint16Array(total);
  let p = 0;
  for (let r = 0; r < runoutCount; r++) {
    off[r] = p;
    let pending = false; // a group started but none of its members kept yet
    for (let k = r * ROW, end = k + ROW; k < end; k++) {
      const e = order[k];
      if (e & GROUP_START) pending = true;
      const i = loc[e & COMBO_MASK];
      if (i < 0) continue;
      data[p++] = i | (pending ? GROUP_START : 0);
      pending = false;
    }
  }
  off[runoutCount] = p;
  return { data, off, runoutCount };
}

/** Scores of a two-sided bucket sweep (see bucketSweep). */
export interface BucketScores {
  /** [local combo * gb + bb bucket]: score of an IP-side combo against each BB bucket (0 for other combos). */
  ip: Float64Array;
  /** [local combo * gi + ip bucket]: score of a BB-side combo against each IP bucket. */
  bb: Float64Array;
  gi: number;
  gb: number;
}

/**
 * Exact scores of every combo against every bucket of the other side's range, in one walk over the
 * compact order. Each side's range is partitioned into buckets (`bIp[i]` / `bBb[i]`, -1 = combo not
 * in that side's range), so every combo adds its weight to at most one vector per side: the
 * contribution step is O(1) and only scoring costs O(buckets). A score is the bucket weight the
 * combo beats plus half the weight it ties, with card removal, summed over all runouts.
 *
 * Ties: half of the tie group is added to the running totals, the members are scored (the
 * identical combo, which the card-removal terms subtract twice, is added back), then the other half
 * is added.
 */
export function bucketSweep(
  co: CompactOrder,
  live: LiveSet,
  wIp: Float64Array,
  bIp: Int32Array,
  gi: number,
  wBb: Float64Array,
  bBb: Int32Array,
  gb: number,
): BucketScores {
  const { data, off, runoutCount } = co;
  const { ca, cb, n } = live;
  const sIp = new Float64Array(n * gb);
  const sBb = new Float64Array(n * gi);
  // Running weight below the current position: per card and bucket, and in total, per side.
  const midI = new Float64Array(52 * gi);
  const totI = new Float64Array(gi);
  const midB = new Float64Array(52 * gb);
  const totB = new Float64Array(gb);
  // Per combo: bucket on each side (-1 = none), half weights, card row offsets per side.
  const vI = new Int32Array(n);
  const vB = new Int32Array(n);
  const hI = new Float64Array(n);
  const hB = new Float64Array(n);
  const aI = new Int32Array(n);
  const bI = new Int32Array(n);
  const aB = new Int32Array(n);
  const bB = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    vI[i] = bIp[i] >= 0 && wIp[i] > 0 ? bIp[i] : -1;
    vB[i] = bBb[i] >= 0 && wBb[i] > 0 ? bBb[i] : -1;
    hI[i] = 0.5 * wIp[i];
    hB[i] = 0.5 * wBb[i];
    aI[i] = ca[i] * gi;
    bI[i] = cb[i] * gi;
    aB[i] = ca[i] * gb;
    bB[i] = cb[i] * gb;
  }
  for (let r = 0; r < runoutCount; r++) {
    midI.fill(0);
    totI.fill(0);
    midB.fill(0);
    totB.fill(0);
    const end = off[r + 1];
    let k = off[r];
    while (k < end) {
      const g0 = k;
      k++;
      while (k < end && (data[k] & GROUP_START) === 0) k++;
      const tie = k - g0 > 1;
      // Add the first half (ties) or nothing (single combo) before scoring.
      if (tie) {
        for (let j = g0; j < k; j++) {
          const i = data[j] & COMBO_MASK;
          const vi = vI[i];
          if (vi >= 0) {
            const x = hI[i];
            midI[aI[i] + vi] += x;
            midI[bI[i] + vi] += x;
            totI[vi] += x;
          }
          const vb = vB[i];
          if (vb >= 0) {
            const x = hB[i];
            midB[aB[i] + vb] += x;
            midB[bB[i] + vb] += x;
            totB[vb] += x;
          }
        }
      }
      for (let j = g0; j < k; j++) {
        const i = data[j] & COMBO_MASK;
        const vi = vI[i];
        const vb = vB[i];
        if (vi >= 0) {
          const base = i * gb;
          const a = aB[i];
          const b = bB[i];
          for (let m = 0; m < gb; m++) sIp[base + m] += totB[m] - midB[a + m] - midB[b + m];
          if (tie && vb >= 0) sIp[base + vb] += hB[i];
        }
        if (vb >= 0) {
          const base = i * gi;
          const a = aI[i];
          const b = bI[i];
          for (let m = 0; m < gi; m++) sBb[base + m] += totI[m] - midI[a + m] - midI[b + m];
          if (tie && vi >= 0) sBb[base + vi] += hI[i];
        }
      }
      // Add the (second half of the) group.
      const f = tie ? 1 : 2;
      for (let j = g0; j < k; j++) {
        const i = data[j] & COMBO_MASK;
        const vi = vI[i];
        if (vi >= 0) {
          const x = f * hI[i];
          midI[aI[i] + vi] += x;
          midI[bI[i] + vi] += x;
          totI[vi] += x;
        }
        const vb = vB[i];
        if (vb >= 0) {
          const x = f * hB[i];
          midB[aB[i] + vb] += x;
          midB[bB[i] + vb] += x;
          totB[vb] += x;
        }
      }
    }
  }
  return { ip: sIp, bb: sBb, gi, gb };
}
