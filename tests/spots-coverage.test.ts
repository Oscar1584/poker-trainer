import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import paramsJson from '../content/strategy/params.json';
import { BOARD_TYPE_IDS, randomFlop, type BoardTypeId } from '../src/core/board';
import type { Card } from '../src/core/cards';
import { hashString, rngFromString } from '../src/core/rng';
import coverage from '../src/spots/coverage.json';
import { COVERAGE_MIN_PRESENCE, COVERAGE_MIN_SHARE, groupCoverage, fullCurriculum } from '../src/spots/curriculum';
import { HAND_GROUPS, parseConceptKey } from '../src/spots/concepts';
import { legalActions } from '../src/strategy/actions';
import { configFor, srpPreflopHistory } from '../src/strategy/game';
import { nodeContextLocal } from '../src/strategy/postflop/engine';
import type { NodeContext } from '../src/strategy/postflop/context';
import type { HistoryItem, NodeId, Seat, Spot } from '../src/strategy/types';

/*
 * src/spots/coverage.json says how much of the hero's range each hand group is, per flop node,
 * matchup and board type, under the postflop model. The curriculum leaves out concepts whose group
 * is (nearly) never there, so the generator doesn't burn solves looking for it.
 *
 * Rebuild after the model's groups change:  BUILD_SPOT_COVERAGE=1 npx vitest run tests/spots-coverage.test.ts
 */

const OPENERS: Seat[] = ['UTG', 'HJ', 'BTN'];
const BOARDS_PER_TYPE = 10;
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

function build(): Record<string, number[][]> {
  const acc = new Map<string, { share: number[]; present: number[]; w: number }>();
  const add = (key: string, sh: number[], w: number) => {
    let a = acc.get(key);
    if (!a) acc.set(key, (a = { share: HAND_GROUPS.map(() => 0), present: HAND_GROUPS.map(() => 0), w: 0 }));
    for (let g = 0; g < sh.length; g++) {
      a.share[g] += w * sh[g];
      a.present[g] += sh[g] > 0 ? w : 0;
    }
    a.w += w;
  };
  const ctx = (opener: Seat, board: Card[], node: NodeId, postflopHistory: HistoryItem[]) => nodeContextLocal({ depth: 30, opener, board, node, postflopHistory });
  for (const opener of OPENERS)
    for (const bt of BOARD_TYPE_IDS) {
      const rng = rngFromString(`coverage|${opener}|${bt}`);
      for (let b = 0; b < BOARDS_PER_TYPE; b++) {
        const board = randomFlop(rng, bt as BoardTypeId);
        const h1: HistoryItem[] = [{ street: 'flop', seat: 'BB', action: { kind: 'check' } }];
        const c1 = ctx(opener, board, 'flop_cbet', h1);
        add(`flop_cbet|${opener}|${bt}`, shares(c1), 1);
        // BB vs c-bet and raiser vs check-raise: weighted by how often each size is used, like the generator.
        const bets = legalActions(probe('flop_cbet', opener, opener, board, h1)).filter((l) => l.id.startsWith('bet:') || l.id === 'allin');
        const fb = bets.map((l) => Math.max(0, c1.heroActionFreqs[l.id] ?? 0));
        const tb = fb.reduce((x, y) => x + y, 0);
        const xr: { h: HistoryItem[]; w: number }[] = [];
        for (let i = 0; i < bets.length; i++) {
          if (!(fb[i] > 0)) continue;
          const h2 = [...h1, { street: 'flop' as const, seat: opener, action: bets[i].action }];
          const c2 = ctx(opener, board, 'flop_bb_vs_cbet', h2);
          add(`flop_bb_vs_cbet|${opener}|${bt}`, shares(c2), fb[i] / tb);
          const raises = legalActions(probe('flop_bb_vs_cbet', opener, 'BB', board, h2)).filter((l) => l.id.startsWith('raise:') || l.id === 'allin');
          for (const r of raises) {
            const fr = c2.heroActionFreqs[r.id] ?? 0;
            if (fr > 0) xr.push({ h: [...h2, { street: 'flop', seat: 'BB', action: r.action }], w: fb[i] * fr });
          }
        }
        const tx = xr.reduce((x, y) => x + y.w, 0);
        for (const x of xr) add(`flop_ip_vs_xr|${opener}|${bt}`, shares(ctx(opener, board, 'flop_ip_vs_xr', x.h)), x.w / tx);
      }
    }
  const out: Record<string, number[][]> = {};
  for (const [k, a] of [...acc.entries()].sort(([x], [y]) => (x < y ? -1 : 1)))
    out[k] = HAND_GROUPS.map((_, g) => [Math.round((a.share[g] / a.w) * 10000) / 10000, Math.round((a.present[g] / a.w) * 100) / 100]);
  return out;
}

describe('spot coverage table', () => {
  it.skipIf(!process.env.BUILD_SPOT_COVERAGE)('rebuilds src/spots/coverage.json from the postflop model', () => {
    const t0 = performance.now();
    const table = build();
    const file = { $comment: 'Share of the hero range per hand group [mean share, share of boards where present], by flop node|opener|board type. Built by tests/spots-coverage.test.ts.', groups: HAND_GROUPS, boardsPerType: BOARDS_PER_TYPE, paramsHash, table };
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
});
