import type { Card } from '../core/cards';
import type { Range } from '../core/range';
import type { ActionId, HandGroup, HistoryItem, NodeId, Seat } from './types';

/** A postflop decision point: the board and the postflop actions before it (preflop is always open + BB call). */
export interface NodeContextRequest {
  depth: number;
  opener: Seat;
  board: Card[]; // 3 or 4 cards
  node: NodeId;
  postflopHistory: HistoryItem[];
}

/**
 * Who gets to a decision point and what they do there. The spot generator deals hands and bet sizes
 * from it, so a spot like "BB facing a c-bet" uses a size the raiser really uses on that board.
 */
export interface NodeContext {
  heroSeat: Seat;
  /** The acting player's range here (weights per combo, dead cards removed). */
  heroRange: Range;
  villainRange: Range;
  /** How often the whole range takes each action. */
  heroActionFreqs: Record<ActionId, number>;
  /** Hand group per combo index (1326), '' where the weight is 0. */
  heroGroups: (HandGroup | '')[];
}

export type NodeContextFn = (req: NodeContextRequest) => Promise<NodeContext>;
