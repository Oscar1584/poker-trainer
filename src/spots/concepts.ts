import boardTypes from '../../content/boards/board-types.json';
import type { Card } from '../core/cards';
import { classifyTurn } from '../core/board';
import { handClassOf } from '../core/hands';
import type { HandGroup, Module, NodeId, Seat, Spot } from '../strategy/types';

/*
 * Concepts are the FSRS cards: one concept = one kind of decision, dealt with fresh cards on every
 * review.
 * - Preflop: `${node}|${seatOrMatchup}|${preflopGroup}`. Opening (pf_rfi) uses the hero seat
 *   ("UTG"); BB defence uses the matchup ("UTGvBB").
 * - Flop: `${node}|${matchup}|${boardType}|${handGroup}`.
 * - Turn: `${node}|${matchup}|${turnTag}|${handGroup}`.
 */

// ---------------------------------------------------------------------------------------------
// Preflop hand groups

export const PREFLOP_GROUPS = [
  'premium_pairs',
  'medium_pairs',
  'small_pairs',
  'suited_aces',
  'suited_broadway',
  'suited_connectors',
  'suited_other',
  'offsuit_broadway',
  'offsuit_weak',
] as const;
export type PreflopGroup = (typeof PREFLOP_GROUPS)[number];

export const PREFLOP_GROUP_NAMES: Record<PreflopGroup, string> = {
  premium_pairs: 'big pairs (JJ+)',
  medium_pairs: 'medium pairs (TT-66)',
  small_pairs: 'small pairs (55-22)',
  suited_aces: 'suited aces',
  suited_broadway: 'suited broadways',
  suited_connectors: 'suited connectors and gappers',
  suited_other: 'other suited hands',
  offsuit_broadway: 'offsuit broadways',
  offsuit_weak: 'weak offsuit hands',
};

const RANKS = '23456789TJQKA';
const TEN = 8;
const JACK = 9;
const ACE = 12;

/** Preflop group of a hand class ("AKs", "T9o", "77"). */
export function preflopGroupOf(hand: string): PreflopGroup {
  const hi = RANKS.indexOf(hand[0]);
  const lo = RANKS.indexOf(hand[1]);
  if (hi === lo) return hi >= JACK ? 'premium_pairs' : hi >= 4 ? 'medium_pairs' : 'small_pairs';
  const suited = hand[2] === 's';
  const gap = hi - lo - 1;
  if (suited) {
    if (hi === ACE) return 'suited_aces';
    if (lo >= TEN) return 'suited_broadway';
    if (hi <= JACK && gap <= 2) return 'suited_connectors';
    return 'suited_other';
  }
  if (lo >= TEN) return 'offsuit_broadway';
  return 'offsuit_weak';
}

let groupHands: Map<PreflopGroup, string[]> | null = null;
/** Hand classes of a preflop group, strongest first (grid order). */
export function handsInPreflopGroup(g: PreflopGroup): readonly string[] {
  if (!groupHands) {
    groupHands = new Map(PREFLOP_GROUPS.map((x) => [x, [] as string[]]));
    for (let i = 12; i >= 0; i--)
      for (let j = 12; j >= 0; j--) {
        const h = i === j ? RANKS[i] + RANKS[j] : j < i ? RANKS[i] + RANKS[j] + 's' : RANKS[j] + RANKS[i] + 'o';
        groupHands.get(preflopGroupOf(h))!.push(h);
      }
  }
  return groupHands.get(g)!;
}

// ---------------------------------------------------------------------------------------------
// Postflop groups and turn tags

export const HAND_GROUPS: readonly HandGroup[] = ['value', 'medium', 'weak', 'draw', 'air'];
export const HAND_GROUP_NAMES: Record<HandGroup, string> = {
  value: 'strong value',
  medium: 'medium made hand',
  weak: 'weak showdown',
  draw: 'draw',
  air: 'air',
};

