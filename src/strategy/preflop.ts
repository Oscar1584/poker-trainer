import equityTable from '../../content/ranges/30bb/preflop-equity.json';
import contentVersionFile from '../../content/version.json';
import { RANKS } from '../core/cards';
import { ALL_CLASSES, classComboCount, handClassOf } from '../core/hands';
import { type BbAction, type BbEntry, type RfiEntry, type RfiSeat, RFI_SEATS, bbDefence, rfiChart } from '../core/rangedata';
import { legalActions } from './actions';
import { configFor, round2, SEAT_ORDER } from './game';
import { finalizeActions } from './grade';
import type { ActionEval, ActionId, Confidence, NodeId, RangeDisplay, Seat, Spot, StrategyResult } from './types';

/*
 * Preflop answers come from the 30bb charts (content/ranges/30bb). The charts are the authority:
 * the chart action is always the best action, every other accepted action is acceptable and
 * everything else is a mistake.
 *
 * The EVs are a rough model forced to agree with the chart, so EV losses have sensible sizes:
 * - Open (RFI): a score from the hand's all-in equity vs the BB defending range plus a playability
 *   term, mapped linearly per seat so the chart edge sits at 0 and AA at about +2.75bb.
 * - BB call: equity x realisation x final pot - price, with the realisation base calibrated per
 *   opener so the chart's call/fold edge sits at 0, plus a small implied-odds term for big hands.
 * - BB jam / 3-bet to 8bb: fold equity plus equity when called vs the opener's continuing range
 *   (precomputed in preflop-equity.json).
 * Then the chart is enforced: other accepted actions lose 0.02-0.09bb, non-accepted actions lose
 * at least 0.2bb, and large raw gaps are compressed (soft caps) so the estimates stay plausible.
 */

export type PreflopNode = Extract<NodeId, 'pf_rfi' | 'pf_bb_vs_open'>;

/** Chart action -> action id used by legalActions(). */
const BB_ID: Record<BbAction, ActionId> = { allin: 'allin', raise: 'raise:3bet', call: 'call', fold: 'fold' };
const RFI_ID: Record<'raise' | 'fold', ActionId> = { raise: 'raise:open', fold: 'fold' };

/** Model constants (bb unless noted). */
export const PREFLOP_MODEL = {
  /** Calibrated EV of opening AA. */
  aaOpenEv: 2.75,
  /** Accepted alternatives lose between these amounts. */
  acceptedLossMin: 0.02,
  acceptedLossMax: 0.09,
  /** Non-accepted actions lose at least this much. */
  mistakeLossMin: 0.2,
  /** Soft caps: losses vs non-fold alternatives and the best action's own EV. */
  lossSoftCap: 3,
  evSoftCap: 10,
  /** Clamp for the EV of opening a hand the chart folds. */
  foldOpenEvFloor: -1,
  /** Realisation for a 3-bet pot that is not all-in (SPR about 1.3). */
  realisation3betPot: 0.7,
  /** Implied odds for big hands when flatting: (eq - 0.5) x this x effective stack. */
  impliedFactor: 0.25,
  /** RFI confidence: |EV(open)| at least this far from 0 (and not next to the edge) is clear. */
  clearOpenEv: 0.5,
} as const;

interface BbTable {
  eq: number[];
  jamFold: number[];
  eqVsJamCall: number[];
  threeBetFold: number[];
  eqVs3betCont: number[];
}
interface EquityFile {
  classes: string[];
  rfi: Record<string, number[]>;
  bb: Record<string, BbTable>;
  params: { jamCallPrice: number; threeBetContinue: number };
  rangesHash: { rfi: number; bb: number };
}
const TABLE = equityTable as unknown as EquityFile;
const CLASS_INDEX = new Map(ALL_CLASSES.map((c, i) => [c, i]));
if (TABLE.classes.length !== ALL_CLASSES.length || TABLE.classes.some((c, i) => c !== ALL_CLASSES[i]))
  throw new Error('preflop-equity.json: class order does not match the hand grid');

