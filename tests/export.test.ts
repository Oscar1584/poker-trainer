import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { parseCards, type Card } from '../src/core/cards';
import { allEvents, appendEvents, closeDb, unsyncedIds } from '../src/data/db';
import { createEvent, type DecisionEvent, type PokerEvent } from '../src/data/events';
import { buildExport, CSV_COLUMNS, exportData, importBackup, MD_MAX_CHARS } from '../src/data/export';
import { configFor, replay, spotId, srpPreflopHistory } from '../src/strategy/game';
import type { Grade, Seat, Spot } from '../src/strategy/types';

let seq = 0;
const opened: string[] = [];
function freshDb(): string {
  const name = `export-db-${seq++}`;
  opened.push(name);
  return name;
}
afterEach(async () => {
  while (opened.length) await closeDb(opened.pop());
});

const cfg = configFor(30);
const T0 = Date.UTC(2026, 11, 14, 9, 0, 0);
const NOW = Date.UTC(2026, 11, 16, 12, 0, 0);

function cbetSpot(opener: Seat, hole: string, board: string): Spot {
  const history = [...srpPreflopHistory(cfg, opener), { street: 'flop' as const, seat: 'BB' as Seat, action: { kind: 'check' as const } }];
  const st = replay(cfg, history);
  const base: Omit<Spot, 'id'> = {
    node: 'flop_cbet',
    depth: 30,
    opener,
    defender: 'BB',
    hero: opener,
    heroCards: parseCards(hole) as [Card, Card],
    board: parseCards(board),
    history,
    pot: st.pot,
    stacks: { [opener]: st.stacks[opener], BB: st.stacks.BB },
    toCall: 0,
  };
  return { ...base, id: spotId(base) };
}

let idSeq = 0;
function decision(o: {
  t: number;
  session: string;
  grade: Grade;
  evLoss: number;
  chosen?: string;
  best?: string;
  opener?: Seat;
  boardType?: string;
  handGroup?: string;
  weight?: 0 | 0.5 | 1;
  hole?: string;
  board?: string;
}): DecisionEvent {
  const opener = o.opener ?? 'BTN';
  const spot = cbetSpot(opener, o.hole ?? 'AsKd', o.board ?? 'Ah7c2d');
  const boardType = o.boardType ?? 'ace_high_rainbow';
  const handGroup = o.handGroup ?? 'value';
  return createEvent(
    {
      kind: 'decision',
      spot,
      conceptKey: `${opener}vBB|flop_cbet|${boardType}|${handGroup}`,
      dims: { module: 'flop', node: 'flop_cbet', position: opener, matchup: `${opener}vBB`, boardType, handGroup },
      chosen: o.chosen ?? (o.grade === 'best' ? 'bet:small' : 'check'),
      grade: o.grade,
      evLoss: o.evLoss,
      bestId: o.best ?? 'bet:small',
      confidence: 'standard',
      answerMs: 4200,
      mode: 'rated',
      variant: o.weight === 0 ? 'relearn_exact' : 'rated',
      weight: o.weight ?? 1,
      guided: false,
    },
    { device: 'dev1', sessionId: o.session, contentVersion: 'v-old' },
    o.t,
    `d${idSeq++}`,
  ) as DecisionEvent;
}

function fixture(): PokerEvent[] {
  idSeq = 0;
  const evs: PokerEvent[] = [];
  evs.push(createEvent({ kind: 'session_start', settings: { mode: 'rated' } }, { device: 'dev1', sessionId: 'S1', contentVersion: 'v-old' }, T0 - 1, 'ss1'));
  evs.push(decision({ t: T0, session: 'S1', grade: 'best', evLoss: 0 }));
  evs.push(decision({ t: T0 + 1000, session: 'S1', grade: 'mistake', evLoss: 0.8, hole: '8s8d', handGroup: 'medium' }));
  evs.push(decision({ t: T0 + 2000, session: 'S1', grade: 'mistake', evLoss: 2.4, opener: 'UTG', board: 'Kh8h3c', boardType: 'king_high_twotone', hole: 'QcJc', handGroup: 'air', chosen: 'bet:large', best: 'check' }));
  evs.push(decision({ t: T0 + 3000, session: 'S1', grade: 'acceptable', evLoss: 0.05 }));
  evs.push(decision({ t: T0 + 4000, session: 'S1', grade: 'mistake', evLoss: 0.8, hole: '8s8d', handGroup: 'medium', weight: 0 }));
  evs.push(
    createEvent(
      { kind: 'flag', spotId: 'x', spot: cbetSpot('BTN', 'AsKd', 'Ah7c2d'), note: 'Is checking really a mistake here?\nFeels close.', chosen: 'check' },
      { device: 'dev1', sessionId: 'S1', contentVersion: 'v-old' },
      T0 + 5000,
      'f1',
    ),
  );
  evs.push(decision({ t: T0 + 86_400_000, session: 'S2', grade: 'best', evLoss: 0 }));
  evs.push(decision({ t: T0 + 86_400_000 + 1000, session: 'S2', grade: 'mistake', evLoss: 1.1 }));
  return evs;
}

