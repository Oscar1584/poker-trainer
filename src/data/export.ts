/**
 * Export and backup.
 *
 * - json: the events in scope plus derived numbers (ratings, EV-loss summary), versioned.
 * - csv: one row per decision, for spreadsheets.
 * - md: a study report with a ready-made review prompt at the top, meant to be attached in a chat
 *   with a coach (human or not). Kept under about 40k characters by summarising when large.
 * - backup: every stored event, re-importable with importBackup (union by id, so importing twice
 *   or into a device that already has some of the events is harmless).
 *
 * Derived numbers come from deriveState over the whole log (ratings are cumulative), sliced to the
 * scope afterwards.
 */
import boardTypes from '../../content/boards/board-types.json';
import version from '../../content/version.json';
import { cardsToString } from '../core/cards';
import { bbPer100, deriveState, type DecisionRecord, type DeriveOptions, type DerivedState, type RatingTrack } from '../learn/derive';
import { newRating } from '../learn/glicko2';
import type { HandGroup, NodeId } from '../strategy/types';
import { cardsText } from '../core/cards';
import { historyText } from '../session/historyText';
import { amount } from '../strategy/game';
import { actionLabelFor, CONFIDENCE_TEXT, NODE_NAMES } from './aiprompt';
import { allEvents, appendEvents } from './db';
import { isEvent, isEventLike, sortEvents, type DecisionEvent, type EventBase, type FlagEvent } from './events';
import { storedRegrades } from './regrade';

export type ExportScope = 'session' | 'all' | 'range';
export type ExportFormat = 'json' | 'csv' | 'md' | 'backup';

export interface ExportOptions {
  scope: ExportScope;
  /** Required for scope 'session'. */
  sessionId?: string;
  /** Scope 'range': inclusive bounds on event time (ms). Either may be omitted. */
  from?: number;
  to?: number;
}

export interface ExportFile {
  filename: string;
  mime: string;
  text: string;
}

export interface ExportDeps {
  /** Events to export (default: every stored event). */
  events?: readonly unknown[];
  dbName?: string;
  /** Export time (default: now). */
  now?: number;
  /** Re-grade lookup; default: the stored re-grades (src/data/regrade.ts), so reports use current grades. */
  regrade?: DeriveOptions['regrade'];
}

export const EXPORT_FORMAT_ID = 'poker-trainer-export';
export const BACKUP_FORMAT_ID = 'poker-trainer-backup';
export const EXPORT_VERSION = 1;
/** Soft cap for the Markdown report. */
export const MD_MAX_CHARS = 40_000;

const APP_CONTENT_VERSION: string = version.contentVersion;

const BOARD_TYPE_NAMES: Record<string, string> = Object.fromEntries(
  (boardTypes as { types: { id: string; name: string }[] }).types.map((t) => [t.id, t.name]),
);

const HAND_GROUP_NAMES: Record<HandGroup, string> = {
  value: 'strong value',
  medium: 'medium made hand',
  weak: 'weak showdown',
  draw: 'draw',
  air: 'air',
};

type Scoped = { t: number; sessionId: string };

function inScope(e: Scoped, opts: ExportOptions): boolean {
  switch (opts.scope) {
    case 'session':
      return e.sessionId === opts.sessionId;
    case 'range':
      return e.t >= (opts.from ?? -Infinity) && e.t <= (opts.to ?? Infinity);
    default:
      return true;
  }
}

const isoDate = (t: number): string => new Date(t).toISOString().slice(0, 10);
const isoMinute = (t: number): string => new Date(t).toISOString().slice(0, 16).replace('T', ' ');
const pct = (x: number): string => `${Math.round(x * 100)}%`;
const r1 = (x: number): string => (Math.round(x * 10) / 10).toFixed(1);
const r2 = (x: number): string => (Math.round(x * 100) / 100).toFixed(2);

export const boardTypeName = (id: string | undefined): string => (id ? (BOARD_TYPE_NAMES[id] ?? id) : '');
export const matchupText = (m: string): string => m.replace(/v(?=BB$)/, ' vs ');