const tableIdx = (hand: string): number => {
  const i = CLASS_INDEX.get(hand);
  if (i === undefined) throw new Error(`Unknown hand class ${hand}`);
  return i;
};

// ---------------------------------------------------------------------------------------------
// Hand shape helpers

export interface HandShape {
  hi: number; // rank 0..12
  lo: number;
  pair: boolean;
  suited: boolean;
  gap: number; // ranks between the two cards (0 = connector); -1 for pairs
}
export function handShape(hand: string): HandShape {
  const hi = RANKS.indexOf(hand[0]);
  const lo = RANKS.indexOf(hand[1]);
  const pair = hi === lo;
  return { hi, lo, pair, suited: hand[2] === 's', gap: pair ? -1 : hi - lo - 1 };
}

const RANK_WORDS = ['two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'jack', 'queen', 'king', 'ace'];
const rankWord = (r: number): string => RANK_WORDS[r];
const plural = (w: string): string => (w === 'six' ? 'sixes' : `${w}s`);

/** RFI playability bonus added to the equity score. */
function rfiPlayability(s: HandShape): number {
  let p = 0;
  if (s.pair) p += 0.01;
  if (s.suited) p += 0.025;
  if (!s.pair && s.gap === 0) p += 0.012;
  else if (!s.pair && s.gap === 1) p += 0.006;
  else if (!s.pair && s.gap === 2) p += 0.002;
  if (s.hi === 12 && !s.pair) p += 0.005; // ace blocker
  if (!s.pair && !s.suited && s.gap >= 3 && s.hi <= 10) p -= 0.01;
  return p;
}

/** BB realisation adjustment (added to the calibrated base) for playability out of position. */
function bbPlayability(s: HandShape): number {
  let p = 0;
  if (s.suited) p += 0.07;
  if (s.pair) p += 0.03;
  if (!s.pair && s.gap === 0) p += 0.03;
  else if (!s.pair && s.gap === 1) p += 0.015;
  if (!s.pair && s.lo >= 8) p += 0.03; // both cards ten or higher
  if (!s.pair && !s.suited && s.gap >= 3 && s.lo < 8) p -= 0.04;
  return p;
}

const softCap = (x: number, cap: number): number => (x <= 0 ? 0 : cap * Math.tanh(x / cap));
const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));
const r4 = (x: number): number => Math.round(x * 10000) / 10000;

// ---------------------------------------------------------------------------------------------
// Calibration (per seat / opener, from the charts; computed once)

interface RfiCalib {
  t: number;
  k: number;
}
const rfiCalibCache = new Map<RfiSeat, RfiCalib>();
const rfiScore = (seat: RfiSeat, hand: string): number => TABLE.rfi[seat][tableIdx(hand)] + rfiPlayability(handShape(hand));

/** Threshold that best separates the chart's raises from its folds (by combos), ignoring borderline hands. */
function rfiCalib(seat: RfiSeat): RfiCalib {
  let c = rfiCalibCache.get(seat);
  if (c) return c;
  const chart = rfiChart(seat);
  const pts: { s: number; y: number; w: number }[] = [];
  for (const hand of ALL_CLASSES) {
    const e = chart.get(hand)!;
    if (e.accepted.length > 1) continue;
    pts.push({ s: rfiScore(seat, hand), y: e.action === 'raise' ? 1 : 0, w: classComboCount(hand) });
  }
  pts.sort((a, b) => a.s - b.s);
  // errors(t between i-1 and i) = raises below + folds at/above
  let raisesBelow = 0;
  let foldsAbove = pts.reduce((a, p) => a + (p.y === 0 ? p.w : 0), 0);
  let best = Infinity;
  let bestLo = 0;
  let bestHi = 0;
  for (let i = 0; i <= pts.length; i++) {
    const err = raisesBelow + foldsAbove;
    const lo = i > 0 ? pts[i - 1].s : pts[0].s - 0.01;
    const hi = i < pts.length ? pts[i].s : pts[pts.length - 1].s + 0.01;
    if (err < best - 1e-9) {
      best = err;
      bestLo = lo;
      bestHi = hi;
    }
    if (i < pts.length) {
      if (pts[i].y === 1) raisesBelow += pts[i].w;
      else foldsAbove -= pts[i].w;
    }
  }
  const t = (bestLo + bestHi) / 2;
  const k = PREFLOP_MODEL.aaOpenEv / (rfiScore(seat, 'AA') - t);
  c = { t, k };
  rfiCalibCache.set(seat, c);
  return c;
}