describe('export: json', () => {
  it('holds the scoped events and derived numbers', () => {
    const f = buildExport(fixture(), { scope: 'session', sessionId: 'S1' }, 'json', { now: NOW });
    expect(f.mime).toBe('application/json');
    expect(f.filename).toBe('poker-trainer-export-session-S1-2026-12-16.json');
    const doc = JSON.parse(f.text);
    expect(doc.format).toBe('poker-trainer-export');
    expect(doc.version).toBe(1);
    expect(doc.exportedAt).toBe('2026-12-16T12:00:00.000Z');
    expect(typeof doc.appContentVersion).toBe('string');
    expect(doc.scope).toEqual({ scope: 'session', sessionId: 'S1' });
    expect(doc.events.map((e: { id: string }) => e.id)).toEqual(['ss1', 'd0', 'd1', 'd2', 'd3', 'd4', 'f1']);
    const ev = doc.derived.evLoss;
    expect(ev).toMatchObject({ decisions: 5, counted: 4, best: 1, acceptable: 1, mistake: 2 });
    expect(ev.evLoss).toBeCloseTo(3.25, 6);
    expect(ev.bbPer100).toBeCloseTo(81.25, 2);
    expect(ev.accuracy).toBeCloseTo(0.5, 6);
    expect(doc.derived.ratings.overall.start).toBe(1500);
    expect(doc.derived.ratings.overall.games).toBe(4);
    expect(doc.derived.ratings.module.flop.end).toBe(doc.derived.ratings.overall.end);
  });

  it('starts the second session from the rating the first one ended on', () => {
    const s1 = JSON.parse(buildExport(fixture(), { scope: 'session', sessionId: 'S1' }, 'json', { now: NOW }).text);
    const s2 = JSON.parse(buildExport(fixture(), { scope: 'session', sessionId: 'S2' }, 'json', { now: NOW }).text);
    expect(s2.derived.ratings.overall.start).toBe(s1.derived.ratings.overall.end);
  });

  it('filters a date range and rejects a session export without an id', () => {
    const doc = JSON.parse(buildExport(fixture(), { scope: 'range', from: T0 + 86_000_000 }, 'json', { now: NOW }).text);
    expect(doc.events.map((e: { id: string }) => e.id)).toEqual(['d5', 'd6']);
    expect(() => buildExport(fixture(), { scope: 'session' }, 'json')).toThrow(/sessionId/);
  });
});

describe('export: csv', () => {
  it('writes one row per decision with the agreed columns', () => {
    const f = buildExport(fixture(), { scope: 'all' }, 'csv', { now: NOW });
    expect(f.mime).toBe('text/csv');
    const rows = f.text.trimEnd().split('\r\n');
    expect(rows[0]).toBe(CSV_COLUMNS.join(','));
    expect(rows.length).toBe(1 + 7);
    const cells = rows[3].split(',');
    expect(cells.length).toBe(CSV_COLUMNS.length);
    const col = (name: (typeof CSV_COLUMNS)[number]) => cells[CSV_COLUMNS.indexOf(name)];
    expect(col('time')).toBe(new Date(T0 + 2000).toISOString());
    expect(col('board')).toBe('Kh8h3c');
    expect(col('hero hand')).toBe('QcJc');
    expect(col('position')).toBe('UTG');
    expect(col('grade')).toBe('mistake');
    expect(col('ev loss bb')).toBe('2.4');
    expect(col('chosen')).toBe('bet:large');
    expect(col('best')).toBe('check');
    expect(col('content version')).toBe('v-old');
  });

  it('quotes awkward values', () => {
    const evs = [decision({ t: T0, session: 'a,"b"\nc', grade: 'best', evLoss: 0 }), decision({ t: T0 + 1, session: '=cmd', grade: 'best', evLoss: 0 })];
    const text = buildExport(evs, { scope: 'all' }, 'csv', { now: NOW }).text;
    expect(text).toContain(',"a,""b""\nc",');
    expect(text).toContain(",'=cmd,");
  });
});

