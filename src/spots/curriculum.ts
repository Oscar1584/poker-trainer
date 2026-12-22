import { BOARD_TYPE_IDS, boardTypeFrequencies } from '../core/board';
import { configFor } from '../strategy/game';
import type { HandGroup, NodeId, Seat } from '../strategy/types';
import {
  type ConceptFilter,
  flopConceptKey,
  matchesFilter,
  type PreflopGroup,
  preflopConceptKey,
  type TurnConceptTag,
  turnConceptKey,
} from './concepts';
import coverageFile from './coverage.json';

/*
 * Curriculum: the order in which new concepts are introduced. Common and important first:
 *   1. BTN opening and BB defence vs BTN
 *   2. BTN c-bet on the most common board types
 *   3. BB facing a BTN c-bet on those boards
 *   4. UTG and HJ opening, BB defence vs UTG and HJ
 *   5. UTG / HJ c-bets and BB vs those c-bets on common boards
 *   6. Rarer board types (all matchups)
 *   7. The raiser facing a check-raise
 * Turn concepts slot in after the flop concepts they follow from, using in-between stage numbers:
 *   3.5  BTN turn barrel and the BB facing it (after the BTN flop c-bet stages)
 *   5.5  UTG / HJ turn barrels and the BB facing them (after their flop c-bets)
 *   6.5  delayed c-bets, BB probes and the raiser facing a probe, all matchups (after rare boards)
 * The raiser facing a turn check-raise only comes up in full hands, so it is not a concept here.
 */

interface CurriculumEntry {
  key: string;
  /** Lower stages are introduced first. */
  stage: number;
  /** Order within the stage. */
  order: number;
}

/** Openers trained at this depth (config: trainedOpeners). */
export const trainedOpeners = (depth = 30): Seat[] => configFor(depth).trainedOpeners as Seat[];

/** Preflop groups in teaching order (groups with many edge decisions first, trivial groups last). */
export const PREFLOP_TEACH_ORDER: readonly PreflopGroup[] = [
  'suited_aces',
  'offsuit_broadway',
  'small_pairs',
  'suited_connectors',
  'suited_broadway',
  'offsuit_weak',
  'medium_pairs',
  'suited_other',
  'premium_pairs',
];
export const HAND_GROUP_TEACH_ORDER: readonly HandGroup[] = ['value', 'air', 'medium', 'draw', 'weak'];

/** Board types ordered by how often they come up (most common first). */
export function boardTypesByFrequency(): string[] {
  const f = boardTypeFrequencies();
  return [...BOARD_TYPE_IDS].sort((a, b) => f[b] - f[a] || BOARD_TYPE_IDS.indexOf(a) - BOARD_TYPE_IDS.indexOf(b));
}
/** Number of most common board types taught before the rarer ones. */
export const COMMON_BOARD_TYPES = 8;

function preflopEntries(): CurriculumEntry[] {
  const out: CurriculumEntry[] = [];
  const openers = trainedOpeners();
  const late = openers.filter((s) => s === 'BTN');
  const early = openers.filter((s) => s !== 'BTN');
  let order = 0;
  const add = (stage: number, seats: Seat[]) => {
    for (const g of PREFLOP_TEACH_ORDER)
      for (const s of seats) {
        out.push({ key: preflopConceptKey('pf_rfi', s, g), stage, order: order++ });
        out.push({ key: preflopConceptKey('pf_bb_vs_open', s, g), stage, order: order++ });
      }
  };
  add(1, late);
  add(4, early);
  return out;
}

/*
 * How often each hand group comes up (src/spots/coverage.json, built from the solver data by
 * tests/spots-coverage.test.ts). Some groups are (nearly) never in the hero's range on some boards,
 * e.g. draws on a trips board: those concepts are left out, so the generator never searches board
 * after board for a hand that isn't there.
 */
export const COVERAGE_MIN_SHARE = 0.015;
export const COVERAGE_MIN_PRESENCE = 0.5;
const COVERAGE = coverageFile.table as Record<string, number[][]>;

