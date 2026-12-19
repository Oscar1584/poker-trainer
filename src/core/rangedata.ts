import rfiCsv from '../../content/ranges/30bb/rfi.csv?raw';
import bbDefenceCsv from '../../content/ranges/30bb/bb_defence.csv?raw';
import { ALL_CLASSES, CLASS_COMBOS } from './hands';
import { type Range, emptyRange } from './range';

/**
 * Preflop range data at 30bb, loaded from the editable CSVs in content/ranges/30bb/.
 *
 * - rfi.csv: open-raise (RFI) charts for UTG..BTN, corrected for a 2.2x open.
 * - bb_defence.csv: BB defence vs a 2.2x open from each of those seats (unverified).
 *
 * The parse functions are pure and take the CSV text, so tests can feed them files read from disk.
 * The accessors parse the bundled CSVs once, on first use.
 */

export const RFI_SEATS = ['UTG', 'UTG+1', 'LJ', 'HJ', 'CO', 'BTN'] as const;
export type RfiSeat = (typeof RFI_SEATS)[number];

export type RfiAction = 'raise' | 'fold';
export const RFI_ACTIONS: readonly RfiAction[] = ['raise', 'fold'];

/** One hand of an open-raise chart. */
export interface RfiEntry {
  /** What we play. */
  action: RfiAction;
  /** Every answer graded as correct; a hand with both raise and fold is a borderline open. */
  accepted: RfiAction[];
  /** Reference mixed raise frequency (0..1) before the simplification to one action. */
  mixRaise: number;
  /** '' or 'corrected' (the reference mix was overridden on purpose). */
  note: string;
}
export type RfiChart = ReadonlyMap<string, RfiEntry>;

/** BB actions facing an open, in display order: jam, 3-bet to 8bb, call, fold. */
export type BbAction = 'allin' | 'raise' | 'call' | 'fold';
export const BB_ACTIONS: readonly BbAction[] = ['allin', 'raise', 'call', 'fold'];
export type BbFreqs = Record<BbAction, number>;

/** One hand of a BB defence chart. */
export interface BbEntry {
  /** Reference mixed frequencies (sum 1). */
  freqs: BbFreqs;
  /** The largest action after dropping slivers under 10%. */
  action: BbAction;
  /** Every action with at least 35% of the hand (after dropping slivers); always includes `action`. */
  accepted: BbAction[];
  /** false until the chart has been checked. */
  verified: boolean;
  /** '' or 'widened for 2.2x' (some fold moved to call for the cheaper price). */
  note: string;
}
export type BbChart = ReadonlyMap<string, BbEntry>;

const CLASS_SET: ReadonlySet<string> = new Set(ALL_CLASSES);
const SUM_TOLERANCE = 0.0015; // three-decimal rounding

/** Minimal CSV reader: comma separated, optional double quotes, first row is the header. */
export function parseCsv(text: string): Record<string, string>[] {
  const records: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      records.push(row);
      row = [];
      field = '';
    } else field += ch;
  }
  if (field !== '' || row.length) {
    row.push(field);
    records.push(row);
  }
  // Blank lines and rows of only commas (spreadsheets leave these behind) are skipped.
  const nonEmpty = records.filter((r) => r.some((f) => f.trim() !== ''));
  if (!nonEmpty.length) return [];
  const header = nonEmpty[0].map((h) => h.trim());
  return nonEmpty.slice(1).map((r, n) => {
    if (r.length !== header.length) throw new Error(`CSV line ${n + 2}: ${r.length} fields, expected ${header.length}`);
    const o: Record<string, string> = {};
    header.forEach((h, j) => (o[h] = r[j].trim()));
    return o;
  });
}

function requireColumns(rows: Record<string, string>[], cols: readonly string[], file: string): void {
  if (!rows.length) throw new Error(`${file}: no rows`);
  for (const c of cols) if (!(c in rows[0])) throw new Error(`${file}: missing column "${c}"`);
}

function parseFreq(s: string, where: string): number {
  const v = Number(s);
  if (s === '' || !Number.isFinite(v) || v < 0 || v > 1) throw new Error(`${where}: bad frequency "${s}"`);
  return v;
}

