/**
 * Maths for the hand-written SVG charts: scales, "nice" axis ticks and path strings.
 * Pure functions (no DOM) so they can be unit-tested.
 */
import { bucketStart, DAY_MS, type UtcOffset } from '../learn/derive';

export interface Scale {
  (v: number): number;
  domain: [number, number];
  range: [number, number];
}

/** Linear map from [d0, d1] to [r0, r1]. A zero-width domain maps everything to the middle. */
export function linearScale(domain: [number, number], range: [number, number]): Scale {
  const [d0, d1] = domain;
  const [r0, r1] = range;
  const span = d1 - d0;
  const f = ((v: number) => (span === 0 ? (r0 + r1) / 2 : r0 + ((v - d0) / span) * (r1 - r0))) as Scale;
  f.domain = domain;
  f.range = range;
  return f;
}

/** A "nice" step (1, 2, 2.5 or 5 times a power of ten) giving about `count` intervals over span. */
export function niceStep(span: number, count: number): number {
  if (!(span > 0) || !(count > 0)) return 1;
  const raw = span / count;
  const pow = Math.pow(10, Math.floor(Math.log10(raw)));
  const m = raw / pow;
  const nice = m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10;
  return nice * pow;
}

/**
 * Nice axis: expands [min, max] outwards to multiples of a nice step and lists the ticks.
 * A flat series (min == max) gets a small band around the value so the line is drawn mid-chart.
 */
export function niceTicks(min: number, max: number, count = 5): { min: number; max: number; ticks: number[]; step: number } {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return { min: 0, max: 1, ticks: [0, 1], step: 1 };
  if (min > max) [min, max] = [max, min];
  if (min === max) {
    const pad = Math.abs(min) > 0 ? Math.abs(min) * 0.1 : 1;
    min -= pad;
    max += pad;
  }
  const step = niceStep(max - min, count);
  const lo = Math.floor(min / step + 1e-9) * step;
  const hi = Math.ceil(max / step - 1e-9) * step;
  const ticks: number[] = [];
  for (let v = lo; v <= hi + step * 1e-6; v += step) ticks.push(Number(v.toFixed(10)));
  return { min: lo, max: hi, ticks, step };
}

/** SVG path "M x y L x y ..." through the points, skipping non-finite values (they break the line). */
export function linePath(points: readonly { x: number; y: number }[]): string {
  let d = '';
  let pen = false;
  for (const p of points) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) {
      pen = false;
      continue;
    }
    d += `${pen ? 'L' : 'M'}${round(p.x)} ${round(p.y)}`;
    pen = true;
  }
  return d;
}

/** Closed band between an upper and a lower line (same x values), e.g. rating ± RD. */
export function bandPath(xs: readonly number[], upper: readonly number[], lower: readonly number[]): string {
  const n = Math.min(xs.length, upper.length, lower.length);
  if (n === 0) return '';
  let d = `M${round(xs[0])} ${round(upper[0])}`;
  for (let i = 1; i < n; i++) d += `L${round(xs[i])} ${round(upper[i])}`;
  for (let i = n - 1; i >= 0; i--) d += `L${round(xs[i])} ${round(lower[i])}`;
  return d + 'Z';
}

/**
 * At most `max` evenly spread indices into an array of length n, always including the first and
 * last (used to pick which x labels to draw so they don't overlap).
 */
export function spreadIndices(n: number, max: number): number[] {
  if (n <= 0) return [];
  if (n <= max) return Array.from({ length: n }, (_, i) => i);
  if (max <= 1) return [n - 1];
  const out: number[] = [];
  for (let k = 0; k < max; k++) {
    const i = Math.round((k * (n - 1)) / (max - 1));
    if (out[out.length - 1] !== i) out.push(i);
  }
  return out;
}

/** Tick label: drops pointless decimals ("1500", "2.5", "0.25"). */
export function tickLabel(v: number, step: number): string {
  let digits = 0;
  while (digits < 4 && Math.abs(step * 10 ** digits - Math.round(step * 10 ** digits)) > 1e-6) digits++;
  const s = v.toFixed(digits);
  return s === '-0' ? '0' : s;
}

const round = (v: number): number => Math.round(v * 10) / 10;

export interface DailyPoint {
  /** Start of the local day. */
  t: number;
  rating: number;
  rd: number;
  /** Whether any counted decision fell on this day (otherwise the value carries over). */
  played: boolean;
}

/**
 * One point per local day for the last `days` days (today included): the rating at the end of
 * each day. Days without play carry the previous value; days before the first decision are left out.
 */
export function dailySeries(
  history: readonly { t: number; rating: number; rd: number }[],
  now: number,
  days: number,
  utcOffsetMinutes: UtcOffset = 0,
): DailyPoint[] {
  const HALF = DAY_MS / 2; // noon, so a daylight-saving change never skips or repeats a day
  const today = bucketStart(now, 'day', utcOffsetMinutes).start;
  const starts: number[] = [];
  for (let i = days - 1; i >= 0; i--) starts.push(bucketStart(today - i * DAY_MS + HALF, 'day', utcOffsetMinutes).start);
  const out: DailyPoint[] = [];
  let j = 0;
  let last: { rating: number; rd: number } | null = null;
  for (let d = 0; d < starts.length; d++) {
    const end = d + 1 < starts.length ? starts[d + 1] : Infinity;
    let played = false;
    while (j < history.length && history[j].t < end) {
      if (history[j].t >= starts[d]) played = true;
      last = history[j++];
    }
    if (last) out.push({ t: starts[d], rating: last.rating, rd: last.rd, played });
  }
  return out;
}

/** A bar is full at this many times the typical value. */
export const BAR_SPAN = 3;

/**
 * Full width for the bars of a table: the largest value, but at most BAR_SPAN times the typical one.
 * Typical is the median over decisions, not rows, so short, costly sessions cannot shrink the other
 * bars unless half of all decisions come from them.
 */
export function barScale(rows: readonly { value: number; n: number }[]): number {
  const sorted = rows.filter((r) => r.value > 0 && r.n > 0).sort((a, b) => a.value - b.value);
  if (!sorted.length) return 0;
  const total = sorted.reduce((s, r) => s + r.n, 0);
  let seen = 0;
  const typical = sorted.find((r) => (seen += r.n) >= total / 2)!.value;
  return Math.min(sorted[sorted.length - 1].value, BAR_SPAN * typical);
}
