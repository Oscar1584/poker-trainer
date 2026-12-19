import type { Card } from '../core/cards';
import type { LegalAction } from '../strategy/actions';
import type { ActionId, Grade, GradeResult, Module, NodeId, Seat, Spot, StrategyResult } from '../strategy/types';
import type { TableView } from '../ui/components/Table';

export type Mode = 'practice' | 'rated';
export type Style = 'guided' | 'quick';
export type Variant = 'new' | 'review' | 'relearn_exact' | 'rated';

export interface SessionOptions {
  mode: Mode;
  style: Style;
  /** Modules to draw from; 'hand' = full-hand mode (preflop -> flop -> turn). */
  modules: Module[];
  positions?: Seat[]; // hero seats to include (filter)
  boardTypes?: string[]; // board type ids to include (filter)
  lengthMinutes?: number; // optional time limit (the app sets none: sessions run until the player stops)
  maxSpots?: number; // optional spot limit (the app sets none)
  /** Optional cap on new concepts per day (soft). Unset: no cap, and practice never runs dry. */
  newPerDay?: number;
}

/** A question asked before acting in guided mode. */
export interface GuidedQuestion {
  id: string; // e.g. "range_adv", "nut_adv", "hand_wants"
  prompt: string;
  options: { id: string; label: string }[];
  correctId: string;
  explain: string; // one or two sentences shown after answering
}

export interface SpotContext {
  module: Module;
  matchup: string; // e.g. "BTN vs BB"
  heroRole: 'raiser' | 'defender';
  boardType?: string; // id
  boardTypeName?: string;
  turnTag?: string;
  turnTagName?: string;
  conceptKey: string;
  conceptName: string; // human readable, e.g. "BTN c-bet · Ace-high, dry · strong value"
}

export interface PresentedSpot {
  spot: Spot;
  legal: LegalAction[];
  variant: Variant;
  context: SpotContext;
  table: TableView;
  /** Lines describing the action so far, e.g. ["Folds to BTN, opens 2.2", "BB calls", "Flop: BB checks"]. */
  historyText: string[];
  guided: GuidedQuestion[]; // empty in quick mode
  /** Full-hand mode: id of the hand and which decision of it this is (1-based); `number` = hand number in the session. */
  fullHand?: { id: string; step: number; number?: number };
  /** Position in the session queue, for the header. */
  index: number;
}

export interface Explanation {
  headline: string; // e.g. "Best: bet 33%. You checked: acceptable (−0.04bb)."
  short: string[]; // 2–4 bullets shown first (or paragraphs when prose is set)
  /** One rule to take to the table, shown under the main text. */
  rule?: string;
  /** short holds paragraphs of prose rather than bullets. */
  prose?: boolean;
  detail: string[]; // more detail
  yourChoice: string; // why the chosen action was better/worse
  caveats: string[]; // e.g. "Estimate (model v1)", "BB range unverified"
}

export interface Feedback {
  presented: PresentedSpot;
  grade: GradeResult;
  result: StrategyResult;
  explanation: Explanation;
  ratingBefore?: number;
  ratingAfter?: number;
  /** Guided answers: question id -> chosen option id. */
  guidedAnswers?: Record<string, string>;
  /** Full-hand mode: whether the hand continues on the hero's line or on the best line. */
  continuation?: 'yours' | 'best' | 'ended';
  /** Full-hand mode: the action the hand went on with, and the end of the hand when it is over. */
  hand?: HandFeedback;
}

/** Full-hand mode: what happened to the hand after a graded decision. */
export interface HandFeedback {
  id: string;
  /** Hand number in the session (1-based). */
  number: number;
  /** The action applied to the hand: the hero's own ('yours') or, after a mistake, the best one. */
  applied: { id: ActionId; label: string; by: 'yours' | 'best' };
  /** Set when the hand is over after this decision (whoever ended it). */
  end?: HandEnd;
}

export interface HandEnd {
  reason: 'hero_fold' | 'villain_fold' | 'threebet' | 'preflop_allin' | 'allin' | 'xr_called' | 'turn_closed' | 'unsupported';
  /** One sentence on why the hand stops here. */
  message: string;
  villain: Seat;
  villainCards: [Card, Card];
  /** Final table: the board so far and the villain's cards face up. */
  table: TableView;
  /** The whole line in plain English. */
  lines: string[];
  /** Decisions the trainer played for the hero (not graded). */
  notes: string[];
  /** The graded decisions of the hand, in order. */
  decisions: HandDecisionRow[];
  /** bb lost in this hand (sum of the decisions' EV loss). */
  evLoss: number;
}

export interface HandDecisionRow {
  step: number;
  node: NodeId;
  conceptName: string;
  chosen: string; // label of the chosen action
  best: string; // label of the best action
  grade: Grade;
  evLoss: number;
  /** The line went on with the hero's action ('yours') or the best one ('best'). */
  by: 'yours' | 'best';
}

export interface SessionSummary {
  sessionId: string;
  startedAt: number;
  endedAt?: number;
  decisions: number;
  best: number;
  acceptable: number;
  mistakes: number;
  evLoss: number; // total bb lost (weighted decisions only)
  evLossPer100: number;
  ratingStart?: number;
  ratingEnd?: number;
  topLeaks: { conceptKey: string; conceptName: string; evLoss: number; count: number }[];
  flagged: number;
  dueTomorrow: number;
  newIntroduced: number;
  /** Full-hand mode: hands dealt in the session. */
  hands?: number;
}

export interface SessionController {
  readonly sessionId: string;
  readonly options: SessionOptions;
  /** Next spot, or null when the session is over (limit reached or nothing to show). */
  next(): Promise<PresentedSpot | null>;
  /** Strategy for the current spot (computed in the background as soon as the spot is shown). */
  strategy(): Promise<StrategyResult>;
  answer(actionId: ActionId, answerMs: number, guidedAnswers?: Record<string, string>): Promise<Feedback>;
  flag(note: string): Promise<void>;
  summary(): SessionSummary;
  end(): Promise<SessionSummary>;
}
