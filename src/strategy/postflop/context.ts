import type { Card } from '../../core/cards';
import type { Range } from '../../core/range';
import type { ActionId, HandGroup, HistoryItem, NodeId, Seat } from '../types';

/**
 * What the spot generator needs from the postflop model to deal realistic spots: the ranges that
 * reach a node, and how often each action is taken at the nodes along the way (so a generated
 * "BB facing a c-bet" spot uses a bet size the raiser actually uses on that board).
 */
export interface NodeContextRequest {
  depth: number;
  opener: Seat;
  board: Card[]; // 3 or 4 cards
  node: NodeId;
  /** Postflop actions before the node (preflop is always open + BB call). */
  postflopHistory: HistoryItem[];
}

export interface NodeContext {
  heroSeat: Seat;
  /** The hero's range arriving at the node (weights per combo, dead cards removed). */
  heroRange: Range;
  villainRange: Range;
  /** For the node itself: aggregate frequency of each hero action across the hero's range. */
  heroActionFreqs: Record<ActionId, number>;
  /** Hand group per combo index (1326) for combos in the hero's range ('' where weight 0).
   * Groups follow the model's definition (equity percentile within the range + hand class). */
  heroGroups: (HandGroup | '')[];
}

/** The model functions the spot generator and session use (implemented by the postflop model,
 * run in a worker in the app; tests may pass an in-process implementation or a mock). */
export interface PostflopModelApi {
  nodeContext(req: NodeContextRequest): Promise<NodeContext>;
}
