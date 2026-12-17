import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import paramsJson from '../content/strategy/params.json';
import { BOARD_TYPE_IDS, randomFlop, type BoardTypeId } from '../src/core/board';
import type { Card } from '../src/core/cards';
import { hashString, rngFromString } from '../src/core/rng';
import coverage from '../src/spots/coverage.json';
import { COVERAGE_MIN_PRESENCE, COVERAGE_MIN_SHARE, groupCoverage, groupDealable, fullCurriculum } from '../src/spots/curriculum';
import { HAND_GROUPS, parseConceptKey, TURN_CONCEPT_TAGS, TURN_NODES, turnConceptTag, type TurnConceptTag } from '../src/spots/concepts';
import { createFakePostflopModel } from '../src/spots/fakeModel';
import { legalActions } from '../src/strategy/actions';
import { configFor, srpPreflopHistory } from '../src/strategy/game';
import { nodeContextLocal } from '../src/strategy/postflop/engine';
import type { NodeContext, NodeContextRequest } from '../src/strategy/postflop/context';
import type { ActionId, HistoryItem, NodeId, Seat, Spot } from '../src/strategy/types';

/*
 * src/spots/coverage.json says how much of the hero's range each hand group is, per node, matchup
 * and situation, under the postflop model. The curriculum leaves out concepts whose group is
 * (nearly) never there, so the generator doesn't burn solves looking for it.
 *
 * Rows are keyed `${node}|${opener}|${situation}`: the board type for flop nodes, the turn concept
 * tag for turn nodes (turn_barrel, turn_bb_vs_barrel, turn_delay, turn_bb_probe, turn_ip_vs_probe).
 * Each row holds [mean share, share of boards where present] per hand group. A missing row means
 * unknown, and unknown counts as dealable.
 *
 * Rebuild after the model's groups change:
 *   BUILD_SPOT_COVERAGE=1 npx vitest run tests/spots-coverage.test.ts      (flop and turn rows)
 *   BUILD_SPOT_COVERAGE=flop ...  or  BUILD_SPOT_COVERAGE=turn ...         (one street; the other street's rows are kept)
 */

const OPENERS: Seat[] = ['UTG', 'HJ', 'BTN'];
const BOARDS_PER_TYPE = 10;
/** Turn rows: flops per opener and turn tag (each with a random turn card of that tag). */
const TURN_BOARDS_PER_TAG = 12;
const paramsHash = hashString(JSON.stringify(paramsJson));

function probe(node: NodeId, opener: Seat, hero: Seat, board: Card[], history: HistoryItem[]): Spot {
  return { id: '', node, depth: 30, opener, defender: 'BB', hero, heroCards: [0, 1], board, history: [...srpPreflopHistory(configFor(30), opener), ...history], pot: 0, stacks: {}, toCall: 0 };
}
function shares(ctx: NodeContext): number[] {
  const s = HAND_GROUPS.map(() => 0);
  let tot = 0;
  for (let i = 0; i < 1326; i++) {
    const w = ctx.heroRange[i];
    if (!(w > 0)) continue;
    tot += w;
    const g = HAND_GROUPS.indexOf(ctx.heroGroups[i] as never);
    if (g >= 0) s[g] += w;
  }
  return s.map((x) => (tot > 0 ? x / tot : 0));
}

type CtxFn = (req: NodeContextRequest) => Promise<NodeContext> | NodeContext;

class Acc {
  private readonly acc = new Map<string, { share: number[]; present: number[]; w: number }>();
  add(key: string, sh: number[], w: number): void {
    if (!(w > 0)) return;
    let a = this.acc.get(key);
    if (!a) this.acc.set(key, (a = { share: HAND_GROUPS.map(() => 0), present: HAND_GROUPS.map(() => 0), w: 0 }));
    for (let g = 0; g < sh.length; g++) {
      a.share[g] += w * sh[g];
      a.present[g] += sh[g] > 0 ? w : 0;
    }
    a.w += w;
  }
  table(): Record<string, number[][]> {
    const out: Record<string, number[][]> = {};
    for (const [k, a] of [...this.acc.entries()].sort(([x], [y]) => (x < y ? -1 : 1)))
      out[k] = HAND_GROUPS.map((_, g) => [Math.round((a.share[g] / a.w) * 10000) / 10000, Math.round((a.present[g] / a.w) * 100) / 100]);
    return out;
  }
}

