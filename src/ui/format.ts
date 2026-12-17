/**
 * Small formatting helpers shared by the screens. Pure functions, no DOM, so they are unit-tested.
 */

/** bb amount with at most one decimal: 5.9, 27.8, 2 (no trailing ".0"). */
export function fmtBB(x: number): string {
  if (!Number.isFinite(x)) return '–';
  const r = Math.round(x * 10) / 10;
  const s = Number.isInteger(r) ? r.toFixed(0) : r.toFixed(1);
  return s === '-0' ? '0' : s;
}

/** EV-style number with two decimals and an explicit sign: +1.23, −0.40, 0.00. Uses a real minus sign. */
export function fmtSigned(x: number, digits = 2): string {
  if (!Number.isFinite(x)) return '–';
  const r = Number(x.toFixed(digits));
  if (r === 0) return (0).toFixed(digits);
  return (r > 0 ? '+' : '−') + Math.abs(r).toFixed(digits);
}

/** EV loss shown as a negative bb amount: "−0.42bb"; "0bb" when nothing was lost. */
export function fmtLoss(evLoss: number): string {
  if (!Number.isFinite(evLoss)) return '–';
  if (evLoss < 0.005) return '0bb';
  return `−${(Math.round(evLoss * 100) / 100).toFixed(2)}bb`;
}

/** Share 0..1 as a whole percentage: "62%". Values between 0 and 0.5% show as "<1%". */
export function fmtPct(x: number, digits = 0): string {
  if (!Number.isFinite(x)) return '–';
  if (x > 0 && x < 0.005 && digits === 0) return '<1%';
  return `${(x * 100).toFixed(digits)}%`;
}

/** Elapsed or remaining time as m:ss (or h:mm:ss past an hour). */
export function fmtClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = s < 10 ? `0${s}` : `${s}`;
  if (h > 0) return `${h}:${m < 10 ? `0${m}` : m}:${ss}`;
  return `${m}:${ss}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "16 Dec" (local time); adds the year when it differs from `now`'s year. */
export function fmtDate(t: number, now?: number): string {
  const d = new Date(t);
  const base = `${d.getDate()} ${MONTHS[d.getMonth()]}`;
  if (now !== undefined && new Date(now).getFullYear() !== d.getFullYear()) return `${base} ${d.getFullYear()}`;
  return base;
}

/** "16 Dec 14:05" (local time). */
export function fmtDateTime(t: number, now?: number): string {
  const d = new Date(t);
  const hh = d.getHours();
  const mm = d.getMinutes();
  return `${fmtDate(t, now)} ${hh < 10 ? `0${hh}` : hh}:${mm < 10 ? `0${mm}` : mm}`;
}

/** Relative time for "last sync" style labels: "just now", "5 min ago", "3 h ago", "2 days ago". */
export function fmtAgo(t: number, now: number): string {
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 36) return `${h} h ago`;
  const d = Math.round(h / 24);
  return `${d} day${d === 1 ? '' : 's'} ago`;
}

/** Local date as yyyy-mm-dd (value format of <input type="date">). */
export function toDateInput(t: number): string {
  const d = new Date(t);
  const m = d.getMonth() + 1;
  const day = d.getDate();
  return `${d.getFullYear()}-${m < 10 ? `0${m}` : m}-${day < 10 ? `0${day}` : day}`;
}

/**
 * Inclusive local-time range for two yyyy-mm-dd inputs: from 00:00:00.000 of the first day to
 * 23:59:59.999 of the last. Swaps them if given in the wrong order; null if either is invalid.
 */
export function dateRange(fromStr: string, toStr: string): { from: number; to: number } | null {
  const parse = (s: string): [number, number, number] | null => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    return m ? [Number(m[1]), Number(m[2]) - 1, Number(m[3])] : null;
  };
  const a = parse(fromStr);
  const b = parse(toStr);
  if (!a || !b) return null;
  let from = new Date(a[0], a[1], a[2], 0, 0, 0, 0).getTime();
  let to = new Date(b[0], b[1], b[2], 23, 59, 59, 999).getTime();
  if (from > to) {
    from = new Date(b[0], b[1], b[2], 0, 0, 0, 0).getTime();
    to = new Date(a[0], a[1], a[2], 23, 59, 59, 999).getTime();
  }
  return { from, to };
}

/** "best or acceptable" share of n decisions, or null when there are none. */
export function accuracy(best: number, acceptable: number, n: number): number | null {
  return n > 0 ? (best + acceptable) / n : null;
}

/** Turns an id like "middle_connected_twotone" into "Middle connected twotone". */
export function humanize(id: string): string {
  const s = id.replace(/[_-]+/g, ' ').trim();
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

/** Number of decisions in words: "1 decision", "12 decisions". */
export const plural = (n: number, word: string, many = `${word}s`): string => `${n} ${n === 1 ? word : many}`;

/** Trend direction for "lower is better" series (EV loss): compares the fitted end to the start. */
export function lossTrendDirection(start: number, end: number, tolerance = 0.5): 'down' | 'up' | 'flat' {
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 'flat';
  if (end < start - tolerance) return 'down';
  if (end > start + tolerance) return 'up';
  return 'flat';
}

/** Short label for a stats bucket key: "16 Dec" (day), "w 14 Dec" (week from Monday), "Dec 26" (month). */
export function bucketLabel(key: string, period: 'day' | 'week' | 'month'): string {
  const [y, m, d] = key.split('-').map(Number);
  if (period === 'month') return `${MONTHS[m - 1]} ${String(y).slice(2)}`;
  return `${period === 'week' ? 'w ' : ''}${d} ${MONTHS[m - 1]}`;
}