/** Human-readable concept: "BTN vs BB · flop c-bet · Ace-high, dry · strong value". */
export function conceptLabel(d: DecisionRecord['dims']): string {
  return [
    matchupText(d.matchup),
    NODE_NAMES[d.node as NodeId] ?? d.node,
    d.boardType ? boardTypeName(d.boardType) : '',
    d.handGroup ? (HAND_GROUP_NAMES[d.handGroup as HandGroup] ?? d.handGroup) : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

// --- Derived summary ---------------------------------------------------------------------------

export interface RatingChange {
  start: number;
  end: number;
  rd: number;
  games: number;
}

export interface ScopeSummary {
  decisions: number;
  counted: number;
  best: number;
  acceptable: number;
  mistake: number;
  evLoss: number;
  bbPer100: number;
  /** Share of counted decisions graded best or acceptable. */
  accuracy: number;
  firstT: number | null;
  lastT: number | null;
  ratings: { overall: RatingChange | null; module: Record<string, RatingChange> };
  regraded: number;
}

/** Rating just before `firstT` and at `lastT` on one track (null if nothing was rated in between). */
function ratingChange(track: RatingTrack | undefined, firstT: number, lastT: number): RatingChange | null {
  if (!track) return null;
  let start = newRating().r;
  let end: { rating: number; rd: number } | null = null;
  let games = 0;
  for (const p of track.history) {
    if (p.t < firstT) start = p.rating;
    else if (p.t <= lastT) {
      end = p;
      games++;
    }
  }
  return end ? { start, end: end.rating, rd: end.rd, games } : null;
}

function summarise(state: DerivedState, decisions: readonly DecisionRecord[]): ScopeSummary {
  const counted = decisions.filter((d) => d.counted);
  const s = { best: 0, acceptable: 0, mistake: 0, evLoss: 0 };
  for (const d of counted) {
    s[d.grade]++;
    s.evLoss += d.evLoss;
  }
  const firstT = counted.length ? counted[0].t : null;
  const lastT = counted.length ? counted[counted.length - 1].t : null;
  const ratings: ScopeSummary['ratings'] = { overall: null, module: {} };
  if (firstT !== null && lastT !== null) {
    ratings.overall = ratingChange(state.ratings.overall, firstT, lastT);
    for (const [m, track] of state.ratings.dims.module) {
      const c = ratingChange(track, firstT, lastT);
      if (c) ratings.module[m] = c;
    }
  }
  const ids = new Set(decisions.map((d) => d.id));
  return {
    decisions: decisions.length,
    counted: counted.length,
    ...s,
    bbPer100: bbPer100(s.evLoss, counted.length),
    accuracy: counted.length ? (s.best + s.acceptable) / counted.length : 0,
    firstT,
    lastT,
    ratings,
    regraded: state.regraded.filter((r) => ids.has(r.id)).length,
  };
}

interface Group {
  key: string;
  label: string;
  n: number;
  best: number;
  mistakes: number;
  evLoss: number;
}

function groupBy(decisions: readonly DecisionRecord[], keyOf: (d: DecisionRecord) => string | undefined, labelOf: (k: string, d: DecisionRecord) => string): Group[] {
  const m = new Map<string, Group>();
  for (const d of decisions) {
    if (!d.counted) continue;
    const k = keyOf(d);
    if (!k) continue;
    let g = m.get(k);
    if (!g) m.set(k, (g = { key: k, label: labelOf(k, d), n: 0, best: 0, mistakes: 0, evLoss: 0 }));
    g.n++;
    if (d.grade === 'best') g.best++;
    if (d.grade === 'mistake') g.mistakes++;
    g.evLoss += d.evLoss;
  }
  return [...m.values()].sort((a, b) => b.evLoss - a.evLoss || b.n - a.n || (a.key < b.key ? -1 : 1));
}

// --- Building the files --------------------------------------------------------------------------

interface Prepared {
  opts: ExportOptions;
  now: number;
  state: DerivedState;
  scopedEvents: (EventBase & { kind: string })[];
  decisions: DecisionRecord[];
  byId: Map<string, DecisionEvent>;
  regrades: Map<string, DerivedState['regraded'][number]>;
  flags: FlagEvent[];
  summary: ScopeSummary;
}

function prepare(events: readonly unknown[], opts: ExportOptions, deps: ExportDeps): Prepared {
  if (opts.scope === 'session' && !opts.sessionId) throw new Error('A session export needs a sessionId.');
  const now = deps.now ?? Date.now();
  const state = deriveState(events, { regrade: deps.regrade });
  const byId = new Map<string, DecisionEvent>();
  for (const e of events) if (isEvent(e) && e.kind === 'decision' && !byId.has(e.id)) byId.set(e.id, e);
  const seen = new Set<string>();
  const scopedEvents: Prepared['scopedEvents'] = [];
  for (const e of sortEvents(events.filter(isEventLike))) {
    if (seen.has(e.id) || !inScope(e, opts)) continue;
    seen.add(e.id);
    scopedEvents.push(e);
  }
  const decisions = state.decisions.filter((d) => inScope(d, opts));
  const flags = state.flags.filter((f) => inScope(f, opts));
  const regrades = new Map(state.regraded.map(row => [row.id, row]));
  return { opts, now, state, regrades, scopedEvents, decisions, byId, flags, summary: summarise(state, decisions) };
}

function filename(opts: ExportOptions, now: number, ext: string, kind = 'export'): string {
  const scope = opts.scope === 'session' ? `session-${(opts.sessionId ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 12)}` : opts.scope;
  return `poker-trainer-${kind}-${scope}-${isoDate(now)}.${ext}`;
}

function buildJson(p: Prepared): ExportFile {
  const s = p.summary;
  const doc = {
    format: EXPORT_FORMAT_ID,
    version: EXPORT_VERSION,
    exportedAt: new Date(p.now).toISOString(),
    appContentVersion: APP_CONTENT_VERSION,
    scope: { ...p.opts },
    events: p.scopedEvents,
    derived: {
      ratings: s.ratings,
      evLoss: {
        decisions: s.decisions,
        counted: s.counted,
        best: s.best,
        acceptable: s.acceptable,
        mistake: s.mistake,
        evLoss: Math.round(s.evLoss * 10000) / 10000,
        bbPer100: Math.round(s.bbPer100 * 100) / 100,
        accuracy: Math.round(s.accuracy * 10000) / 10000,
      },
      regraded: s.regraded,
    },
  };
  // Indented, except one event per line: half the size of a fully indented file and still easy
  // to read and diff.
  const { events, ...rest } = doc;
  const list = events.length ? `[\n${events.map((e) => `    ${JSON.stringify(e)}`).join(',\n')}\n  ]` : '[]';
  const head = JSON.stringify(rest, null, 2);
  const text = `${head.slice(0, head.lastIndexOf('}')).trimEnd()},\n  "events": ${list}\n}`;
  return { filename: filename(p.opts, p.now, 'json'), mime: 'application/json', text };
}

export const CSV_COLUMNS = [
  'time',
  'session',
  'mode',
  'variant',
  'weight',
  'module',
  'node',
  'matchup',
  'position',
  'board',
  'board type',
  'hero hand',
  'hand group',
  'chosen',
  'best',
  'grade',
  'ev loss bb',
  'confidence',
  'answer ms',
  'content version',
  'concept',
] as const;

/** RFC 4180 field; text that a spreadsheet would read as a formula is prefixed with '. */
function csvField(v: string | number | undefined, text = true): string {
  if (v === undefined) return '';
  let s = String(v);
  if (text && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function buildCsv(p: Prepared): ExportFile {
  const rows: string[] = [CSV_COLUMNS.join(',')];
  for (const d of p.decisions) {
    const e = p.byId.get(d.id);
    if (!e) continue;
    rows.push(
      [
        csvField(new Date(d.t).toISOString()),
        csvField(d.sessionId),
        csvField(d.mode),
        csvField(d.variant),
        csvField(d.weight, false),
        csvField(d.dims.module),
        csvField(d.dims.node),
        csvField(d.dims.matchup),
        csvField(d.dims.position),
        csvField(cardsToString(e.spot.board)),
        csvField(d.dims.boardType),
        csvField(cardsToString(e.spot.heroCards)),
        csvField(d.dims.handGroup),
        csvField(d.chosen),
        csvField(d.bestId),
        csvField(d.grade),
        csvField(Math.round(d.evLoss * 10000) / 10000, false),
        csvField(e.confidence),
        csvField(e.answerMs, false),
        csvField(e.contentVersion),
        csvField(d.conceptKey),
      ].join(','),
    );
  }
  return { filename: filename(p.opts, p.now, 'csv'), mime: 'text/csv', text: rows.join('\r\n') + '\r\n' };
}

const REVIEW_PROMPT =
  'You are a poker coach reviewing my 30bb MTT study session. The game: 8-max MTT, everyone starts with 30bb, ' +
  '1bb big-blind ante paid by the BB, 2.2bb opens, single-raised pots where the opener (UTG, HJ or BTN) is in position ' +
  "against the big blind (pot 5.9bb on the flop, SPR about 4.5). Preflop answers come from charts and postflop answers from a solver. " +
  'Please check whether the trainer\'s answers look ' +
  'right, explain the concepts behind my most expensive mistakes, and suggest what to study next.';

function scopeText(p: Prepared): string {
  const s = p.summary;
  const span = s.firstT !== null && s.lastT !== null ? `${isoMinute(s.firstT)} to ${isoMinute(s.lastT)} UTC` : 'no rated decisions';
  switch (p.opts.scope) {
    case 'session':
      return `session ${p.opts.sessionId} (${span})`;
    case 'range':
      return `${p.opts.from !== undefined ? isoDate(p.opts.from) : 'start'} to ${p.opts.to !== undefined ? isoDate(p.opts.to) : 'now'} (${span})`;
    default:
      return `all history (${span})`;
  }
}

function mdEscape(s: string): string {
  return s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

/** Early versions also graded with an estimate, which is still in old logs. */
const SOURCE_NAMES = { chart: 'preflop chart', solver: 'solver', 'model-v1': 'estimate (no longer used)' };

function mistakeBlock(p: Prepared, d: DecisionRecord, n: number): string {
  const e = p.byId.get(d.id)!;
  const spot = e.spot;
  const board = spot.board.length ? ` on ${cardsText(spot.board)}` : '';
  const bt = d.dims.boardType ? `; ${boardTypeName(d.dims.boardType)}` : '';
  const hg = d.dims.handGroup ? `; hand: ${HAND_GROUP_NAMES[d.dims.handGroup as HandGroup] ?? d.dims.handGroup}` : '';
  const stacks = Object.entries(spot.stacks)
    .map(([seat, v]) => `${seat} ${amount(v as number)}bb`)
    .join(', ');
  const regraded = p.regrades.get(d.id);
  const lines = [
    `${n}. **−${r2(d.evLoss)}bb** · ${conceptLabel(d.dims)} · ${isoMinute(d.t)}${d.counted ? '' : ' · exact repeat'}`,
    `   - ${spot.hero} holds ${cardsText(spot.heroCards)}${board}${bt}${hg}`,
    ...(e.source ? ['   - Original answer source: ' + SOURCE_NAMES[e.source]] : []),
    `   - Action: ${historyText(spot).join(' | ')}`,
    `   - Pot ${amount(spot.pot)}bb, ${spot.toCall > 0 ? `${amount(spot.toCall)}bb to call` : 'nothing to call'}; stacks ${stacks}`,
    `   - Chose **${actionLabelFor(spot, d.chosen)}**, best **${actionLabelFor(spot, d.bestId)}**; confidence ${CONFIDENCE_TEXT[e.confidence] ?? e.confidence}` +
      (regraded ? ` (re-graded: was ${regraded.before.grade}, −${r2(regraded.before.evLoss)}bb)` : ''),
  ];
  return lines.join('\n');
}

function table(header: string[], rows: string[][]): string {
  return [`| ${header.join(' | ')} |`, `|${header.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n');
}

function patternTable(title: string, column: string, groups: Group[]): string {
  if (!groups.length) return '';
  return `### ${title}\n\n${table(
    [column, 'Decisions', 'Best', 'Mistakes', 'EV lost (bb)', 'bb/100'],
    groups.map((g) => [mdEscape(g.label), String(g.n), pct(g.best / g.n), String(g.mistakes), r2(g.evLoss), r1(bbPer100(g.evLoss, g.n))]),
  )}\n`;
}

function buildMd(p: Prepared): ExportFile {
  const s = p.summary;
  const head: string[] = [
    '# Poker Trainer study report',
    '',
    '## Review prompt',
    '',
    `> ${REVIEW_PROMPT}`,
    '',
    `Exported from Poker Trainer on ${isoMinute(p.now)} UTC · content version ${APP_CONTENT_VERSION} · period: ${scopeText(p)}.`,
    "EV figures are in big blinds. \"EV loss\" is how much worse the chosen action is than the trainer's best action.",
    '',
    '## Summary',
    '',
  ];
  const repeats = s.decisions - s.counted;
  head.push(`- Decisions: ${s.decisions}${repeats ? ` (${repeats} exact repeats after a mistake, not counted below)` : ''}`);
  if (s.counted) {
    head.push(
      `- Accuracy: ${pct(s.accuracy)} best or acceptable (${s.best} best, ${s.acceptable} acceptable, ${s.mistake} mistakes)`,
      `- EV lost: ${r2(s.evLoss)}bb in total, ${r1(s.bbPer100)}bb per 100 decisions`,
    );
  }
  if (s.ratings.overall) {
    const o = s.ratings.overall;
    const mods = Object.entries(s.ratings.module)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([m, c]) => `${m} ${Math.round(c.start)} → ${Math.round(c.end)}`);
    head.push(`- Rating: overall ${Math.round(o.start)} → ${Math.round(o.end)} (uncertainty ±${Math.round(o.rd)})${mods.length ? `; ${mods.join(', ')}` : ''}`);
  }
  if (s.regraded) head.push(`- ${s.regraded} decisions were re-graded with the current content; current grades are used throughout.`);
  head.push('');

  // Leaks: concepts by EV lost in the period; the trend compares the concept's last 10 decisions
  // with the 10 before over the whole history.
  const leakGroups = groupBy(p.decisions, (d) => d.conceptKey, (_, d) => conceptLabel(d.dims)).filter((g) => g.evLoss > 0);
  const longTerm = new Map(p.state.leaks.map((l) => [l.conceptKey, l]));
  const leakSection: string[] = [];
  if (leakGroups.length) {
    leakSection.push(
      '## Top leaks',
      '',
      table(
        ['Concept', 'Decisions', 'Mistakes', 'EV lost (bb)', 'Avg loss (bb)', 'Improving?'],
        leakGroups.slice(0, 10).map((g) => {
          const l = longTerm.get(g.key);
          const trend = !l || l.improving === null ? 'too few decisions' : l.improving ? `yes (${r2(l.previousAvg!)} → ${r2(l.recentAvg!)})` : `no (${r2(l.previousAvg!)} → ${r2(l.recentAvg!)})`;
          return [mdEscape(g.label), String(g.n), String(g.mistakes), r2(g.evLoss), r2(g.evLoss / g.n), trend];
        }),
      ),
      '',
    );
  }

  const mistakes = p.decisions.filter((d) => d.counted && d.grade === 'mistake' && p.byId.has(d.id)).sort((a, b) => b.evLoss - a.evLoss || a.t - b.t);
  const flags = p.flags;

  const tables = [
    patternTable('By node', 'Node', groupBy(p.decisions, (d) => d.dims.node, (k) => NODE_NAMES[k as NodeId] ?? k)),
    patternTable('By board type', 'Board type', groupBy(p.decisions, (d) => d.dims.boardType, (k) => boardTypeName(k))),
    patternTable('By position', 'Position', groupBy(p.decisions, (d) => d.dims.position, (k) => k)),
    patternTable('By hand group', 'Hand group', groupBy(p.decisions, (d) => d.dims.handGroup, (k) => HAND_GROUP_NAMES[k as HandGroup] ?? k)),
  ].filter((x) => x !== '');
  const patterns = tables.length ? ['## Patterns', '', ...tables].join('\n') : '';

  const flagLine = (f: FlagEvent): string => {
    const board = f.spot.board.length ? ` on ${cardsText(f.spot.board)}` : '';
    const note = f.note.replace(/\s+/g, ' ').trim();
    const chose = f.chosen ? ` (I chose ${actionLabelFor(f.spot, f.chosen)})` : '';
    return `- ${isoMinute(f.t)} · ${matchupText(`${f.spot.opener}v${f.spot.defender}`)}, ${NODE_NAMES[f.spot.node] ?? f.spot.node}: ${f.spot.hero} holds ${cardsText(f.spot.heroCards)}${board}${chose}. Note: "${note.length > 400 ? note.slice(0, 399) + '…' : note}"`;
  };

  const render = (mistakeLimit: number, flagLimit: number): string => {
    const out = [...head, ...leakSection];
    out.push('## Mistakes (most expensive first)', '');
    if (!mistakes.length) out.push('No mistakes in this period.', '');
    else {
      mistakes.slice(0, mistakeLimit).forEach((d, i) => out.push(mistakeBlock(p, d, i + 1)));
      const rest = mistakes.slice(mistakeLimit);
      if (rest.length) {
        const lost = rest.reduce((a, d) => a + d.evLoss, 0);
        const byConcept = groupBy(rest, (d) => d.conceptKey, (_, d) => conceptLabel(d.dims));
        out.push(
          '',
          `…and ${rest.length} smaller mistakes (${r2(lost)}bb in total), by concept: ` +
            byConcept
              .slice(0, 12)
              .map((g) => `${g.label} ×${g.n}`)
              .join('; ') +
            (byConcept.length > 12 ? '; …' : '') +
            '.',
        );
      }
      out.push('');
    }
    if (flags.length) {
      out.push('## Flagged spots', '', ...flags.slice(0, flagLimit).map(flagLine));
      if (flags.length > flagLimit) out.push(`- …and ${flags.length - flagLimit} more flagged spots.`);
      out.push('');
    }
    out.push(patterns);
    return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
  };

  let text = render(Infinity, Infinity);
  for (const [ml, fl] of [
    [80, 60],
    [50, 40],
    [30, 25],
    [15, 15],
    [5, 5],
    [0, 0],
  ] as const) {
    if (text.length <= MD_MAX_CHARS) break;
    text = render(ml, fl);
  }
  return { filename: filename(p.opts, p.now, 'md', 'report'), mime: 'text/markdown', text };
}

function buildBackup(events: readonly unknown[], now: number): ExportFile {
  const seen = new Set<string>();
  const all = sortEvents(events.filter(isEventLike)).filter((e) => (seen.has(e.id) ? false : (seen.add(e.id), true)));
  const doc = {
    format: BACKUP_FORMAT_ID,
    version: EXPORT_VERSION,
    exportedAt: new Date(now).toISOString(),
    appContentVersion: APP_CONTENT_VERSION,
    events: all,
  };
  return { filename: `poker-trainer-backup-${isoDate(now)}.json`, mime: 'application/json', text: JSON.stringify(doc) };
}

/** Builds an export from a list of events (no database access). */
export function buildExport(events: readonly unknown[], opts: ExportOptions, format: ExportFormat, deps: Omit<ExportDeps, 'events' | 'dbName'> = {}): ExportFile {
  const now = deps.now ?? Date.now();
  if (format === 'backup') return buildBackup(events, now);
  const p = prepare(events, opts, { ...deps, now });
  if (format === 'json') return buildJson(p);
  if (format === 'csv') return buildCsv(p);
  return buildMd(p);
}

/** Exports stored events. Backups always hold every event, whatever the scope. */
export async function exportData(opts: ExportOptions, format: ExportFormat, deps: ExportDeps = {}): Promise<ExportFile> {
  const events = deps.events ?? (await allEvents(deps.dbName));
  // Reports use the current grades unless the caller brings its own lookup.
  const regrade = deps.regrade ?? (format === 'backup' ? undefined : (await storedRegrades(events, deps.dbName)).regrade);
  return buildExport(events, opts, format, { ...deps, regrade });
}

/**
 * Imports a backup (or a JSON export) into the local log. Events already stored are skipped, so
 * importing the same file twice adds nothing. Imported events are queued for sync like local ones.
 */
export async function importBackup(text: string, deps: { dbName?: string } = {}): Promise<{ added: number; total: number; skipped?: number }> {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new Error('This file is not valid JSON.');
  }
  let events: unknown;
  if (Array.isArray(doc)) events = doc;
  else if (typeof doc === 'object' && doc !== null) {
    const d = doc as { format?: unknown; events?: unknown; version?: unknown };
    if (d.format !== BACKUP_FORMAT_ID && d.format !== EXPORT_FORMAT_ID) throw new Error('This file is not a Poker Trainer backup.');
    if (typeof d.version === 'number' && d.version > EXPORT_VERSION) throw new Error('This backup was made by a newer version of the app. Update the app first.');
    events = d.events;
  }
  if (!Array.isArray(events)) throw new Error('This file is not a Poker Trainer backup.');
  const valid = events.filter(isEventLike);
  const skipped = events.length - valid.length;
  const added = await appendEvents(valid, { dbName: deps.dbName });
  return { added: added.length, total: valid.length, ...(skipped ? { skipped } : {}) };
}
