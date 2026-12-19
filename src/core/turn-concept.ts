import type { Card } from './cards';
import { classifyTurn } from './board';

/** One tag per turn concept, by precedence (see the strategy design notes). */
export const TURN_CONCEPT_TAGS = ['flush_completes', 'straight_completes', 'board_pair', 'overcard', 'flush_draw_appears', 'blank'] as const;
export type TurnConceptTag = (typeof TURN_CONCEPT_TAGS)[number];

/**
 * Turn tag for a concept key: flush_completes (or four to a flush) > straight_completes (or four to
 * a straight) > board_pair > overcard (an ace counts as an overcard) > flush_draw_appears > blank.
 */
export function turnConceptTag(flop: readonly Card[], turn: Card): TurnConceptTag {
  const tags: string[] = [...classifyTurn(flop, turn).tags];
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
