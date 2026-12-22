import { writeFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import solverData from '../content/solver-data.json';
import { BOARD_TYPE_IDS } from '../src/core/board';
import { rngFromString } from '../src/core/rng';
import { HAND_GROUPS, parseConceptKey, TURN_CONCEPT_TAGS, TURN_NODES } from '../src/spots/concepts';
import coverage from '../src/spots/coverage.json';
import { COVERAGE_MIN_PRESENCE, COVERAGE_MIN_SHARE, fullCurriculum, groupCoverage, trainedOpeners } from '../src/spots/curriculum';
import { dealLine } from '../src/spots/generate';
import { solvedDeck } from '../src/spots/solved';
import type { NodeContext } from '../src/strategy/node-context';
import { solverNodeContext } from '../src/strategy/solver/answer';
import { HAS_FULL_DATA, useFullData } from './helpers/solver-data';

/*
 * src/spots/coverage.json says how much of the hero's range each hand group is, per node, opener
 * and situation (the board type on the flop, the turn tag on the turn). The curriculum leaves out
 * concepts whose group is nearly never there. Rebuild it after changing the solver data:
 *   BUILD_SPOT_COVERAGE=1 npx vitest run tests/spots-coverage.test.ts
 */

const LINES_PER_ROW = 40;
const FLOP_NODES = ['flop_cbet', 'flop_bb_vs_cbet', 'flop_ip_vs_xr'] as const;
const ROWS = trainedOpeners().flatMap((opener) => [
  ...FLOP_NODES.flatMap((node) => BOARD_TYPE_IDS.map((boardType) => ({ node, opener, boardTypes: [boardType], turnTag: undefined, situation: boardType as string }))),
  ...TURN_NODES.flatMap((node) => TURN_CONCEPT_TAGS.map((turnTag) => ({ node, opener, boardTypes: undefined, turnTag, situation: turnTag as string }))),
]);

/** Share of the hero's range in each hand group. */
function groupShares({ heroRange, heroGroups }: NodeContext): number[] {
  const weight = HAND_GROUPS.map((g) => heroGroups.reduce((sum, x, ci) => sum + (x === g ? heroRange[ci] : 0), 0));
  const total = weight.reduce((a, b) => a + b, 0);
  return weight.map((w) => w / total);
}

const mean = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;

describe('spot coverage table', () => {
  beforeAll(useFullData);

  it.skipIf(!process.env.BUILD_SPOT_COVERAGE)('rebuilds src/spots/coverage.json from the solver data', async () => {
    const table: Record<string, number[][]> = {};
    for (const row of ROWS) {
      const key = `${row.node}|${row.opener}|${row.situation}`;
      const rng = rngFromString(`coverage|${key}`);
      const deck = (await solvedDeck(30, row.opener))!;
      const lines: number[][] = [];
      for (let i = 0; i < LINES_PER_ROW; i++) {
        const line = await dealLine(row, deck, solverNodeContext, rng);
        if (line === 'none') break;
        if (line) lines.push(groupShares(line.ctx));
      }
      // No line at all: the row stays, so the curriculum knows that nothing can be dealt here.
      table[key] = HAND_GROUPS.map((_, g) => (lines.length ? [Number(mean(lines.map((l) => l[g])).toFixed(4)), Number(mean(lines.map((l) => (l[g] > 0 ? 1 : 0))).toFixed(2))] : [0, 0]));
    }
    const file = {
      $comment: "Per node|opener|situation and hand group: [mean share of the hero's range, share of boards where the group exists]. Built by tests/spots-coverage.test.ts.",
      release: solverData.release,
      groups: HAND_GROUPS,
      table,
    };
    writeFileSync('src/spots/coverage.json', JSON.stringify(file).replace(/\],"/g, '],\n"') + '\n');
  }, 1_800_000);

  it('was built from the current solver data, with a row for every situation', () => {
    expect(coverage.release, 'Rebuild spot coverage after changing the solver data').toBe(solverData.release);
    expect(coverage.groups).toEqual([...HAND_GROUPS]);
    expect(Object.keys(coverage.table).sort()).toEqual(ROWS.map((r) => `${r.node}|${r.opener}|${r.situation}`).sort());
  });

  it('keeps exactly the concepts whose hand group really comes up', () => {
    const keys = new Set(fullCurriculum().filter((k) => parseConceptKey(k).module !== 'preflop'));
    let kept = 0;
    for (const { node, opener, situation } of ROWS)
      for (const group of HAND_GROUPS) {
        const c = groupCoverage(node, opener, situation, group);
        const comesUp = c.share >= COVERAGE_MIN_SHARE && c.presence >= COVERAGE_MIN_PRESENCE;
        const key = `${node}|${opener}vBB|${situation}|${group}`;
        expect(keys.has(key), key).toBe(comesUp);
        if (comesUp) kept++;
      }
    expect(keys.size).toBe(kept);
    expect(kept).toBeGreaterThan(600);
    for (const o of trainedOpeners()) expect(keys.has(`flop_cbet|${o}vBB|trips|draw`)).toBe(false);
  });

  it.skipIf(!HAS_FULL_DATA)('has a solved flop of every board type for each opener', async () => {
    for (const opener of trainedOpeners()) expect((await solvedDeck(30, opener))!.types.size).toBe(BOARD_TYPE_IDS.length);
  });
});