function parseActions<A extends string>(s: string, allowed: readonly A[], where: string): A[] {
  const list = s.split('|').map((x) => x.trim()) as A[];
  for (const a of list) if (!allowed.includes(a)) throw new Error(`${where}: unknown action "${a}"`);
  if (new Set(list).size !== list.length) throw new Error(`${where}: repeated action in "${s}"`);
  // Keep a canonical order so comparisons are stable.
  return allowed.filter((a) => list.includes(a));
}

function singleAction<A extends string>(s: string, allowed: readonly A[], where: string): A {
  const list = parseActions(s, allowed, where);
  if (list.length !== 1) throw new Error(`${where}: action must be exactly one of ${allowed.join(', ')}`);
  return list[0];
}

function checkComplete<T>(charts: Map<RfiSeat, Map<string, T>>, file: string): void {
  for (const seat of RFI_SEATS) {
    const chart = charts.get(seat);
    if (!chart) throw new Error(`${file}: no rows for ${seat}`);
    if (chart.size !== ALL_CLASSES.length)
      throw new Error(`${file}: ${seat} has ${chart.size} hands, expected ${ALL_CLASSES.length}`);
  }
}

function seatOf(s: string, where: string): RfiSeat {
  if (!(RFI_SEATS as readonly string[]).includes(s)) throw new Error(`${where}: unknown seat "${s}"`);
  return s as RfiSeat;
}

function handOf(s: string, where: string): string {
  if (!CLASS_SET.has(s)) throw new Error(`${where}: unknown hand class "${s}"`);
  return s;
}

/** Parse rfi.csv (seat,hand,action,accepted,mix_raise,note). Throws on any malformed or missing row. */
export function parseRfiCsv(text: string): Map<RfiSeat, Map<string, RfiEntry>> {
  const rows = parseCsv(text);
  requireColumns(rows, ['seat', 'hand', 'action', 'accepted', 'mix_raise', 'note'], 'rfi.csv');
  const out = new Map<RfiSeat, Map<string, RfiEntry>>();
  rows.forEach((r, n) => {
    const where = `rfi.csv line ${n + 2}`;
    const seat = seatOf(r.seat, where);
    const hand = handOf(r.hand, where);
    const action = singleAction(r.action, RFI_ACTIONS, where);
    const accepted = parseActions(r.accepted, RFI_ACTIONS, where);
    if (!accepted.includes(action)) throw new Error(`${where}: action "${action}" is not in accepted`);
    let chart = out.get(seat);
    if (!chart) out.set(seat, (chart = new Map()));
    if (chart.has(hand)) throw new Error(`${where}: duplicate ${seat} ${hand}`);
    chart.set(hand, { action, accepted, mixRaise: parseFreq(r.mix_raise, where), note: r.note });
  });
  checkComplete(out, 'rfi.csv');
  return out;
}

/** Parse bb_defence.csv (opener,hand,allin,raise,call,fold,action,accepted,verified,note). */
export function parseBbDefenceCsv(text: string): Map<RfiSeat, Map<string, BbEntry>> {
  const rows = parseCsv(text);
  const cols = ['opener', 'hand', ...BB_ACTIONS, 'action', 'accepted', 'verified', 'note'];
  requireColumns(rows, cols, 'bb_defence.csv');
  const out = new Map<RfiSeat, Map<string, BbEntry>>();
  rows.forEach((r, n) => {
    const where = `bb_defence.csv line ${n + 2}`;
    const opener = seatOf(r.opener, where);
    const hand = handOf(r.hand, where);
    const freqs = {} as BbFreqs;
    let sum = 0;
    for (const a of BB_ACTIONS) sum += freqs[a] = parseFreq(r[a], where);
    if (Math.abs(sum - 1) > SUM_TOLERANCE) throw new Error(`${where}: frequencies sum to ${sum}`);
    const action = singleAction(r.action, BB_ACTIONS, where);
    const accepted = parseActions(r.accepted, BB_ACTIONS, where);
    if (!accepted.includes(action)) throw new Error(`${where}: action "${action}" is not in accepted`);
    if (r.verified !== 'yes' && r.verified !== 'no') throw new Error(`${where}: verified must be yes or no`);
    let chart = out.get(opener);
    if (!chart) out.set(opener, (chart = new Map()));
    if (chart.has(hand)) throw new Error(`${where}: duplicate ${opener} ${hand}`);
    chart.set(hand, { freqs, action, accepted, verified: r.verified === 'yes', note: r.note });
  });
  checkComplete(out, 'bb_defence.csv');
  return out;
}