const bbCalibCache = new Map<RfiSeat, number>();
/** Realisation base for the BB vs this opener: best call/fold separation of the chart. */
function bbRealisationBase(opener: RfiSeat): number {
  let r0 = bbCalibCache.get(opener);
  if (r0 !== undefined) return r0;
  const chart = bbDefence(opener);
  const pts: { eq: number; p: number; defend: boolean; w: number }[] = [];
  for (const hand of ALL_CLASSES) {
    const e = chart.get(hand)!;
    const foldAcc = e.accepted.includes('fold');
    const defendAcc = e.accepted.some((a) => a !== 'fold');
    if (foldAcc && defendAcc) continue; // borderline
    pts.push({ eq: TABLE.bb[opener].eq[tableIdx(hand)], p: bbPlayability(handShape(hand)), defend: defendAcc, w: classComboCount(hand) });
  }
  let best = Infinity;
  let sumBest = 0;
  let nBest = 0;
  for (let r = 0.4; r <= 1.2001; r += 0.005) {
    let err = 0;
    for (const q of pts) {
      const ev = q.eq * clamp(r + q.p, 0.3, 1.3) * 5.9 - 1.2;
      if (ev > 0 !== q.defend) err += q.w;
    }
    if (err < best - 1e-9) {
      best = err;
      sumBest = r;
      nBest = 1;
    } else if (Math.abs(err - best) <= 1e-9) {
      sumBest += r;
      nBest++;
    }
  }
  r0 = sumBest / nBest;
  bbCalibCache.set(opener, r0);
  return r0;
}

// ---------------------------------------------------------------------------------------------
// Per-hand evaluation

export interface PreflopEval {
  node: PreflopNode;
  /** Hero seat for RFI, opener for BB defence. */
  seat: RfiSeat;
  hand: string;
  /** Action ids in legal order, with EVs (bb, fold = 0) and displayed chart frequencies. */
  evs: Record<ActionId, number>;
  freqs: Record<ActionId, number>;
  /** Unmodified chart frequencies. */
  chartFreqs: Record<ActionId, number>;
  accepted: ActionId[];
  bestId: ActionId;
  /** EV of the best action minus the second best (bb). */
  gap: number;
  confidence: Confidence;
  /** Raw model numbers quoted by explanations. */
  model: Record<string, number>;
  /** Range-edge description for the explanation. */
  edge: EdgeInfo;
  note: string;
  verified: boolean;
}

export interface EdgeInfo {
  /** Family label, e.g. "suited kings", "pairs", "suited connectors". */
  family: string;
  /** Lowest family member the chart plays (raise for RFI, defends for BB), '' if none. */
  lowest: string;
  /** Family member just below the hand ('' if none). */
  below: string;
  /** True if a neighbour in the family has a different chart answer. */
  atEdge: boolean;
  /** Family steps to the nearest member with a different chart answer (99 if none). */
  steps: number;
}

const BB_IDS: ActionId[] = ['fold', 'call', 'raise:3bet', 'allin'];

/** Members of the hand's family, strongest first. */
function family(hand: string): { label: string; members: string[] } {
  const s = handShape(hand);
  if (s.pair) return { label: 'pairs', members: [...RANKS].reverse().map((r) => r + r) };
  if (s.suited && s.hi <= 9 && s.gap <= 1) {
    const g = s.gap;
    const members: string[] = [];
    for (let hi = 11; hi - g - 1 >= 0; hi--) members.push(`${RANKS[hi]}${RANKS[hi - g - 1]}s`);
    return { label: g === 0 ? 'suited connectors' : 'suited one-gappers', members };
  }
  const kind = s.suited ? 's' : 'o';
  const members: string[] = [];
  for (let lo = s.hi - 1; lo >= 0; lo--) members.push(`${RANKS[s.hi]}${RANKS[lo]}${kind}`);
  return { label: `${s.suited ? 'suited' : 'offsuit'} ${plural(rankWord(s.hi))}`, members };
}

