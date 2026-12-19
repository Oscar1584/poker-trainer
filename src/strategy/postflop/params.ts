import paramsJson from '../../../content/strategy/params.json';
import type { HandGroup } from '../types';

/** Postflop model parameters (content/strategy/params.json). */
export interface UncertainRule {
  node?: string;
  boardType?: string;
  opener?: string;
  /** For flop_ip_vs_xr: 'raise' or 'allin' (what the raiser is facing). */
  facing?: string;
  /** Only for these hero hand groups. */
  groups?: string[];
  /** Turn spots only: the flop line ('x' or the raiser's flop bet id, called). */
  flopLine?: string;
  /** Turn spots only: the turn concept tag (see turnConceptTag). */
  turnTag?: string;
  why: string;
}

export interface PostflopParams {
  version: number;
  passes: number;
  /** Weight of pass k in the running averages is k^averagingPower (0 = plain average). */
  averagingPower?: number;
  /** Width of the smoothed answers inside the passes, as a multiple of the grading mix band (default 1). */
  passSmoothing?: number;
  bucketsPerSide: number;
  realisation: {
    sprFull: number;
    /** How strongly a low SPR pulls R towards 1, per hand group (0 = no pull, 1 = full; default 1). */
    sprPull?: Partial<Record<HandGroup, number>>;
    ip: Record<HandGroup, number>;
    oop: Record<HandGroup, number>;
    ipCheckBack: number;
    /** R = 1 in a pot where a player is all-in (no later betting), for every hand group (default off). */
    allInFull?: boolean;
    /** Scales R for the BB's hands when the raiser checks behind (the BB's value of checking the turn after a flop check-check; default 1). */
    oopCheckBack?: number;
    calledBetIp: number;
    calledBetOop: number;
    raisedPot: number;
    backdoorBonus: number;
    weakDrawBonus: number;
    /**
     * Pots whose realisation is split relatively (zero-sum) instead of each side's equity x R on
     * its own: called = a called bet, raised = a called check-raise. With the split, one player's
     * realisation discount goes to the other player instead of leaving the pot (default off).
     */
    relative?: { called?: boolean; raised?: boolean };
  };
  groups: {
    drawMinOuts: number;
    valuePct: number;
    valueMinEq: number;
    mediumPct: number;
    mediumMinEq: number;
    /** Only for board_plays on five-card boards. A pair is always at least weak. */
    weakMinEq: number;
    /**
     * Optional absolute floors: a made hand (a pair or better) with at least this equity against the
     * other range is value / medium whatever its percentile in its own range. Used on the turn, where
     * ranges are narrow and many near-equal hands would otherwise be split across groups.
     */
    valueAbsEq?: number;
    mediumAbsEq?: number;
  };
  nutFraction: number;
  prior: {
    base: number;
    perRangeEquityPoint: number;
    perNutPoint: number;
    staticBonus: number;
    min: number;
    max: number;
    largeBase: number;
    largePerNutPoint: number;
    dynamicLarge: number;
    smallBase: number;
    smallPerRangeEquityPoint: number;
    staticSmall: number;
  };
  /**
   * Overrides for turn solves, merged over the values above, so turn tuning never moves the flop.
   * Also turn-only settings: `minLineShare` (below this share of a side's flop range taking the flop
   * line, the entering range falls back to the averaged flop model; see turn.ts).
   */
  turn?: DeepPartial<Omit<PostflopParams, 'turn' | 'version'>> & { minLineShare?: number };
  confidence: {
    oscillation: number;
    baselineDeviation: number;
    /** A node whose arriving opponent action is taken by less than this share of the opponent's range is uncertain. */
    rareLine: number;
    uncertain: UncertainRule[];
  };
}

export const DEFAULT_PARAMS: PostflopParams = paramsJson as unknown as PostflopParams;

const turnCache = new WeakMap<PostflopParams, PostflopParams>();

/** Parameters for turn solves: the `turn` overrides merged over the rest. */
export function turnParams(p: PostflopParams): PostflopParams {
  let t = turnCache.get(p);
  if (!t) {
    t = (p.turn ? merge(p, p.turn) : p) as PostflopParams;
    turnCache.set(p, t);
  }
  return t;
}

/** Deep merge of a partial override into the defaults (used by tuning scripts and tests). */
export function withParams(over: DeepPartial<PostflopParams>): PostflopParams {
  return merge(DEFAULT_PARAMS, over) as PostflopParams;
}

export type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? (T[K] extends unknown[] ? T[K] : DeepPartial<T[K]>) : T[K] };

function merge(a: unknown, b: unknown): unknown {
  if (b === undefined) return a;
  if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    const out: Record<string, unknown> = { ...(a as Record<string, unknown>) };
    for (const [k, v] of Object.entries(b as Record<string, unknown>)) out[k] = merge((a as Record<string, unknown>)[k], v);
    return out;
  }
  return b;
}