/**
 * Mean share of the hero's range in `group`, and the share of boards where the group exists.
 * `situation` is the board type for flop nodes and the turn tag for turn nodes.
 */
export function groupCoverage(node: NodeId, opener: Seat, situation: string, group: HandGroup): { share: number; presence: number } {
  const [share, presence] = COVERAGE[`${node}|${opener}|${situation}`][coverageFile.groups.indexOf(group)];
  return { share, presence };
}

/** False when a hand of this group is (almost) never in the hero's range here. */
function groupDealable(node: NodeId, opener: Seat, situation: string, group: HandGroup): boolean {
  const { share, presence } = groupCoverage(node, opener, situation, group);
  return share >= COVERAGE_MIN_SHARE && presence >= COVERAGE_MIN_PRESENCE;
}

function flopEntries(): CurriculumEntry[] {
  const out: CurriculumEntry[] = [];
  const openers = trainedOpeners();
  const boards = boardTypesByFrequency();
  const common = boards.slice(0, COMMON_BOARD_TYPES);
  const rare = boards.slice(COMMON_BOARD_TYPES);
  const others = openers.filter((s) => s !== 'BTN');
  let order = 0;
  const add = (stage: number, nodes: NodeId[], seats: Seat[], boardList: string[]) => {
    for (const b of boardList)
      for (const g of HAND_GROUP_TEACH_ORDER)
        for (const s of seats)
          for (const n of nodes) if (groupDealable(n, s, b, g)) out.push({ key: flopConceptKey(n, s, b, g), stage, order: order++ });
  };
  if (openers.includes('BTN')) {
    add(2, ['flop_cbet'], ['BTN'], common);
    add(3, ['flop_bb_vs_cbet'], ['BTN'], common);
  }
  add(5, ['flop_cbet', 'flop_bb_vs_cbet'], others, common);
  add(6, ['flop_cbet', 'flop_bb_vs_cbet'], openers, rare);
  add(7, ['flop_ip_vs_xr'], openers, boards);
  return out;
}

/** Turn tags in teaching order: the most common situations first. */
export const TURN_TAG_TEACH_ORDER: readonly TurnConceptTag[] = ['blank', 'overcard', 'flush_draw_appears', 'board_pair', 'flush_completes', 'straight_completes'];

function turnEntries(): CurriculumEntry[] {
  const out: CurriculumEntry[] = [];
  const openers = trainedOpeners();
  const others = openers.filter((s) => s !== 'BTN');
  let order = 0;
  const add = (stage: number, nodes: readonly NodeId[], seats: Seat[]) => {
    for (const t of TURN_TAG_TEACH_ORDER)
      for (const g of HAND_GROUP_TEACH_ORDER)
        for (const s of seats)
          for (const n of nodes) if (groupDealable(n, s, t, g)) out.push({ key: turnConceptKey(n, s, t, g), stage, order: order++ });
  };
  if (openers.includes('BTN')) add(3.5, ['turn_barrel', 'turn_bb_vs_barrel'], ['BTN']);
  add(5.5, ['turn_barrel', 'turn_bb_vs_barrel'], others);
  add(6.5, ['turn_delay', 'turn_bb_probe', 'turn_ip_vs_probe'], openers);
  return out;
}

let cache: string[] | null = null;
let indexCache: Map<string, number> | null = null;

/** Every concept in curriculum order. */
export function fullCurriculum(): readonly string[] {
  cache ??= [...preflopEntries(), ...flopEntries(), ...turnEntries()].sort((a, b) => a.stage - b.stage || a.order - b.order).map((e) => e.key);
  return cache;
}

/** Curriculum restricted by a filter (modules, hero seats, board types). */
export function curriculum(filter?: ConceptFilter): string[] {
  return fullCurriculum().filter((k) => matchesFilter(k, filter));
}

/** Position of a concept in the full curriculum (Infinity if not part of it). */
export function curriculumIndex(key: string): number {
  indexCache ??= new Map(fullCurriculum().map((k, i) => [k, i]));
  return indexCache.get(key) ?? Infinity;
}
