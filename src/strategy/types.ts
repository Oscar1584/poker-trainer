import type { Card } from '../core/cards';

/** Seats at an 8-max table. */
export type Seat = 'UTG' | 'UTG+1' | 'LJ' | 'HJ' | 'CO' | 'BTN' | 'SB' | 'BB';
export type Street = 'preflop' | 'flop' | 'turn' | 'river';
export type Module = 'preflop' | 'flop' | 'turn' | 'hand';

/**
 * Decision nodes. Raiser = the preflop opener (always in position vs the BB in this set-up).
 * New nodes (river, 3-bet pots, multiway) are added here without changing old ones.
 */
export type NodeId =
  | 'pf_rfi' // opener: open or fold
  | 'pf_bb_vs_open' // BB facing an open: fold / call / 3-bet / jam
  | 'flop_cbet' // raiser after BB checks: check / bet sizes / all-in
  | 'flop_bb_vs_cbet' // BB facing a c-bet: fold / call / raise / all-in
  | 'flop_ip_vs_xr' // raiser facing a check-raise: fold / call / all-in
  | 'turn_barrel' // raiser after bet-call on the flop, BB checks: check / bet / all-in
  | 'turn_bb_vs_barrel' // BB facing a turn bet: fold / call / all-in
  | 'turn_delay' // raiser after flop checked through, BB checks again: check / bet / all-in
  | 'turn_bb_probe' // BB first to act on the turn after flop checked through: check / bet
  | 'turn_ip_vs_probe' // raiser facing a turn probe: fold / call / all-in
  | 'turn_ip_vs_xr'; // raiser facing a turn check-raise (usually all-in): fold / call / all-in

/** An action in a spot. Bets/raises carry a size id from the config ("small", "medium", ...)
 * plus the exact amount (total chips put in on this street by the actor after the action). */
export type ActionKind = 'fold' | 'check' | 'call' | 'bet' | 'raise' | 'allin';
export interface Action {
  kind: ActionKind;
  /** Size id for bet/raise ("small" | "medium" | "large" | "3bet" | "open"); undefined otherwise. */
  size?: string;
  /** Total amount the actor has in on this street after the action (bb). Undefined for fold/check. */
  to?: number;
}
/** Stable id for an action, e.g. "check", "bet:small", "raise:3x", "allin". Used for grading and stats. */
export type ActionId = string;

export interface HistoryItem {
  street: Street;
  seat: Seat;
  action: Action;
}

/**
 * A fully specified decision. Everything needed to reproduce the spot, its grade and its
 * explanation is here, so the same spot always gets the same answer for a given content version.
 */
export interface Spot {
  /** Deterministic id: hash of the fields below (not of the content version). */
  id: string;
  node: NodeId;
  depth: number; // effective-depth set-up, e.g. 30
  opener: Seat; // preflop raiser
  defender: Seat; // currently always 'BB'
  hero: Seat;
  heroCards: [Card, Card];
  board: Card[]; // 0, 3 or 4 cards
  history: HistoryItem[];
  /** Pot before the hero acts, and both remaining stacks (bb). Derived from config + history but stored for display. */
  pot: number;
  stacks: Partial<Record<Seat, number>>;
  /** Amount the hero has to call (0 if checked to). */
  toCall: number;
}

export type Grade = 'best' | 'acceptable' | 'mistake';
export type Confidence = 'clear' | 'standard' | 'close' | 'uncertain';

export interface ActionEval {
  id: ActionId;
  action: Action;
  label: string; // e.g. "Bet 33% (2.0bb)"
  /** EV of this action for the hero, in bb, relative to folding now (fold = 0). */
  ev: number;
  /** How often the solver or the chart plays it with this hand (0..1). */
  freq: number;
}

/** Facts about the spot that explanations can cite. All numbers are exact unless named "est". */
export interface SpotFacts {
  rangeEquity?: { hero: number; villain: number }; // range vs range equity (0..1)
  nutShare?: { hero: number; villain: number }; // share of the strongest hands (0..1)
  heroEquity?: number; // hero hand vs villain range (0..1)
  heroHandClass?: string; // e.g. "top pair, weak kicker"
  heroHandGroup?: HandGroup;
  potOdds?: number; // share of the final pot hero must invest to call
  [k: string]: unknown;
}

export type HandGroup = 'value' | 'medium' | 'weak' | 'draw' | 'air';

/** Answer for one spot, from the solver data or the preflop chart. */
export interface StrategyResult {
  spotId: string;
  node: NodeId;
  actions: ActionEval[]; // sorted by EV, best first
  bestId: ActionId;
  confidence: Confidence;
  facts: SpotFacts;
  source: 'chart' | 'solver';
  contentVersion: string;
  /** Data for the hidden-by-default range grids. */
  display?: { hero?: RangeDisplay; villain?: RangeDisplay };
}

/** The acting player's options alone, best first. */
export type SpotActions = Pick<StrategyResult, 'actions' | 'bestId'>;

/** Per hand class view of a range for a 13x13 grid. */
export interface RangeDisplay {
  label: string; // e.g. "BTN range here (after opening and betting small)"
  classes: Record<string, RangeCell>;
}
export interface RangeCell {
  /** Share of the class's combos in this range (0..1), after card removal. */
  weight: number;
  /** Action shares within the class (sum 1), when the range belongs to the player acting. */
  actions?: Record<ActionId, number>;
  /** How the board hits the class: shares of hand groups (sum 1) for postflop spots. */
  hit?: Partial<Record<HandGroup, number>>;
}

export interface GradeResult {
  grade: Grade;
  evLoss: number; // >= 0, bb lost vs the best action
  chosen: ActionId;
  bestId: ActionId;
}