const isBet = (id: ActionId) => id.startsWith('bet:') || id === 'allin';
const isRaise = (id: ActionId) => id.startsWith('raise:') || id === 'allin';

/** The actions of an intermediate node passing `allowed`, with the model's aggregate frequency (only those it takes). */
function options(ctx: NodeContext, spot: Spot, allowed: (id: ActionId) => boolean): { item: HistoryItem; f: number }[] {
  const street = spot.board.length === 3 ? 'flop' : 'turn';
  return legalActions(spot)
    .filter((l) => allowed(l.id) && (ctx.heroActionFreqs[l.id] ?? 0) > 0)
    .map((l) => ({ item: { street, seat: spot.hero, action: l.action } as HistoryItem, f: ctx.heroActionFreqs[l.id] }));
}

async function buildFlop(nodeContext: CtxFn, acc: Acc, boardsPerType = BOARDS_PER_TYPE, openers = OPENERS): Promise<void> {
  const ctx = async (opener: Seat, board: Card[], node: NodeId, postflopHistory: HistoryItem[]) => nodeContext({ depth: 30, opener, board, node, postflopHistory });
  for (const opener of openers)
    for (const bt of BOARD_TYPE_IDS) {
      const rng = rngFromString(`coverage|${opener}|${bt}`);
      for (let b = 0; b < boardsPerType; b++) {
        const board = randomFlop(rng, bt as BoardTypeId);
        const h1: HistoryItem[] = [{ street: 'flop', seat: 'BB', action: { kind: 'check' } }];
        const c1 = await ctx(opener, board, 'flop_cbet', h1);
        acc.add(`flop_cbet|${opener}|${bt}`, shares(c1), 1);
        // BB vs c-bet and raiser vs check-raise: weighted by how often each size is used, like the generator.
        const bets = legalActions(probe('flop_cbet', opener, opener, board, h1)).filter((l) => isBet(l.id));
        const fb = bets.map((l) => Math.max(0, c1.heroActionFreqs[l.id] ?? 0));
        const tb = fb.reduce((x, y) => x + y, 0);
        const xr: { h: HistoryItem[]; w: number }[] = [];
        for (let i = 0; i < bets.length; i++) {
          if (!(fb[i] > 0)) continue;
          const h2 = [...h1, { street: 'flop' as const, seat: opener, action: bets[i].action }];
          const c2 = await ctx(opener, board, 'flop_bb_vs_cbet', h2);
          acc.add(`flop_bb_vs_cbet|${opener}|${bt}`, shares(c2), fb[i] / tb);
          const raises = legalActions(probe('flop_bb_vs_cbet', opener, 'BB', board, h2)).filter((l) => isRaise(l.id));
          for (const r of raises) {
            const fr = c2.heroActionFreqs[r.id] ?? 0;
            if (fr > 0) xr.push({ h: [...h2, { street: 'flop', seat: 'BB', action: r.action }], w: fb[i] * fr });
          }
        }
        const tx = xr.reduce((x, y) => x + y.w, 0);
        for (const x of xr) acc.add(`flop_ip_vs_xr|${opener}|${bt}`, shares(await ctx(opener, board, 'flop_ip_vs_xr', x.h)), x.w / tx);
      }
    }
}

/** A turn card with the wanted tag (null if the flop allows none). */
function turnWithTag(flop: Card[], tag: TurnConceptTag, rng: () => number): Card | null {
  const opts: Card[] = [];
  for (let c = 0; c < 52; c++) if (!flop.includes(c) && turnConceptTag(flop, c) === tag) opts.push(c);
  return opts.length ? opts[Math.floor(rng() * opts.length)] : null;
}

/**
 * Turn rows, along the lines the generator deals (src/spots/generate.ts): a natural flop, a turn
 * card of the tag, and every bet size weighted by how often the model uses it at the node before.
 *   turn_barrel        flop x / bet (by size) / call, turn x
 *   turn_bb_vs_barrel  ... the raiser's turn bet (by size)
 *   turn_bb_probe      flop x / x
 *   turn_delay         flop x / x, turn x
 *   turn_ip_vs_probe   flop x / x, turn BB bet (by size)
 */
