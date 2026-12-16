import type { LegalAction } from '../strategy/actions';
import type { ActionId, GradeResult, Module, Seat, Spot, StrategyResult } from '../strategy/types';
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
  lengthMinutes?: number; // soft time limit (30/45)
  maxSpots?: number; // hard spot limit
  newPerDay: number; // new concepts per day (soft; the user can continue past it)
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
  /** Full-hand mode: id of the hand and which decision of it this is (1-based). */
  fullHand?: { id: string; step: number };
  /** Position in the session queue, for the header. */
  index: number;
}

export interface Explanation {
  headline: string; // e.g. "Best: bet 33%. You checked: acceptable (−0.04bb)."
  short: string[]; // 2–4 bullets shown first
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