/** One tag per turn concept, by precedence (see the strategy design notes). */
export const TURN_CONCEPT_TAGS = ['flush_completes', 'straight_completes', 'board_pair', 'overcard', 'flush_draw_appears', 'blank'] as const;
export type TurnConceptTag = (typeof TURN_CONCEPT_TAGS)[number];
export const TURN_CONCEPT_TAG_NAMES: Record<TurnConceptTag, string> = {
  flush_completes: 'flush completes',
  straight_completes: 'straight completes',
  board_pair: 'board pairs',
  overcard: 'overcard',
  flush_draw_appears: 'flush draw appears',
  blank: 'blank',
};

/**
 * Turn tag for a concept key: flush_completes (or four to a flush) > straight_completes (or four to
 * a straight) > board_pair > overcard (an ace counts as an overcard) > flush_draw_appears > blank.
 */
export function turnConceptTag(flop: readonly Card[], turn: Card): TurnConceptTag {
  const tags = classifyTurn(flop, turn).tags as string[];
  // Four to a flush or a straight plays like the draw completing (one card makes it).
  if (tags.includes('four_flush')) tags.push('flush_completes');
  if (tags.includes('four_straight')) tags.push('straight_completes');
  for (const t of TURN_CONCEPT_TAGS) {
    if (t === 'blank') break;
    if (tags.includes(t)) return t;
  }
  // An unpaired ace is always above the flop's top card, so classifyTurn already tags it 'overcard'.
  return 'blank';
}

// ---------------------------------------------------------------------------------------------
// Board types

interface BoardTypeInfo {
  id: string;
  name: string;
}
const BOARD_TYPE_NAME = new Map((boardTypes.types as BoardTypeInfo[]).map((t) => [t.id, t.name]));
export const boardTypeName = (id: string): string => BOARD_TYPE_NAME.get(id) ?? id;

// ---------------------------------------------------------------------------------------------
// Nodes, modules, matchups

export const PREFLOP_NODES: readonly NodeId[] = ['pf_rfi', 'pf_bb_vs_open'];
export const FLOP_NODES: readonly NodeId[] = ['flop_cbet', 'flop_bb_vs_cbet', 'flop_ip_vs_xr'];
export const TURN_NODES: readonly NodeId[] = ['turn_barrel', 'turn_bb_vs_barrel', 'turn_delay', 'turn_bb_probe', 'turn_ip_vs_probe'];

export function moduleOfNode(node: NodeId): Exclude<Module, 'hand'> {
  if (PREFLOP_NODES.includes(node)) return 'preflop';
  if (FLOP_NODES.includes(node)) return 'flop';
  return 'turn';
}

/** True when the BB (defender) is the player to act at the node. */
export function defenderActs(node: NodeId): boolean {
  return node === 'pf_bb_vs_open' || node === 'flop_bb_vs_cbet' || node === 'turn_bb_vs_barrel' || node === 'turn_bb_probe';
}

/** Matchup id used in keys and stats: "BTNvBB". Opening decisions use the same id as the matchup they start. */
export const matchupId = (opener: Seat, defender: Seat = 'BB'): string => `${opener}v${defender}`;
/** Display form: "BTN vs BB". */
export const matchupLabel = (opener: Seat, defender: Seat = 'BB'): string => `${opener} vs ${defender}`;
export function parseMatchup(m: string): { opener: Seat; defender: Seat } {
  const [opener, defender] = m.split('v') as [Seat, Seat];
  return { opener, defender: defender ?? 'BB' };
}

// ---------------------------------------------------------------------------------------------
// Keys

export interface ConceptParts {
  key: string;
  module: Exclude<Module, 'hand'>;
  node: NodeId;
  opener: Seat;
  defender: Seat;
  /** Seat of the player making the decision. */
  hero: Seat;
  matchup: string; // "BTNvBB"
  boardType?: string;
  turnTag?: TurnConceptTag;
  /** Preflop group or postflop hand group. */
  group: string;
}

export function preflopConceptKey(node: NodeId, opener: Seat, group: PreflopGroup): string {
  return node === 'pf_rfi' ? `${node}|${opener}|${group}` : `${node}|${matchupId(opener)}|${group}`;
}
export function flopConceptKey(node: NodeId, opener: Seat, boardType: string, group: HandGroup): string {
  return `${node}|${matchupId(opener)}|${boardType}|${group}`;
}
export function turnConceptKey(node: NodeId, opener: Seat, turnTag: TurnConceptTag, group: HandGroup): string {
  return `${node}|${matchupId(opener)}|${turnTag}|${group}`;
}

