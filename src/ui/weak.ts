/** Names what the player loses most EV in. Loaded on demand, for the Weak spots mode. */
import { MIN_SPOTS, type WeakPart, weakness } from '../learn/weakness';
import { type ConceptParts, parseConceptKey, TURN_CONCEPT_TAG_NAMES } from '../spots/concepts';
import { loadData } from './data';
import { boardTypeName, handGroupName, heroMatchup, loadBoardTypes } from './names';

export interface WeakSummary {
  /** Spots still to answer before the scores are used. */
  missing: number;
  /** The weakest matchup, board and hand type, when they stand out. */
  names: string[];
}

/** A part has to add this share of the average loss to be worth naming. */
const STANDS_OUT = 0.1;

const NAMED: [WeakPart, (p: ConceptParts) => string][] = [
  ['matchup', (p) => heroMatchup({ node: p.node, position: p.hero, matchup: p.matchup })],
  ['board', (p) => (p.turnTag ? `Turn: ${TURN_CONCEPT_TAG_NAMES[p.turnTag]}` : boardTypeName(p.boardType))],
  ['hand', (p) => handGroupName(p.group)],
];

export async function weakSummary(): Promise<WeakSummary> {
  const [{ state }] = await Promise.all([loadData(), loadBoardTypes()]);
  const scores = weakness(state.decisions);
  const names = NAMED.flatMap(([part, name]) => {
    const worst = scores.weakest(part);
    return worst && worst.extra >= STANDS_OUT * scores.average ? [name(parseConceptKey(worst.example))] : [];
  });
  return { missing: Math.max(0, MIN_SPOTS - scores.spots), names };
}