async function buildTurn(nodeContext: CtxFn, acc: Acc, boardsPerTag = TURN_BOARDS_PER_TAG, openers = OPENERS): Promise<void> {
  const ctx = async (opener: Seat, board: Card[], node: NodeId, postflopHistory: HistoryItem[]) => nodeContext({ depth: 30, opener, board, node, postflopHistory });
  const chk = (street: 'flop' | 'turn', seat: Seat): HistoryItem => ({ street, seat, action: { kind: 'check' } });
  for (const opener of openers)
    for (const tag of TURN_CONCEPT_TAGS) {
      const rng = rngFromString(`coverage|turn|${opener}|${tag}`);
      let dealt = 0;
      for (let tries = 0; dealt < boardsPerTag && tries < boardsPerTag * 20; tries++) {
        const flop = randomFlop(rng);
        const turn = turnWithTag(flop, tag, rng);
        if (turn === null) continue;
        dealt++;
        const board = [...flop, turn];
        const key = (node: NodeId) => `${node}|${opener}|${tag}`;
        // Bet-call on the flop: barrel, and the BB facing it.
        const h1 = [chk('flop', 'BB')];
        const c1 = await ctx(opener, flop, 'flop_cbet', h1);
        const cbets = options(c1, probe('flop_cbet', opener, opener, flop, h1), isBet);
        const tcb = cbets.reduce((a, x) => a + x.f, 0);
        for (const cb of cbets) {
          const hb = [...h1, cb.item, { street: 'flop' as const, seat: 'BB' as Seat, action: { kind: 'call' as const } }, chk('turn', 'BB')];
          const cb2 = await ctx(opener, board, 'turn_barrel', hb);
          acc.add(key('turn_barrel'), shares(cb2), cb.f / tcb);
          const barrels = options(cb2, probe('turn_barrel', opener, opener, board, hb), isBet);
          const tbr = barrels.reduce((a, x) => a + x.f, 0);
          for (const br of barrels) acc.add(key('turn_bb_vs_barrel'), shares(await ctx(opener, board, 'turn_bb_vs_barrel', [...hb, br.item])), (cb.f / tcb) * (br.f / tbr));
        }
        // Checked flop: probe, delayed c-bet, the raiser facing a probe.
        const hx = [chk('flop', 'BB'), chk('flop', opener)];
        const cp = await ctx(opener, board, 'turn_bb_probe', hx);
        acc.add(key('turn_bb_probe'), shares(cp), 1);
        acc.add(key('turn_delay'), shares(await ctx(opener, board, 'turn_delay', [...hx, chk('turn', 'BB')])), 1);
        const probes = options(cp, probe('turn_bb_probe', opener, 'BB', board, hx), isBet);
        const tp = probes.reduce((a, x) => a + x.f, 0);
        for (const pr of probes) acc.add(key('turn_ip_vs_probe'), shares(await ctx(opener, board, 'turn_ip_vs_probe', [...hx, pr.item])), pr.f / tp);
      }
    }
}

const isTurnKey = (k: string) => k.startsWith('turn_');

