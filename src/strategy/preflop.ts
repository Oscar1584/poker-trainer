import templates from '../../content/explanations/preflop.json';
import equityTable from '../../content/ranges/30bb/preflop-equity.json';
import contentVersionFile from '../../content/version.json';
import { RANKS } from '../core/cards';
import { ALL_CLASSES, CLASS_COMBOS, classComboCount, handClassOf } from '../core/hands';
import { type BbAction, type BbEntry, type RfiEntry, type RfiSeat, RFI_SEATS, bbDefence, rfiChart } from '../core/rangedata';
import { type Explanation, fill } from './explanation';
import { legalActions } from './actions';
import { configFor, replay, round2, SEAT_ORDER } from './game';
import { finalizeActions } from './grade';
import type { ActionEval, ActionId, Confidence, GradeResult, NodeId, RangeDisplay, Reason, Seat, Spot, StrategyResult } from './types';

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
export const rankWord = (r: number): string => RANK_WORDS[r];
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
/** Overall BB action shares vs an opener (combo weighted chart frequencies). */
export function bbActionShares(opener: RfiSeat): Record<ActionId, number> {
  const chart = bbDefence(opener);
  const out: Record<ActionId, number> = {};
  for (const a of ['allin', 'raise', 'call', 'fold'] as BbAction[]) out[BB_ID[a]] = r4(rangeShare((h) => chart.get(h)!.freqs[a]));
  return out;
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
  const st = replay(configFor(spot.depth), spot.history);
  const reasons = preflopReasons(spot, ev);
  const isRfi = spot.node === 'pf_rfi';
  const facts: StrategyResult['facts'] = {
    accepted: ev.accepted,
    hand,
    chartFreqs: ev.chartFreqs,
    chartNote: ev.note,
    verified: ev.verified,
    rangeWidth: openWidth(seat),
    heroEquity: isRfi ? ev.model.eqVsDefend : ev.model.eq,
    edge: ev.edge,
    model: ev.model,
    potBefore: st.pot,
  };
  if (!isRfi) {
    facts.potOdds = ev.model.potOdds;
    facts.spr = ev.model.effBehind / ev.model.potAfterCall;
  }
  const heroRange = isRfi
    ? { 'raise:open': r4(openWidth(seat)), fold: r4(1 - openWidth(seat)) }
    : bbActionShares(seat);
  return {
    spotId: spot.id,
    node: spot.node,
    actions: fin.actions,
    bestId: fin.bestId,
    confidence: ev.confidence,
    facts,
    reasons,
    source: 'chart',
    contentVersion: contentVersionFile.contentVersion,
    display: isRfi ? { hero: rfiDisplay(seat) } : { hero: bbDisplay(seat), villain: rfiDisplay(seat) },
    aggregates: { heroRange },
  };
}

// ---------------------------------------------------------------------------------------------
// Reasons (machine-readable; rendered by explainPreflop from content/explanations/preflop.json)

const pct = (x: number): number => Math.round(x * 100);
const pct1 = (x: number): number => Math.round(x * 1000) / 10;
const bb1 = (x: number): string => (Math.round(x * 100) / 100).toFixed(2);
/** Signed amount: +0.44, -0.20. */
const signed = (x: number): string => (x < 0 ? '-' : '+') + bb1(Math.abs(x));
/** Plain amount: 28, 4.7, 1.2. */
const num = (x: number): string => String(Math.round(x * 100) / 100);