/** Opening weight of one RFI hand: raise = 1, borderline (raise and fold both accepted) = 0.5, else 0. */
export function rfiWeight(e: RfiEntry): number {
  if (e.accepted.includes('raise') && e.accepted.includes('fold')) return 0.5;
  return e.action === 'raise' ? 1 : 0;
}

/** Per-combo range from per-class weights of a chart. */
export function rangeFromChart<T>(chart: ReadonlyMap<string, T>, weight: (e: T) => number): Range {
  const r = emptyRange();
  for (const [hand, e] of chart) {
    const w = weight(e);
    if (w === 0) continue;
    for (const ci of CLASS_COMBOS.get(hand)!) r[ci] = w;
  }
  return r;
}

// ---- bundled data (parsed lazily, once) ----

let rfiCache: Map<RfiSeat, Map<string, RfiEntry>> | null = null;
let bbCache: Map<RfiSeat, Map<string, BbEntry>> | null = null;
const rangeCache = new Map<string, Range>();

function rfiAll(): Map<RfiSeat, Map<string, RfiEntry>> {
  return (rfiCache ??= parseRfiCsv(rfiCsv));
}
function bbAll(): Map<RfiSeat, Map<string, BbEntry>> {
  return (bbCache ??= parseBbDefenceCsv(bbDefenceCsv));
}

function cachedRange(key: string, build: () => Range): Range {
  let r = rangeCache.get(key);
  if (!r) rangeCache.set(key, (r = build()));
  return new Float64Array(r); // callers may mutate their copy
}

/** 30bb open-raise chart for a seat: hand class -> entry. */
export function rfiChart(seat: RfiSeat): RfiChart {
  const c = rfiAll().get(seat);
  if (!c) throw new Error(`No RFI chart for ${seat}`);
  return c;
}

/** The seat's 30bb opening range (raise = 1, borderline = 0.5). Returns a fresh copy. */
export function openingRange(seat: RfiSeat): Range {
  return cachedRange(`rfi|${seat}`, () => rangeFromChart(rfiChart(seat), rfiWeight));
}

/** BB defence chart vs an open from `opener`: hand class -> entry. */
export function bbDefence(opener: RfiSeat): BbChart {
  const c = bbAll().get(opener);
  if (!c) throw new Error(`No BB defence chart vs ${opener}`);
  return c;
}

function bbRange(opener: RfiSeat, key: string, f: (x: BbFreqs) => number): Range {
  return cachedRange(`bb|${opener}|${key}`, () => rangeFromChart(bbDefence(opener), (e) => f(e.freqs)));
}

/** BB flatting range vs the open (weight = call frequency). */
export const bbCallingRange = (opener: RfiSeat): Range => bbRange(opener, 'call', (x) => x.call);
/** BB 3-bet-to-8bb range (non-all-in raise only). */
export const bbRaiseRange = (opener: RfiSeat): Range => bbRange(opener, 'raise', (x) => x.raise);
/** BB jam range (29bb effective after the ante). */
export const bbAllinRange = (opener: RfiSeat): Range => bbRange(opener, 'allin', (x) => x.allin);
/** BB re-raising range: 3-bet to 8bb plus jams. */
export const bbThreeBetRange = (opener: RfiSeat): Range => bbRange(opener, '3bet', (x) => x.raise + x.allin);
/** Everything the BB continues with (1 - fold). */
export const bbDefendRange = (opener: RfiSeat): Range => bbRange(opener, 'defend', (x) => 1 - x.fold);
