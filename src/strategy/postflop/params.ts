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
    calledBetIp: number;
    calledBetOop: number;
    raisedPot: number;
    backdoorBonus: number;
    weakDrawBonus: number;
  };
  groups: {
    drawMinOuts: number;
    valuePct: number;
    valueMinEq: number;
    mediumPct: number;
    mediumMinEq: number;
    weakMinEq: number;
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
  confidence: {
    oscillation: number;
    baselineDeviation: number;
    /** A node whose arriving opponent action is taken by less than this share of the opponent's range is uncertain. */
    rareLine: number;
    uncertain: UncertainRule[];
  };
}

export const DEFAULT_PARAMS: PostflopParams = paramsJson as unknown as PostflopParams;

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