function preflopReasons(spot: Spot, ev: PreflopEval): Reason[] {
  const out: Reason[] = [];
  const hand = ev.hand;
  const s = handShape(hand);
  const width = pct(openWidth(ev.seat));
  if (ev.node === 'pf_rfi') {
    const seat = ev.seat;
    out.push({ key: 'rfi_range', vars: { seat, width, behind: playersBehind(spot.hero) }, level: 'short' });
    const vars = { hand, seat, family: ev.edge.family, lowest: ev.edge.lowest, below: ev.edge.below, mix: pct(ev.freqs['raise:open']) };
    if (ev.accepted.length > 1) out.push({ key: 'rfi_borderline', vars, level: 'short' });
    else if (ev.bestId === 'raise:open') {
      const key = hand === ev.edge.lowest && ev.edge.below ? 'rfi_last_in' : ev.edge.steps <= 2 ? 'rfi_near_edge' : 'rfi_inside';
      out.push({ key, vars, level: 'short' });
    }
    else out.push({ key: ev.edge.lowest ? 'rfi_outside' : 'rfi_outside_none', vars, level: 'short' });
    if (ev.bestId === 'raise:open') out.push({ key: 'rfi_ev_open', vars: { ev: bb1(ev.evs['raise:open']) }, level: 'short' });
    else out.push({ key: 'rfi_ev_fold', vars: { loss: bb1(-ev.evs['raise:open']) }, level: 'short' });
    const lowest = ev.edge.lowest;
    if (lowest && lowest !== hand)
      out.push({
        key: 'rfi_equity_vs_edge',
        vars: { hand, seat, eq: pct(ev.model.eqVsDefend), lowest, lowestEq: pct(TABLE.rfi[seat][tableIdx(lowest)]) },
        level: 'detail',
      });
    else out.push({ key: 'rfi_equity', vars: { hand, seat, eq: pct(ev.model.eqVsDefend) }, level: 'detail' });
    playability(out, s, hand, 'rfi');
    if (ev.note === 'corrected') out.push({ key: 'rfi_corrected', vars: { hand, seat }, level: 'detail' });
    const late = seat === 'CO' || seat === 'BTN';
    out.push({ key: late ? 'rfi_position_late' : 'rfi_position_early', vars: { seat, behind: playersBehind(spot.hero) }, level: 'detail' });
    return out;
  }

  const opener = ev.seat;
  const m = ev.model;
  out.push({ key: 'bb_price', vars: { toCall: num(m.toCall), pot: num(m.potAfterCall), potOdds: pct1(m.potOdds) }, level: 'short' });
  out.push({ key: 'bb_equity', vars: { hand, opener, width, eq: pct(m.eq) }, level: 'short' });
  const best = ev.bestId;
  const common = {
    hand,
    opener,
    jamRisk: num(m.jamRisk),
    pot: num(m.pot),
    evCall: bb1(ev.evs.call),
    lossCall: bb1(Math.max(0, -ev.evs.call)),
    evBest: bb1(ev.evs[ev.bestId]),
    jamFold: pct(m.jamFold),
    eqJam: pct(m.eqVsJamCall),
    callPct: pct(1 - m.jamFold),
    contPct: pct(1 - m.threeBetFold),
    eq3: pct(m.eqVs3betCont),
    spr3: (Math.round(m.sprAfter3bet * 10) / 10).toFixed(1),
    threeBetTo: m.threeBetTo,
  };
  const key = best === 'allin' ? 'bb_best_jam' : best === 'raise:3bet' ? 'bb_best_3bet' : best === 'call' ? 'bb_best_call' : 'bb_best_fold';
  out.push({ key, vars: common, level: 'short' });
  if (ev.accepted.length > 1 || ev.confidence === 'close') {
    out.push({ key: 'bb_mixed', vars: { hand, mix: mixText(ev.chartFreqs), accepted: ev.accepted.map(actionWord).join(' or ') }, level: 'short' });
  }
  for (const id of BB_IDS) {
    const f = ev.chartFreqs[id];
    if (f >= 0.25 && !ev.accepted.includes(id))
      out.push({ key: 'bb_below_cutoff', vars: { action: actionWord(id), f: pct(f), accepted: ev.accepted.map(actionWord).join(' or ') }, level: 'detail' });
  }
  // When the question is call vs fold, show the call maths with the realisation that reproduces the
  // displayed EV (the chart constraint can move it slightly away from the raw model), so the numbers add up.
  const shownR = (ev.evs.call + m.toCall - m.implied) / (m.eq * m.potAfterCall);
  if ((best === 'call' || best === 'fold') && shownR >= 0.3 && shownR <= 1.2) {
    const vars = { hand, eq: pct(m.eq), realisation: pct(shownR), pot: num(m.potAfterCall), toCall: num(m.toCall), evCall: signed(ev.evs.call), implied: bb1(m.implied) };
    out.push({ key: m.implied >= 0.05 ? 'bb_call_math_implied' : 'bb_call_math', vars, level: 'detail' });
  } else out.push({ key: 'bb_realisation', vars: { hand, realisation: pct(m.realisation) }, level: 'detail' });
  out.push({ key: 'bb_reraise_math', vars: common, level: 'detail' });
  if (best === 'allin' || best === 'raise:3bet' || ev.accepted.includes('allin') || ev.accepted.includes('raise:3bet'))
    out.push({ key: best === 'raise:3bet' ? 'bb_3bet_vs_jam' : 'bb_jam_vs_3bet', vars: common, level: 'detail' });
  if (s.hi === 12 && !s.pair) out.push({ key: 'bb_blocker_ace', vars: { opener }, level: 'detail' });
  else if (s.hi === 11 && !s.pair) out.push({ key: 'bb_blocker_king', vars: { opener }, level: 'detail' });
  playability(out, s, hand, 'bb');
  if (ev.note === 'widened for 2.2x') out.push({ key: 'bb_widened', vars: { hand }, level: 'detail' });
  return out;
}