describe('export: markdown report', () => {
  it('has the prompt, summary, leaks, mistakes, flags and patterns', () => {
    const f = buildExport(fixture(), { scope: 'session', sessionId: 'S1' }, 'md', { now: NOW });
    expect(f.mime).toBe('text/markdown');
    expect(f.filename).toMatch(/^poker-trainer-report-session-S1-2026-12-16\.md$/);
    const t = f.text;
    expect(t).toContain('You are a poker coach reviewing my 30bb MTT study session');
    expect(t).toContain('suggest what to study next');
    expect(t).toContain('- Decisions: 5 (1 exact repeats');
    expect(t).toContain('- Accuracy: 50% best or acceptable (1 best, 1 acceptable, 2 mistakes)');
    expect(t).toContain('- EV lost: 3.25bb in total, 81.3bb per 100 decisions');
    expect(t).toMatch(/- Rating: overall 1500 → \d+/);
    expect(t).toContain('## Top leaks');
    expect(t).toContain('UTG vs BB · flop c-bet (checked to the raiser)');
    // Most expensive mistake first, with cards, history, chosen and best.
    const first = t.indexOf('1. **−2.40bb**');
    const second = t.indexOf('2. **−0.80bb**');
    expect(first).toBeGreaterThan(0);
    expect(second).toBeGreaterThan(first);
    expect(t).toContain('UTG holds Q♣ J♣ on K♥ 8♥ 3♣');
    expect(t).toContain('Action: Preflop: UTG opens to 2.2bb, folds to BB, BB calls 1.2bb | Flop K♥ 8♥ 3♣ (pot 5.9bb): BB checks');
    expect(t).toMatch(/Chose \*\*Bet 75% \(4\.4bb\)\*\*, best \*\*Check\*\*/);
    expect(t).toContain('exact repeat');
    expect(t).toContain('## Flagged spots');
    expect(t).toContain('Note: "Is checking really a mistake here? Feels close."');
    expect(t).toContain('### By node');
    expect(t).toContain('### By board type');
    expect(t).toContain('### By position');
    expect(t).not.toMatch(/\bAI\b|LLM|Claude|Anthropic/i);
    expect(t).not.toContain('d6'); // other session's mistakes are out of scope
  });

  it('summarises to stay under the size cap', () => {
    const evs: PokerEvent[] = [];
    for (let i = 0; i < 2500; i++) {
      evs.push(decision({ t: T0 + i * 1000, session: 'big', grade: 'mistake', evLoss: 0.2 + (i % 50) / 10 }));
    }
    const t = buildExport(evs, { scope: 'all' }, 'md', { now: NOW }).text;
    expect(t.length).toBeLessThanOrEqual(MD_MAX_CHARS);
    expect(t).toMatch(/…and \d+ smaller mistakes/);
    expect(t).toContain('1. **−5.10bb**');
    expect(t).toContain('### By node');
  });

  it('uses re-graded values when a regrade lookup is given', () => {
    const t = buildExport(fixture(), { scope: 'session', sessionId: 'S1' }, 'md', {
      now: NOW,
      regrade: (e) => (e.id === 'd1' ? { grade: 'best', evLoss: 0, bestId: 'check' } : null),
    }).text;
    expect(t).toContain('1 decisions were re-graded');
    expect(t).not.toContain('**−0.80bb** · BTN vs BB · flop c-bet (checked to the raiser) · medium made hand · 2026-12-14 09:00');
  });
});

describe('backup', () => {
  it('round-trips through importBackup, idempotently, and queues imports for sync', async () => {
    const src = freshDb();
    await appendEvents(fixture(), { dbName: src });
    const f = await exportData({ scope: 'session', sessionId: 'S2' }, 'backup', { dbName: src, now: NOW });
    expect(f.filename).toBe('poker-trainer-backup-2026-12-16.json');
    const doc = JSON.parse(f.text);
    expect(doc.format).toBe('poker-trainer-backup');
    expect(doc.events.length).toBe(fixture().length); // a backup always holds everything

    const dst = freshDb();
    expect(await importBackup(f.text, { dbName: dst })).toEqual({ added: 9, total: 9 });
    expect(await importBackup(f.text, { dbName: dst })).toEqual({ added: 0, total: 9 });
    expect((await allEvents(dst)).map((e) => e.id)).toEqual((await allEvents(src)).map((e) => e.id));
    expect((await unsyncedIds(dst)).length).toBe(9);

    // A JSON export can be imported too.
    const json = buildExport(fixture(), { scope: 'all' }, 'json', { now: NOW }).text;
    const dst2 = freshDb();
    expect((await importBackup(json, { dbName: dst2 })).added).toBe(9);
  });

  it('rejects files that are not backups', async () => {
    const db = freshDb();
    await expect(importBackup('nope', { dbName: db })).rejects.toThrow(/JSON/);
    await expect(importBackup('{"format":"other","events":[]}', { dbName: db })).rejects.toThrow(/not a Poker Trainer backup/);
    await expect(importBackup('{"format":"poker-trainer-backup","version":99,"events":[]}', { dbName: db })).rejects.toThrow(/newer version/);
  });

  it('exports from the database', async () => {
    const db = freshDb();
    await appendEvents(fixture(), { dbName: db });
    const f = await exportData({ scope: 'all' }, 'csv', { dbName: db, now: NOW });
    expect(f.text.trimEnd().split('\r\n').length).toBe(8);
  });
});