function edgeInfo(hand: string, plays: (h: string) => boolean, answer: (h: string) => string): EdgeInfo {
  const f = family(hand);
  let lowest = '';
  for (const m of f.members) if (plays(m)) lowest = m;
  const i = f.members.indexOf(hand);
  const below = i >= 0 && i + 1 < f.members.length ? f.members[i + 1] : '';
  const above = i > 0 ? f.members[i - 1] : '';
  const mine = answer(hand);
  const atEdge = (below !== '' && answer(below) !== mine) || (above !== '' && answer(above) !== mine);
  let steps = 99;
  if (i >= 0) for (let j = 0; j < f.members.length; j++) if (j !== i && answer(f.members[j]) !== mine) steps = Math.min(steps, Math.abs(j - i));
  return { family: f.label, lowest, below, atEdge, steps };
}

const rfiAnswer = (e: RfiEntry): string => e.accepted.join('|');
const bbAnswer = (e: BbEntry): string => e.accepted.join('|');

/** Enforce the chart on raw EVs. Fold is anchored at 0. Returns final EVs by action id. */
function enforceChart(ids: ActionId[], raw: Record<ActionId, number>, bestId: ActionId, accepted: ActionId[]): Record<ActionId, number> {
  const M = PREFLOP_MODEL;
  const out: Record<ActionId, number> = {};
  const accLoss = (rawLoss: number) => M.acceptedLossMin + (M.acceptedLossMax - M.acceptedLossMin) * Math.tanh(Math.max(0, rawLoss) / 0.5);
  const misLoss = (rawLoss: number) => Math.max(M.mistakeLossMin, softCap(rawLoss, M.lossSoftCap));
  let best: number;
  if (bestId === 'fold') best = 0;
  else if (accepted.includes('fold')) best = accLoss(raw[bestId]); // fold loses best - 0 = best
  else best = Math.max(M.mistakeLossMin, softCap(raw[bestId], M.evSoftCap));
  out[bestId] = best;
  for (const id of ids) {
    if (id === bestId) continue;
    if (id === 'fold') {
      out[id] = 0;
      continue;
    }
    const rawLoss = raw[bestId] - raw[id];
    const loss = accepted.includes(id) ? accLoss(rawLoss) : misLoss(rawLoss);
    out[id] = best - loss;
  }
  for (const id of ids) out[id] = r4(out[id]);
  return out;
}

const rfiEvalCache = new Map<string, PreflopEval>();
const bbEvalCache = new Map<string, PreflopEval>();

/** Opening decision for `hand` from `seat`. */
export function evaluateRfi(seat: RfiSeat, hand: string): PreflopEval {
  const key = `${seat}|${hand}`;
  const hit = rfiEvalCache.get(key);
  if (hit) return hit;
  const chart = rfiChart(seat);
  const e = chart.get(hand);
  if (!e) throw new Error(`No RFI entry for ${seat} ${hand}`);
  const { t, k } = rfiCalib(seat);
  const score = rfiScore(seat, hand);
  const rawOpen = k * (score - t);
  const M = PREFLOP_MODEL;
  const bestId = RFI_ID[e.action];
  const accepted = e.accepted.map((a) => RFI_ID[a]);
  const borderline = accepted.length > 1;
  let open: number;
  if (e.action === 'raise') open = borderline ? clamp(rawOpen, M.acceptedLossMin, M.acceptedLossMax) : clamp(rawOpen, M.mistakeLossMin, M.evSoftCap);
  else open = borderline ? clamp(rawOpen, -M.acceptedLossMax, -M.acceptedLossMin) : clamp(rawOpen, M.foldOpenEvFloor, -M.mistakeLossMin);
  const evs: Record<ActionId, number> = { fold: 0, 'raise:open': r4(open) };

  // Displayed frequencies: never contradict the chart action.
  let raiseF: number;
  if (!borderline) raiseF = e.action === 'raise' ? 1 : 0;
  else {
    const mix = e.mixRaise > 0 && e.mixRaise < 1 ? e.mixRaise : 0.5;
    raiseF = e.action === 'raise' ? Math.max(0.5, mix) : Math.min(0.5, mix);
  }
  const freqs = { fold: r4(1 - raiseF), 'raise:open': r4(raiseF) };
  const chartFreqs = { fold: r4(1 - e.mixRaise), 'raise:open': r4(e.mixRaise) };
  const edge = edgeInfo(hand, (h) => chart.get(h)!.action === 'raise', (h) => rfiAnswer(chart.get(h)!));
  const gap = Math.abs(evs['raise:open']);
  let confidence: Confidence;
  if (borderline) confidence = 'close';
  else if (edge.steps >= 3 && gap >= M.clearOpenEv) confidence = 'clear';
  else confidence = 'standard';
  const res: PreflopEval = {
    node: 'pf_rfi',
    seat,
    hand,
    evs,
    freqs,
    chartFreqs,
    accepted,
    bestId,
    gap: r4(gap),
    confidence,
    model: { eqVsDefend: TABLE.rfi[seat][tableIdx(hand)], score, threshold: t, rawOpen },
    edge,
    note: e.note,
    verified: true,
  };
  rfiEvalCache.set(key, res);
  return res;
}

