import { BOARD_TYPE_IDS, boardTypeFrequencies } from '../core/board';
import { configFor } from '../strategy/game';
import type { HandGroup, Module, NodeId, Seat } from '../strategy/types';
import { type ConceptFilter, flopConceptKey, matchesFilter, type PreflopGroup, preflopConceptKey } from './concepts';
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
 * Modules register their concepts with a stage number, so the turn and full-hand modules can slot
 * in later (registerModule) without changing the order of what is already there.
 */

export interface CurriculumEntry {
  key: string;
  /** Lower stages are introduced first. */
  stage: number;
  /** Order within the stage. */
  order: number;
}

export interface ModuleDef {
  id: Module;
  label: string;
  /** False until the module's strategy and generator exist. */
  available: boolean;
  nodes: readonly NodeId[];
  /** All concepts of the module with their curriculum position. */
  entries(): CurriculumEntry[];
}

const registry = new Map<Module, ModuleDef>();
let cache: string[] | null = null;
let indexCache: Map<string, number> | null = null;

export function registerModule(def: ModuleDef): void {
  registry.set(def.id, def);
  cache = null;
  indexCache = null;
}
export const getModule = (id: Module): ModuleDef | undefined => registry.get(id);
export const availableModules = (): Module[] => [...registry.values()].filter((m) => m.available).map((m) => m.id);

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
 * Hand-group coverage under the postflop model (src/spots/coverage.json, rebuilt by
 * tests/spots-coverage.test.ts). Some groups are (nearly) never in the hero's range on some boards,
 * e.g. draws on a trips board or "weak" hands on low connected boards: those concepts are left out,
 * so the generator never searches board after board for a hand that isn't there.
 */
export const COVERAGE_MIN_SHARE = 0.015;
export const COVERAGE_MIN_PRESENCE = 0.5;
const COVERAGE = coverageFile.table as Record<string, number[][]>;

/** Mean share of the hero range in `group`, and the share of boards where the group exists (null if unknown). */
export function groupCoverage(node: NodeId, opener: Seat, boardType: string, group: HandGroup): { share: number; presence: number } | null {
  const row = COVERAGE[`${node}|${opener}|${boardType}`];
  const g = (coverageFile.groups as string[]).indexOf(group);
  if (!row || g < 0 || !row[g]) return null;
  return { share: row[g][0], presence: row[g][1] };
}

/** False when the model (almost) never puts a hand of this group in the hero's range here. Unknown counts as dealable. */
export function groupDealable(node: NodeId, opener: Seat, boardType: string, group: HandGroup): boolean {
  if (boardType === 'trips' && group === 'draw') return false; // no straight or flush draw is possible
  const c = groupCoverage(node, opener, boardType, group);
  return !c || (c.share >= COVERAGE_MIN_SHARE && c.presence >= COVERAGE_MIN_PRESENCE);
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

registerModule({ id: 'preflop', label: 'Preflop', available: true, nodes: ['pf_rfi', 'pf_bb_vs_open'], entries: preflopEntries });
registerModule({ id: 'flop', label: 'Flop', available: true, nodes: ['flop_cbet', 'flop_bb_vs_cbet', 'flop_ip_vs_xr'], entries: flopEntries });
// Registered as unavailable so filters and menus know they exist; M3 re-registers them with entries.
registerModule({
  id: 'turn',
  label: 'Turn',
  available: false,
  nodes: ['turn_barrel', 'turn_bb_vs_barrel', 'turn_delay', 'turn_bb_probe', 'turn_ip_vs_probe'],
  entries: () => [],
});
registerModule({ id: 'hand', label: 'Full hand', available: false, nodes: [], entries: () => [] });

/** Every concept of the available modules in curriculum order. */
export function fullCurriculum(): readonly string[] {
  if (!cache) {
    const all: CurriculumEntry[] = [];
    for (const m of registry.values()) if (m.available) all.push(...m.entries());
    all.sort((a, b) => a.stage - b.stage || a.order - b.order);
    const seen = new Set<string>();
    cache = [];
    for (const e of all) {
      if (seen.has(e.key)) continue;
      seen.add(e.key);
      cache.push(e.key);
    }
  }
  return cache;
}

/** Curriculum restricted by a filter (modules, hero seats, board types). */
export function curriculum(filter?: ConceptFilter): string[] {
  return fullCurriculum().filter((k) => matchesFilter(k, filter));
}

/** Position of a concept in the full curriculum (Infinity if not part of it). */
export function curriculumIndex(key: string): number {
  if (!indexCache) indexCache = new Map(fullCurriculum().map((k, i) => [k, i]));
  return indexCache.get(key) ?? Infinity;
}