const parseCache = new Map<string, ConceptParts>();
/** Splits a concept key into its parts. Throws on a malformed key. */
export function parseConceptKey(key: string): ConceptParts {
  const hit = parseCache.get(key);
  if (hit) return hit;
  const parts = key.split('|');
  const node = parts[0] as NodeId;
  const module = moduleOfNode(node);
  let out: ConceptParts;
  if (module === 'preflop') {
    if (parts.length !== 3) throw new Error(`Bad preflop concept key: ${key}`);
    const opener = (node === 'pf_rfi' ? parts[1] : parseMatchup(parts[1]).opener) as Seat;
    out = { key, module, node, opener, defender: 'BB', hero: node === 'pf_rfi' ? opener : 'BB', matchup: matchupId(opener), group: parts[2] };
  } else {
    if (parts.length !== 4) throw new Error(`Bad concept key: ${key}`);
    const { opener, defender } = parseMatchup(parts[1]);
    out = { key, module, node, opener, defender, hero: defenderActs(node) ? defender : opener, matchup: parts[1], group: parts[3] };
    if (module === 'flop') out.boardType = parts[2];
    else out.turnTag = parts[2] as TurnConceptTag;
  }
  parseCache.set(key, out);
  return out;
}

const NODE_PHRASE: Record<NodeId, (opener: Seat) => string> = {
  pf_rfi: (o) => `${o} open`,
  pf_bb_vs_open: (o) => `BB vs ${o} open`,
  flop_cbet: (o) => `${o} c-bet`,
  flop_bb_vs_cbet: (o) => `BB vs ${o} c-bet`,
  flop_ip_vs_xr: (o) => `${o} vs check-raise`,
  turn_barrel: (o) => `${o} turn barrel`,
  turn_bb_vs_barrel: (o) => `BB vs ${o} turn barrel`,
  turn_delay: (o) => `${o} delayed c-bet`,
  turn_bb_probe: (o) => `BB turn probe vs ${o}`,
  turn_ip_vs_probe: (o) => `${o} vs turn probe`,
  turn_ip_vs_xr: (o) => `${o} vs turn check-raise`,
};

/** Human-readable concept name, e.g. "BTN c-bet · Ace-high, dry · strong value". */
export function conceptName(key: string): string {
  const p = parseConceptKey(key);
  const head = NODE_PHRASE[p.node](p.opener);
  if (p.module === 'preflop') return `${head} · ${PREFLOP_GROUP_NAMES[p.group as PreflopGroup] ?? p.group}`;
  const mid = p.module === 'flop' ? boardTypeName(p.boardType!) : `turn: ${TURN_CONCEPT_TAG_NAMES[p.turnTag!] ?? p.turnTag}`;
  return `${head} · ${mid} · ${HAND_GROUP_NAMES[p.group as HandGroup] ?? p.group}`;
}

/** Concept key of a preflop spot (fully determined by the spot). */
export function preflopConceptKeyForSpot(spot: Spot): string {
  const hand = handClassOf(spot.heroCards[0], spot.heroCards[1]);
  return preflopConceptKey(spot.node, spot.opener, preflopGroupOf(hand));
}

/** Filters a user can set for a session. */
export interface ConceptFilter {
  modules?: readonly Module[];
  /** Hero seats. 'BB' selects the BB's decisions. */
  positions?: readonly Seat[];
  /** Board types; applies to flop concepts only. */
  boardTypes?: readonly string[];
}

export function matchesFilter(key: string, f: ConceptFilter | undefined): boolean {
  if (!f) return true;
  const p = parseConceptKey(key);
  if (f.modules && f.modules.length && !f.modules.includes(p.module)) return false;
  if (f.positions && f.positions.length && !f.positions.includes(p.hero)) return false;
  if (p.module === 'flop' && f.boardTypes && f.boardTypes.length && !f.boardTypes.includes(p.boardType!)) return false;
  return true;
}