/** BB decision with `hand` facing a 2.2bb open from `opener`. */
export function evaluateBb(opener: RfiSeat, hand: string): PreflopEval {
  const key = `${opener}|${hand}`;
  const hit = bbEvalCache.get(key);
  if (hit) return hit;
  const chart = bbDefence(opener);
  const e = chart.get(hand);
  if (!e) throw new Error(`No BB defence entry vs ${opener} ${hand}`);
  const cfg = configFor(30);
  const M = PREFLOP_MODEL;
  const i = tableIdx(hand);
  const T = TABLE.bb[opener];
  const shape = handShape(hand);

  // Pot geometry at 30bb from the config (BB facing the open).
  const openTo = (cfg.openSize as Record<string, number>)[opener];
  const bbIn = cfg.blinds.bb;
  const pot = round2(cfg.blinds.sb + cfg.blinds.bb + cfg.ante.amount + openTo); // 4.7
  const toCall = round2(openTo - bbIn); // 1.2
  const potAfterCall = round2(pot + toCall); // 5.9
  const bbAllIn = cfg.startingStack - cfg.ante.amount; // 29 on the street
  const effBehind = round2(cfg.startingStack - cfg.ante.amount - openTo); // 26.8 behind after the call
  const jamRisk = round2(bbAllIn - bbIn); // 28
  const jamPot = round2(pot + jamRisk + (bbAllIn - openTo)); // 59.5
  const tb = cfg.bbVsOpen.threeBetTo;
  const tbRisk = round2(tb - bbIn); // 7
  const tbPot = round2(pot + tbRisk + (tb - openTo)); // 17.5 if called

  const eq = T.eq[i];
  const R = clamp(bbRealisationBase(opener) + bbPlayability(shape), 0.3, 1.3);
  const implied = Math.max(0, eq - 0.5) * M.impliedFactor * effBehind;
  const rawCall = eq * R * potAfterCall - toCall + implied;
  const fj = T.jamFold[i];
  const eqj = T.eqVsJamCall[i];
  const rawJam = fj * pot + (1 - fj) * (eqj * jamPot - jamRisk);
  const f3 = T.threeBetFold[i];
  const eq3 = T.eqVs3betCont[i];
  const whenContinued = Math.max(eq3 * jamPot - jamRisk, eq3 * M.realisation3betPot * tbPot - tbRisk);
  const raw3 = f3 * pot + (1 - f3) * whenContinued;
  const raw: Record<ActionId, number> = { fold: 0, call: rawCall, 'raise:3bet': raw3, allin: rawJam };

  const bestId = BB_ID[e.action];
  const accepted = e.accepted.map((a) => BB_ID[a]);
  const evs = enforceChart(BB_IDS, raw, bestId, accepted);

  const chartFreqs: Record<ActionId, number> = {};
  for (const a of ['allin', 'raise', 'call', 'fold'] as BbAction[]) chartFreqs[BB_ID[a]] = e.freqs[a];
  // Display: chart frequencies; in a near tie the chart action is shown with the larger share.
  const freqs: Record<ActionId, number> = { ...chartFreqs };
  let topOther: ActionId | null = null;
  for (const id of BB_IDS) if (id !== bestId && (topOther === null || freqs[id] > freqs[topOther])) topOther = id;
  if (topOther && freqs[topOther] > freqs[bestId]) [freqs[topOther], freqs[bestId]] = [freqs[bestId], freqs[topOther]];

  const sorted = Object.values(evs).sort((a, b) => b - a);
  const gap = sorted[0] - sorted[1];
  const edge = edgeInfo(hand, (h) => chart.get(h)!.action !== 'fold', (h) => bbAnswer(chart.get(h)!));
  // Unverified ranges: never better than 'standard'; mixed hands (several accepted answers) are close.
  const confidence: Confidence = accepted.length > 1 ? 'close' : 'standard';
  const res: PreflopEval = {
    node: 'pf_bb_vs_open',
    seat: opener,
    hand,
    evs,
    freqs,
    chartFreqs,
    accepted,
    bestId,
    gap: r4(gap),
    confidence,
    model: {
      eq,
      realisation: R,
      implied,
      rawCall,
      rawJam,
      raw3bet: raw3,
      jamFold: fj,
      eqVsJamCall: eqj,
      threeBetFold: f3,
      eqVs3betCont: eq3,
      pot,
      toCall,
      potAfterCall,
      potOdds: toCall / potAfterCall,
      jamRisk,
      jamPot,
      threeBetTo: tb,
      threeBetPot: tbPot,
      sprAfter3bet: (cfg.startingStack - cfg.ante.amount - tb) / tbPot,
      effBehind,
    },
    edge,
    note: e.note,
    verified: e.verified,
  };
  bbEvalCache.set(key, res);
  return res;
}