function playability(out: Reason[], s: HandShape, hand: string, prefix: 'rfi' | 'bb'): void {
  if (s.pair) out.push({ key: s.hi >= 8 ? `${prefix}_play_bigpair` : `${prefix}_play_smallpair`, vars: { hand }, level: 'detail' });
  else if (s.suited && s.gap <= 1) out.push({ key: `${prefix}_play_suited_connected`, vars: { hand }, level: 'detail' });
  else if (s.suited) out.push({ key: `${prefix}_play_suited`, vars: { hand }, level: 'detail' });
  else if (s.lo >= 8) out.push({ key: `${prefix}_play_offsuit_broadway`, vars: { hand }, level: 'detail' });
  else out.push({ key: `${prefix}_play_offsuit_weak`, vars: { hand }, level: 'detail' });
}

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

function mixText(freqs: Record<ActionId, number>): string {
  return BB_IDS.filter((id) => freqs[id] >= 0.05)
    .sort((a, b) => freqs[b] - freqs[a])
    .map((id) => `${actionWord(id)} ${pct(freqs[id])}%`)
    .join(', ');
}

// ---------------------------------------------------------------------------------------------
// Explanation

function preflopLesson(result: StrategyResult, spot: Spot, hand: string): [string, string] {
  const h = handShape(hand);
  const opening = result.node === 'pf_rfi';
  const seat = opening ? spot.hero : spot.opener;
  const late = seat === 'BTN' || seat === 'CO';
  const pressure = late
    ? `Only ${playersBehind(seat)} players remain behind ${seat}. Stealing the blinds can work even with hands that rarely make top pair.`
    : `${seat} has to get past ${playersBehind(seat)} players. Each one is another chance to run into a strong hand.`;
  const shape = h.pair
    ? h.hi >= 8 ? 'A smaller pair can pay you before the flop. If a higher card lands, that same pair may stop paying.'
      : 'Only two cards match your pair. You hit at least one of them on the flop about once in eight tries. Ask what you can win on the other seven.'
    : h.suited ? h.gap <= 1 ? 'These cards work together. A straight or flush draw can keep you in the hand even when neither card pairs.'
      : 'Being suited gives you a second route to a big pot. A flush draw can let you keep playing when you miss your pair.'
    : h.lo >= 8 ? 'Either card can make a strong pair. Watch for hands that share your top card and have a better kicker.'
      : `When you pair the ${rankWord(h.hi)}, a stronger kicker can cost you several bets. Playing offsuit also gives you fewer flush draws.`;
  if (opening) {
    const domination = !h.pair && h.lo < 8 && h.hi >= 9 && result.bestId === 'fold';
    const lesson = domination ? `If you flop a pair of ${plural(rankWord(h.hi))}, a better kicker can still cost you several bets.` : shape;
    return [pressure + ' ' + lesson, 'If you get called, who acts last? A marginal hand is easier to play when you see your opponent act first.'];
  }
  const position = late ? `${seat} can steal with weaker hands, so your big blind is worth defending more often.`
    : `${seat} opened through several players. Expect more strong hands than you would against a button steal.`;
  switch (result.bestId) {
    case 'allin': return [position + ' A shove can win the blinds, ante and raise now. If called, you see all five cards. No later bet can push you off your hand.',
      'Before shoving, think about the hands you force out and which ones will call.'];
    case 'raise:3bet': return [position + ' A smaller 3-bet leaves room for weaker hands to call or re-raise. A shove can chase those hands away.',
      'If you want action, ask what your opponent can call at each size.'];
    case 'call': return [position + ' Your blind counts towards the call. Nobody can raise behind you. ' + shape,
      'Before putting in a 3-bet, decide what you would do against a shove.'];
    default: return [position + ' ' + shape, 'A discount helps only if you can play the flop well from out of position.'];
  }
}