describe('spot coverage table', () => {
  it.skipIf(!process.env.BUILD_SPOT_COVERAGE)('rebuilds src/spots/coverage.json from the postflop model', async () => {
    const t0 = performance.now();
    const which = process.env.BUILD_SPOT_COVERAGE;
    const old = coverage.table as Record<string, number[][]>;
    const acc = new Acc();
    const local: CtxFn = (req) => nodeContextLocal(req);
    if (which !== 'turn') await buildFlop(local, acc);
    if (which !== 'flop') await buildTurn(local, acc);
    // A one-street rebuild keeps the other street's rows.
    const kept = Object.fromEntries(Object.entries(old).filter(([k]) => (which === 'turn' ? !isTurnKey(k) : which === 'flop' ? isTurnKey(k) : false)));
    const table = Object.fromEntries(Object.entries({ ...kept, ...acc.table() }).sort(([x], [y]) => (x < y ? -1 : 1)));
    const file = {
      $comment:
        'Share of the hero range per hand group [mean share, share of boards where present], by node|opener|board type (flop nodes) or node|opener|turn tag (turn nodes). Built by tests/spots-coverage.test.ts.',
      groups: HAND_GROUPS,
      boardsPerType: BOARDS_PER_TYPE,
      turnBoardsPerTag: TURN_BOARDS_PER_TAG,
      paramsHash,
      table,
    };
    writeFileSync(join(__dirname, '..', 'src/spots/coverage.json'), JSON.stringify(file, null, 0).replace(/\],"/g, '],\n"') + '\n');
    console.log(`coverage rebuilt in ${((performance.now() - t0) / 1000).toFixed(0)} s`);
  }, 900_000);

  it('covers every flop node, matchup and board type', () => {
    expect(coverage.groups).toEqual([...HAND_GROUPS]);
    for (const node of ['flop_cbet', 'flop_bb_vs_cbet', 'flop_ip_vs_xr'])
      for (const o of OPENERS) for (const bt of BOARD_TYPE_IDS) expect((coverage.table as Record<string, unknown>)[`${node}|${o}|${bt}`], `${node} ${o} ${bt}`).toBeDefined();
    if (coverage.paramsHash !== paramsHash) console.warn('content/strategy/params.json changed since src/spots/coverage.json was built: rebuild it (see tests/spots-coverage.test.ts).');
  });

  it('the curriculum only holds flop concepts whose hand group really comes up', () => {
    let kept = 0;
    let dropped = 0;
    const flopKeys = new Set(fullCurriculum().filter((k) => parseConceptKey(k).module === 'flop'));
    for (const node of ['flop_cbet', 'flop_bb_vs_cbet', 'flop_ip_vs_xr'] as const)
      for (const o of OPENERS)
        for (const bt of BOARD_TYPE_IDS)
          for (const g of HAND_GROUPS) {
            const c = groupCoverage(node, o, bt, g)!;
            const ok = c.share >= COVERAGE_MIN_SHARE && c.presence >= COVERAGE_MIN_PRESENCE;
            const key = `${node}|${o}vBB|${bt}|${g}`;
            expect(flopKeys.has(key), key).toBe(ok);
            if (ok) kept++;
            else dropped++;
          }
    // Structurally impossible: no draws on a trips board.
    for (const o of OPENERS) expect(flopKeys.has(`flop_cbet|${o}vBB|trips|draw`)).toBe(false);
    console.log(`flop concepts kept ${kept}, dropped ${dropped} (group too rare under the model)`);
    expect(kept).toBeGreaterThan(600);
  });

  it('turn rows: unknown means dealable; once built they cover every turn node, matchup and tag, and gate the curriculum', () => {
    const table = coverage.table as Record<string, number[][]>;
    const hasTurnRows = Object.keys(table).some(isTurnKey);
    const turnKeys = new Set(fullCurriculum().filter((k) => parseConceptKey(k).module === 'turn'));
    for (const node of TURN_NODES)
      for (const o of OPENERS)
        for (const tag of TURN_CONCEPT_TAGS) {
          if (hasTurnRows) expect(table[`${node}|${o}|${tag}`], `${node} ${o} ${tag}`).toBeDefined();
          for (const g of HAND_GROUPS) {
            const c = groupCoverage(node, o, tag, g);
            if (!hasTurnRows) expect(c).toBeNull();
            const ok = groupDealable(node, o, tag, g);
            expect(ok).toBe(!c || (c.share >= COVERAGE_MIN_SHARE && c.presence >= COVERAGE_MIN_PRESENCE));
            // The curriculum holds turn concepts only while the model answers the turn.
            if (turnKeys.size) expect(turnKeys.has(`${node}|${o}vBB|${tag}|${g}`), `${node} ${o} ${tag} ${g}`).toBe(ok);
          }
        }
  });

  it('the turn builder walks every turn line and fills well-formed rows (stand-in model)', async () => {
    const acc = new Acc();
    const model = createFakePostflopModel();
    await buildTurn((req) => model.nodeContext(req), acc, 1, ['BTN']);
    const table = acc.table();
    for (const node of TURN_NODES)
      for (const tag of TURN_CONCEPT_TAGS) {
        const row = table[`${node}|BTN|${tag}`];
        expect(row, `${node} ${tag}`).toBeDefined();
        expect(row.length).toBe(HAND_GROUPS.length);
        const sum = row.reduce((a, [share]) => a + share, 0);
        expect(sum).toBeGreaterThan(0.99);
        expect(sum).toBeLessThan(1.01);
        for (const [share, presence] of row) {
          expect(share).toBeGreaterThanOrEqual(0);
          expect(presence).toBeGreaterThanOrEqual(0);
          expect(presence).toBeLessThanOrEqual(1);
        }
      }
    expect(Object.keys(table).every(isTurnKey)).toBe(true);
  });
});