export function evaluatePreflop(node: PreflopNode, seat: RfiSeat, hand: string): PreflopEval {
  return node === 'pf_rfi' ? evaluateRfi(seat, hand) : evaluateBb(seat, hand);
}

/**
 * How instructive a hand is at this node (relative weight for spot generation): high near the
 * chart edge and for mixed hands, low for trivial hands like AA or 72o.
 */
export function preflopInstructiveWeight(node: PreflopNode, seat: RfiSeat, hand: string): number {
  const ev = evaluatePreflop(node, seat, hand);
  let w = 0.25 + 3 * Math.exp(-ev.gap / 0.4);
  if (ev.accepted.length > 1) w *= 1.5;
  if (ev.edge.atEdge) w *= 1.3;
  return w;
}

// ---------------------------------------------------------------------------------------------
// Range facts

/** Share of all 1326 combos in a per-class weight function. */
function rangeShare(weight: (hand: string) => number): number {
  let s = 0;
  for (const h of ALL_CLASSES) s += weight(h) * classComboCount(h);
  return s / 1326;
}

const widthCache = new Map<string, number>();
/** Share of hands the seat opens (borderline hands count half). */
export function openWidth(seat: RfiSeat): number {
  const k = `rfi|${seat}`;
  let w = widthCache.get(k);
  if (w === undefined) {
    const chart = rfiChart(seat);
    w = rangeShare((h) => {
      const e = chart.get(h)!;
      return e.accepted.length > 1 ? 0.5 : e.action === 'raise' ? 1 : 0;
    });
    widthCache.set(k, w);
  }
  return w;
}
/** Players still to act behind a seat that opens. */
export const playersBehind = (seat: Seat): number => SEAT_ORDER.length - 1 - SEAT_ORDER.indexOf(seat);

function isRfiSeat(s: Seat): s is RfiSeat {
  return (RFI_SEATS as readonly string[]).includes(s);
}