/** Explanation for a graded preflop decision. Reads only the StrategyResult, so it can't disagree with the grade. */
export function explainPreflop(result: StrategyResult, grade: GradeResult, spot: Spot): Explanation {
  const T = templates as unknown as {
    headline: Record<string, string>;
    reasons: Record<string, string>;
    yourChoice: Record<string, string>;
    caveats: Record<string, string>;
  };
  const isRfi = result.node === 'pf_rfi';
  const label = (id: ActionId) => actionWord(id);
  const byId = new Map(result.actions.map((a) => [a.id, a]));
  const best = byId.get(grade.bestId)!;
  const chosen = byId.get(grade.chosen)!;
  const hand = (result.facts.hand as string) ?? heroHand(spot);
  const model = (result.facts.model as Record<string, number>) ?? {};
  const chartFreqs = (result.facts.chartFreqs as Record<ActionId, number>) ?? {};
  const seat = isRfi ? spot.hero : spot.opener;
  const headline = fill(T.headline[grade.grade], { best: label(best.id), chosen: label(chosen.id), loss: bb1(grade.evLoss) });

  const [lesson, rule] = preflopLesson(result, spot, hand);
  const short: string[] = [lesson];
  const detail: string[] = [];
  for (const r of result.reasons) {
    const t = T.reasons[r.key];
    if (!t) continue;
    const edge = isRfi && r.level === 'short' && r.key !== 'rfi_range' && !r.key.startsWith('rfi_ev');
    (edge ? short : detail).push(fill(t, r.vars ?? {}));
  }
  if (!isRfi) {
    const accepted = result.facts.accepted as ActionId[];
    const h = handShape(hand);
    if (best.id === 'fold' || best.id === 'call') {
      const price = (spot.pot + spot.toCall) / spot.toCall;
      short.push(`You pay ${spot.toCall}bb for a ${bb1(spot.pot + spot.toCall)}bb pot. That is roughly one chip in ${Math.round(price)}.` +
        (best.id === 'fold' ? ' Acting first, you may have to fold to another bet before you see all five cards. That limits how much of your equity you can realise.'
          : ' That price lets you defend more hands than you could play facing the full raise.'));
    } else if (h.hi >= 11) {
      const pair = hand[0].repeat(2);
      short.push(`There are six ways to pick two ${plural(rankWord(h.hi))} from four. Your cards cut the combinations of ${pair} from 6 to ${h.pair ? 1 : 3}. This blocker makes it less likely you run into ${pair}.`);
    } else {
      short.push(`After a 3-bet and a call, the effective stack would be about ${bb1(model.sprAfter3bet)} times the pot. One big flop bet could commit most of it.`);
    }
    if (grade.grade === 'mistake' && grade.chosen === 'allin' && best.id !== 'raise:3bet') {
      short.push(`A shove risks ${model.jamRisk}bb to win ${model.pot}bb now. Picture a 100-chip pot. Against ${seat}'s opening range, your estimated share is ${pct(model.eq)} chips. Against the hands that call a shove, it is ${pct(model.eqVsJamCall)}. The opener can fold the weakest hands.`);
    } else if (grade.grade === 'mistake' && grade.chosen === 'raise:3bet' && best.id === 'call') {
      short.push('A 3-bet gives the opener a chance to shove. Calling guarantees you see the flop at the price on offer.');
    }
    if (accepted.length > 1) short.push(`The chart accepts ${accepted.map(label).join(' or ')} here.`);
  }

  const vars: Record<string, string | number> = {
    hand,
    seat,
    opener: spot.opener,
    best: label(best.id),
    chosen: label(chosen.id),
    loss: bb1(grade.evLoss),
    f: pct(result.actions.find((a) => a.id === grade.chosen)?.freq ?? chartFreqs[grade.chosen] ?? 0),
    potOdds: pct1(model.potOdds ?? 0),
    callPct: pct(1 - (model.jamFold ?? 0)),
    eqJam: pct(model.eqVsJamCall ?? 0),
    contPct: pct(1 - (model.threeBetFold ?? 0)),
    foldTo3bet: pct(model.threeBetFold ?? 0),
    jamFold: pct(model.jamFold ?? 0),
    spr3: (Math.round((model.sprAfter3bet ?? 0) * 10) / 10).toFixed(1),
    eq3: pct(model.eqVs3betCont ?? 0),
    threeBetTo: model.threeBetTo ?? configFor(spot.depth).bbVsOpen.threeBetTo,
  };
  let yourChoice: string;
  if (grade.grade === 'best') {
    const alt = result.actions.find((a) => a.id !== best.id);
    yourChoice = alt ? fill(T.yourChoice.best_alt, { alt: label(alt.id), altLoss: bb1(best.ev - alt.ev) }) : T.yourChoice.best;
  } else if (grade.grade === 'acceptable') {
    yourChoice = fill(T.yourChoice.acceptable, { ...vars, chosen: capital(label(chosen.id)) });
  } else {
    let key = 'generic_mistake';
    if (isRfi) key = grade.chosen === 'fold' ? 'rfi_fold_should_open' : 'rfi_open_should_fold';
    else if (grade.chosen === 'fold') key = 'bb_fold_should_play';
    // The wrong re-raise size: argue size against size, not "your hand is too weak".
    else if (grade.chosen === 'allin' && grade.bestId === 'raise:3bet') key = 'bb_jam_should_3bet';
    else if (grade.chosen === 'raise:3bet' && grade.bestId === 'allin') key = 'bb_3bet_should_jam';
    // When the re-raise still shows a profit in the rough model, say so instead of calling it a loser.
    else if (grade.chosen === 'allin') key = (model.rawJam ?? 0) > 0 && grade.bestId === 'call' ? 'bb_jam_wrong_profitable' : 'bb_jam_wrong';
    else if (grade.chosen === 'raise:3bet') key = (model.raw3bet ?? 0) > 0 && grade.bestId === 'call' ? 'bb_3bet_wrong_profitable' : 'bb_3bet_wrong';
    else if (grade.chosen === 'call') key = grade.bestId === 'fold' ? 'bb_call_should_fold' : 'bb_call_should_reraise';
    yourChoice = fill(T.yourChoice[key], vars);
    // A rare mixed action the chart does play (but below the accepted cut-off): say so, so the shown frequency doesn't look contradictory.
    const cf = chosen.freq;
    if (!isRfi && cf >= 0.03) yourChoice += ' ' + fill(T.yourChoice.bb_low_freq_note, { f: pct(cf), accepted: ((result.facts.accepted as ActionId[]) ?? []).map(label).join(' or ') });
  }
  const caveats = [T.caveats.chart];
  if (!isRfi && !result.facts.verified) caveats.push(T.caveats.unverified);
  return { headline, short, rule, prose: true, detail, yourChoice, caveats };
}

const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

export { fill } from './explanation';

/** Every combo of a hand class (for generators). */
export const combosOfHand = (hand: string): readonly number[] => CLASS_COMBOS.get(hand)!;