const displayCache = new Map<string, RangeDisplay>();
function rfiDisplay(seat: RfiSeat): RangeDisplay {
  const hit = displayCache.get(`rfi|${seat}`);
  if (hit) return hit;
  const chart = rfiChart(seat);
  const classes: RangeDisplay['classes'] = {};
  for (const h of ALL_CLASSES) {
    const ev = evaluateRfi(seat, h);
    classes[h] = { weight: chart.get(h)!.action === 'raise' || ev.accepted.length > 1 ? 1 : 0, actions: { ...ev.freqs } };
  }
  const d = { label: `${seat} opening range (30bb)`, classes };
  displayCache.set(`rfi|${seat}`, d);
  return d;
}
function bbDisplay(opener: RfiSeat): RangeDisplay {
  const hit = displayCache.get(`bb|${opener}`);
  if (hit) return hit;
  const chart = bbDefence(opener);
  const classes: RangeDisplay['classes'] = {};
  for (const h of ALL_CLASSES) {
    const e = chart.get(h)!;
    const actions: Record<ActionId, number> = {};
    for (const a of ['allin', 'raise', 'call', 'fold'] as BbAction[]) if (e.freqs[a] > 0) actions[BB_ID[a]] = e.freqs[a];
    classes[h] = { weight: 1 - e.freqs.fold, actions };
  }
  const d = { label: `BB defence vs ${opener}${[...chart.values()].every(e => e.verified) ? '' : ' (unverified)'}`, classes };
  displayCache.set(`bb|${opener}`, d);
  return d;
}

// ---------------------------------------------------------------------------------------------
// StrategyResult

function heroHand(spot: Spot): string {
  return handClassOf(spot.heroCards[0], spot.heroCards[1]);
}

/** Preflop answer for a spot, from the chart (source 'chart'). */
export function preflopStrategy(spot: Spot): StrategyResult {
  if (spot.node !== 'pf_rfi' && spot.node !== 'pf_bb_vs_open') throw new Error(`Not a preflop node: ${spot.node}`);
  const seat = spot.node === 'pf_rfi' ? spot.hero : spot.opener;
  if (!isRfiSeat(seat)) throw new Error(`No 30bb chart for ${seat}`);
  if (spot.depth !== 30) throw new Error(`No preflop charts for ${spot.depth}bb`);
  const hand = heroHand(spot);
  const ev = evaluatePreflop(spot.node, seat, hand);
  const legal = legalActions(spot);
  const actions: ActionEval[] = legal.map((l) => {
    if (!(l.id in ev.evs)) throw new Error(`Chart has no value for ${l.id}`);
    return { id: l.id, action: l.action, label: l.label, ev: ev.evs[l.id], freq: ev.freqs[l.id] ?? 0 };
  });
  const fin = finalizeActions(actions);
  if (fin.bestId !== ev.bestId) throw new Error(`Preflop EV order disagrees with the chart for ${seat} ${hand}`);
  const isRfi = spot.node === 'pf_rfi';
  const facts: StrategyResult['facts'] = {
    accepted: ev.accepted,
    hand,
    verified: ev.verified,
    heroEquity: isRfi ? ev.model.eqVsDefend : ev.model.eq,
    edge: ev.edge,
    model: ev.model,
  };
  if (!isRfi) facts.potOdds = ev.model.potOdds;
  return {
    spotId: spot.id,
    node: spot.node,
    actions: fin.actions,
    bestId: fin.bestId,
    confidence: ev.confidence,
    facts,
    source: 'chart',
    contentVersion: contentVersionFile.contentVersion,
    display: isRfi ? { hero: rfiDisplay(seat) } : { hero: bbDisplay(seat), villain: rfiDisplay(seat) },
  };
}

// ---------------------------------------------------------------------------------------------

/** An action in a few words: "fold", "3-bet to 8bb", "jam". */
export function actionWord(id: ActionId): string {
  switch (id) {
    case 'fold':
      return 'fold';
    case 'call':
      return 'call';
    case 'raise:3bet':
      return '3-bet to ' + configFor(30).bbVsOpen.threeBetTo + 'bb';
    case 'allin':
      return 'jam';
    case 'raise:open':
      return 'open';
    default:
      return id;
  }
}
