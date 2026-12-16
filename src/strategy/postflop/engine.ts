import boardTypes from '../../../content/boards/board-types.json';
import contentVersionFile from '../../../content/version.json';
import type { Card } from '../../core/cards';
import { rankOf, suitOf } from '../../core/cards';
import type { HandClass } from '../../core/handclass';
import { ALL_CLASSES, CLASS_COMBOS, COMBO_CARDS, comboIndex, NUM_COMBOS } from '../../core/hands';
import type { RfiSeat } from '../../core/rangedata';
import { legalActions } from '../actions';
import { configFor, replay } from '../game';
import { confidenceFromGap, finalizeActions, freqsFromEvs } from '../grade';
import type { ActionEval, ActionId, Confidence, HandGroup, RangeCell, RangeDisplay, Reason, Seat, Spot, SpotFacts, StrategyResult } from '../types';
import type { NodeContext, NodeContextRequest } from './context';
import { DEFAULT_PARAMS } from './params';
import {
  type BbDetail,
  CATEGORIES,
  type Category,
  type FlopSolution,
  GROUPS,
  type IpDetail,
  type Row,
  type SideData,
  evalBb,
  evalIp,
  extraRow,
  newBbDetail,
  newBbOut,
  newIpDetail,
  newIpOut,
  solutionKey,
  solveFlop,
} from './solve';

/*
 * Postflop answers for one spot, read from the solved flop (src/strategy/postflop/solve.ts).
 * The hero's EVs are evaluated combo by combo against the opponent model the solve ended with;
 * frequencies come from those EVs (freqsFromEvs), the best action and confidence from
 * src/strategy/grade.ts, and every number the explanation quotes is stored in facts / reasons.
 */

export const TRAINED_OPENERS: readonly RfiSeat[] = ['UTG', 'HJ', 'BTN'];
const CONTENT_VERSION = (contentVersionFile as { contentVersion: string }).contentVersion;

// ---------------------------------------------------------------------------------------------
// Cache (LRU of solved boards)

const CACHE_SIZE = 32;
const cache = new Map<string, FlopSolution>();

export function getSolution(opener: Seat, board: readonly Card[], depth = 30): FlopSolution {
  if (!TRAINED_OPENERS.includes(opener as RfiSeat)) throw new Error(`No postflop model for opener ${opener}`);
  if (board.length !== 3) throw new Error(board.length === 4 ? 'Turn nodes are not part of the postflop model yet' : 'A postflop spot needs a flop');
  const key = solutionKey(opener, board, depth);
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const sol = solveFlop(opener as RfiSeat, [...board], depth, DEFAULT_PARAMS);
  cache.set(key, sol);
  while (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value as string);
  return sol;
}

export function clearSolutionCache(): void {
  cache.clear();
}

// ---------------------------------------------------------------------------------------------
// Node location

export interface NodeRef {
  node: 'flop_cbet' | 'flop_bb_vs_cbet' | 'flop_ip_vs_xr';
  /** Index of the raiser's bet in tree.ipActs (-1 at flop_cbet). */
  k: number;
  /** Index of the BB's raise in the bet node's actions (-1 unless flop_ip_vs_xr). */
  ai: number;
}

const actId = (a: { kind: string; size?: string }): string => (a.kind === 'bet' || a.kind === 'raise' ? `${a.kind}:${a.size}` : a.kind);

/** Find the node of a flop history (items after the preflop). */
export function locate(sol: FlopSolution, flopItems: readonly { seat: Seat; action: { kind: string; size?: string } }[]): NodeRef {
  const t = sol.tree;
  if (!flopItems.length || flopItems[0].seat !== 'BB' || flopItems[0].action.kind !== 'check') throw new Error('The flop model needs the BB to check first');
  if (flopItems.length === 1) return { node: 'flop_cbet', k: -1, ai: -1 };
  const k = t.ipActs.findIndex((a) => a.id === actId(flopItems[1].action));
  if (k < 0 || !t.bets[k]) throw new Error(`Unknown raiser action ${actId(flopItems[1].action)}`);
  if (flopItems.length === 2) return { node: 'flop_bb_vs_cbet', k, ai: -1 };
  const B = t.bets[k]!;
  const ai = B.bbActs.findIndex((a) => a.id === actId(flopItems[2].action));
  if (ai < 0 || !B.xr[ai]) throw new Error(`Unknown BB action ${actId(flopItems[2].action)}`);
  if (flopItems.length === 3) return { node: 'flop_ip_vs_xr', k, ai };
  throw new Error('This flop line is not a trained node');
}

// ---------------------------------------------------------------------------------------------
// Per-combo strategy views

/**
 * Arriving weight per entry of the acting side at a node. Earlier actions use the averaged
 * strategies the solve ends with (the same opponent models the EVs use), so ranges, facts and
 * EVs agree: the raiser's range that bet = range x its average frequency for that bet.
 */
export function heroReach(sol: FlopSolution, ref: NodeRef): Float64Array {
  if (ref.node === 'flop_cbet') return sol.ip.w.slice();
  if (ref.node === 'flop_bb_vs_cbet') return sol.bb.w.slice();
  const bet = sol.ipModel.bet[ref.k];
  return Float64Array.from(sol.ip.w, (w, i) => w * bet[sol.ip.bucket[i]]);
}

/** The opponent's range at the node, per entry of the opponent's side (from the averaged strategies). */
export function villainReach(sol: FlopSolution, ref: NodeRef): Float64Array {
  if (ref.node === 'flop_cbet') return sol.bb.w.slice();
  if (ref.node === 'flop_bb_vs_cbet') {
    const bet = sol.ipModel.bet[ref.k];
    return Float64Array.from(sol.ip.w, (w, i) => w * bet[sol.ip.bucket[i]]);
  }
  const act = sol.bbModel.act[ref.k]![ref.ai];
  return Float64Array.from(sol.bb.w, (w, j) => w * act[sol.bb.bucket[j]]);
}

/** Node arrays (acts, EVs, freqs) of the acting side. */
export function nodeArrays(sol: FlopSolution, ref: NodeRef) {
  if (ref.node === 'flop_cbet') return sol.cbet;
  if (ref.node === 'flop_bb_vs_cbet') return sol.bbVs[ref.k]!;
  return sol.ipVsXr[ref.k][ref.ai]!;
}

export const heroSide = (ref: NodeRef): 'ip' | 'bb' => (ref.node === 'flop_bb_vs_cbet' ? 'bb' : 'ip');

/** Aggregate action shares of the acting side at a node. */
export function nodeAggregate(sol: FlopSolution, ref: NodeRef): Record<ActionId, number> {
  const arr = nodeArrays(sol, ref);
  const reach = heroReach(sol, ref);
  const L = arr.acts.length;
  const out: Record<ActionId, number> = {};
  for (const a of arr.acts) out[a.id] = 0;
  let tot = 0;
  for (let i = 0; i < reach.length; i++) {
    tot += reach[i];
    for (let a = 0; a < L; a++) out[arr.acts[a].id] += reach[i] * arr.freq[i * L + a];
  }
  if (tot <= 0) {
    // Nobody reaches the node: plain average over the side's range.
    const side = sol[heroSide(ref)];
    for (let i = 0; i < side.n; i++) {
      tot += side.w[i];
      for (let a = 0; a < L; a++) out[arr.acts[a].id] += side.w[i] * arr.freq[i * L + a];
    }
  }
  for (const k of Object.keys(out)) out[k] = tot > 0 ? out[k] / tot : 0;
  return out;
}

// ---------------------------------------------------------------------------------------------
// NodeContext (spot generator)

export function nodeContextLocal(req: NodeContextRequest): NodeContext {
  if (req.board.length !== 3) throw new Error('Turn nodes are not part of the postflop model yet');
  const sol = getSolution(req.opener, req.board, req.depth);
  const flopItems = req.postflopHistory.filter((h) => h.street === 'flop');
  const ref = locate(sol, flopItems);
  if (ref.node !== req.node) throw new Error(`History leads to ${ref.node}, not ${req.node}`);
  const side = sol[heroSide(ref)];
  const opp = heroSide(ref) === 'ip' ? sol.bb : sol.ip;
  const hr = heroReach(sol, ref);
  const vr = villainReach(sol, ref);
  const heroRange = new Float64Array(NUM_COMBOS);
  const villainRange = new Float64Array(NUM_COMBOS);
  const heroGroups: (HandGroup | '')[] = new Array(NUM_COMBOS).fill('');
  for (let i = 0; i < side.n; i++) {
    heroRange[side.combo[i]] = hr[i];
    if (hr[i] > 0) heroGroups[side.combo[i]] = GROUPS[side.group[i]];
  }
  for (let j = 0; j < opp.n; j++) villainRange[opp.combo[j]] = vr[j];
  return { heroSeat: side.seat, heroRange, villainRange, heroActionFreqs: nodeAggregate(sol, ref), heroGroups };
}

// ---------------------------------------------------------------------------------------------
// Strategy for a spot

interface BoardTypeInfo {
  id: string;
  name: string;
  description: string;
  notes: string[];
}
const BOARD_TYPES = new Map((boardTypes as { types: BoardTypeInfo[] }).types.map((t) => [t.id, t]));
export const boardTypeName = (id: string): string => BOARD_TYPES.get(id)?.name ?? id;

const r3 = (x: number): number => Math.round(x * 1000) / 1000;
const r2 = (x: number): number => Math.round(x * 100) / 100;
const pct = (x: number): number => Math.round(x * 100);
const bb2 = (x: number): string => (Math.round(x * 100) / 100).toFixed(2);
const bb1 = (x: number): string => (Math.round(x * 10) / 10).toFixed(1);
/** Signed bb amount for EV quotes: "+1.25" or "-0.30". */
const sbb = (x: number): string => (Math.round(x * 100) >= 0 ? '+' : '') + bb2(x);

/** Hero's evaluation: EVs by node action id plus the details explanations quote. */
interface HeroEval {
  evById: Map<ActionId, number>;
  group: number;
  rc: number;
  eqAll: number;
  pct: number;
  hc: HandClass;
  ipd?: IpDetail;
  bbd?: BbDetail;
  inRange: boolean;
}

function evaluateHero(sol: FlopSolution, ref: NodeRef, combo: number): HeroEval {
  const sideKey = heroSide(ref);
  const side = sol[sideKey];
  const i = side.loc[combo];
  let row: Row;
  let group: number;
  let pctl: number;
  let hc: HandClass;
  if (i >= 0) {
    row = { E: side.E, C: side.C, off: i * side.Gopp, rc: side.rc[i] };
    group = side.group[i];
    pctl = side.pct[i];
    hc = side.hc[i];
  } else {
    const x = extraRow(sol, sideKey, combo);
    row = x;
    group = x.group;
    pctl = x.pct;
    hc = x.hc;
  }
  const evById = new Map<ActionId, number>();
  const plan = sol.plan;
  if (sideKey === 'ip') {
    const out = newIpOut(plan);
    const d = newIpDetail();
    evalIp(plan, row, side.Gopp, sol.bbModel, out, d);
    if (ref.node === 'flop_cbet') sol.tree.ipActs.forEach((a, k) => evById.set(a.id, out.cbet[k]));
    else {
      const X = sol.tree.bets[ref.k]!.xr[ref.ai]!;
      X.ipActs.forEach((a, o) => evById.set(a.id, out.xr[ref.k][ref.ai]![o]));
    }
    return { evById, group, rc: row.rc, eqAll: d.eqAll, pct: pctl, hc, ipd: d, inRange: i >= 0 };
  }
  const out = newBbOut(plan);
  const d = newBbDetail();
  evalBb(plan, row, side.Gopp, sol.ipModel, out, d);
  sol.tree.bets[ref.k]!.bbActs.forEach((a, x) => evById.set(a.id, out.vs[ref.k]![x]));
  return { evById, group, rc: row.rc, eqAll: d.eqAll, pct: pctl, hc, bbd: d, inRange: i >= 0 };
}

/** Range equity of the acting side's node range vs the opponent model (bucket tables), from the matrices. */
function nodeRangeEquity(sol: FlopSolution, ref: NodeRef): number {
  const sideKey = heroSide(ref);
  const side = sol[sideKey];
  const reach = heroReach(sol, ref);
  let f: Float64Array;
  if (ref.node === 'flop_cbet') f = new Float64Array(side.Gopp).fill(1);
  else if (ref.node === 'flop_bb_vs_cbet') f = sol.ipModel.bet[ref.k];
  else f = sol.bbModel.act[ref.k]![ref.ai];
  let w = 0;
  let c = 0;
  for (let i = 0; i < side.n; i++) {
    if (reach[i] <= 0) continue;
    let e = 0;
    let cc = 0;
    for (let g = 0; g < side.Gopp; g++) {
      e += f[g] * side.E[i * side.Gopp + g];
      cc += f[g] * side.C[i * side.Gopp + g];
    }
    w += reach[i] * e;
    c += reach[i] * cc;
  }
  return c > 0 ? w / c : 0.5;
}

function shareAbove(side: SideData, reach: Float64Array, threshold: number, prepStrength: (c: number) => number): number {
  let s = 0;
  let t = 0;
  for (let i = 0; i < side.n; i++) {
    t += reach[i];
    if (prepStrength(side.combo[i]) >= threshold) s += reach[i];
  }
  return t > 0 ? s / t : 0;
}

function categoryShares(side: SideData, reach: Float64Array): Record<Category, number> {
  const out = Object.fromEntries(CATEGORIES.map((c) => [c, 0])) as Record<Category, number>;
  let t = 0;
  for (let i = 0; i < side.n; i++) {
    out[CATEGORIES[side.cat[i]]] += reach[i];
    t += reach[i];
  }
  for (const c of CATEGORIES) out[c] = t > 0 ? r3(out[c] / t) : 0;
  return out;
}

function groupShares(side: SideData, reach: Float64Array): Record<HandGroup, number> {
  const out = Object.fromEntries(GROUPS.map((c) => [c, 0])) as Record<HandGroup, number>;
  let t = 0;
  for (let i = 0; i < side.n; i++) {
    out[GROUPS[side.group[i]]] += reach[i];
    t += reach[i];
  }
  for (const g of GROUPS) out[g] = t > 0 ? r3(out[g] / t) : 0;
  return out;
}

/** Made-hand strength on the flop (the ordering used for the nut threshold). */
const strengthNowOf = (sol: FlopSolution) => (c: number): number => sol.strengthNow[c];

/** Display grid for a side's range at the node. */
function rangeDisplay(side: SideData, reach: Float64Array, label: string, acts: { ids: ActionId[]; freq: Float64Array } | null, blocked: readonly Card[]): RangeDisplay {
  const classes: Record<string, RangeCell> = {};
  const L = acts ? acts.ids.length : 0;
  for (const cls of ALL_CLASSES) {
    let live = 0;
    let w = 0;
    const a = new Array(L).fill(0);
    const hit = new Array(GROUPS.length).fill(0);
    for (const c of CLASS_COMBOS.get(cls)!) {
      const [x, y] = COMBO_CARDS[c];
      const i = side.loc[c];
      if (blocked.includes(x) || blocked.includes(y)) continue;
      if (i < 0) {
        // Not in the range: still a live combo unless it uses a board card (board-dead combos never reach loc).
        live += 1;
        continue;
      }
      live += 1;
      const r = reach[i];
      if (r <= 0) continue;
      w += r;
      for (let k = 0; k < L; k++) a[k] += r * acts!.freq[i * L + k];
      hit[side.group[i]] += r;
    }
    if (w <= 0) continue;
    const cell: RangeCell = { weight: r3(live > 0 ? w / live : 0) };
    if (acts) cell.actions = Object.fromEntries(acts.ids.map((id, k) => [id, r3(a[k] / w)]));
    cell.hit = Object.fromEntries(GROUPS.map((g, k) => [g, r3(hit[k] / w)]).filter(([, v]) => (v as number) > 0));
    classes[cls] = cell;
  }
  return { label, classes };
}

const STRONG_SET = (hc: HandClass): boolean =>
  ['straight_flush', 'quads', 'full_house', 'flush', 'straight', 'set', 'trips', 'two_pair'].includes(hc.made);

const isAggressive = (id: ActionId): boolean => id.startsWith('bet') || id.startsWith('raise') || id === 'allin';

/** What the hand wants (facts.handPlan, one of the guided-mode plans). eq = the hand's equity at the node. */
function handPlanOf(group: HandGroup, bestId: ActionId, eq: number): string {
  if (isAggressive(bestId)) {
    if (group === 'value') return 'value';
    if (group === 'medium' || group === 'weak') return eq >= 0.4 ? 'protection' : 'bluff';
    return 'bluff';
  }
  if (bestId === 'fold') return 'give_up';
  if (bestId === 'call') return group === 'draw' ? 'draw' : group === 'value' ? 'value' : 'bluff_catch';
  if (group === 'value') return 'value';
  if (group === 'medium' || group === 'weak') return 'bluff_catch';
  if (group === 'draw') return 'draw';
  return 'give_up';
}

function isUncertainRule(sol: FlopSolution, ref: NodeRef, group: HandGroup): string | null {
  const facing = ref.node === 'flop_ip_vs_xr' ? (sol.tree.bets[ref.k]!.bbActs[ref.ai].action.kind === 'allin' ? 'allin' : 'raise') : undefined;
  for (const r of sol.params.confidence.uncertain) {
    if (r.node && r.node !== ref.node) continue;
    if (r.boardType && r.boardType !== sol.facts.boardType) continue;
    if (r.opener && r.opener !== sol.opener) continue;
    if (r.facing && r.facing !== facing) continue;
    if (r.groups && !r.groups.includes(group)) continue;
    return r.why;
  }
  return null;
}

const isBetSize = (a: ActionEval): boolean => a.action.kind === 'bet';

function topTwoAreSizes(actions: readonly ActionEval[]): boolean {
  const s = [...actions].sort((a, b) => b.ev - a.ev);
  return s.length >= 2 && isBetSize(s[0]) && isBetSize(s[1]);
}

/** True when the best bet and checking are a clear gap apart (either way round). */
function betVsCheckClear(actions: readonly ActionEval[], pot: number): boolean {
  const check = actions.find((a) => a.action.kind === 'check');
  const bets = actions.filter(isBetSize);
  if (!check || !bets.length) return false;
  const bestBet = bets.reduce((m, a) => (a.ev > m.ev ? a : m));
  return confidenceFromGap([bestBet, check], pot) === 'clear';
}

/** The model's answer for a flop spot. Deterministic for a given content version. */
export function postflopStrategyLocal(spot: Spot): StrategyResult {
  if (spot.board.length !== 3) throw new Error('Turn nodes are not part of the postflop model yet');
  const sol = getSolution(spot.opener, spot.board, spot.depth);
  const flopItems = spot.history.filter((h) => h.street === 'flop');
  const ref = locate(sol, flopItems);
  if (ref.node !== spot.node) throw new Error(`Spot history leads to ${ref.node}, not ${spot.node}`);
  const heroIsIp = heroSide(ref) === 'ip';
  if ((spot.hero === spot.opener) !== heroIsIp) throw new Error('Hero seat does not match the node');
  const combo = comboIndex(spot.heroCards[0], spot.heroCards[1]);
  const legal = legalActions(spot);
  const he = evaluateHero(sol, ref, combo);
  const evs = legal.map((l) => {
    const v = he.evById.get(l.id);
    if (v === undefined) throw new Error(`No EV for ${l.id} in ${spot.node}`);
    return v;
  });
  const freqs = freqsFromEvs(evs, spot.pot);
  const raw: ActionEval[] = legal.map((l, x) => ({ id: l.id, action: l.action, label: l.label, ev: r3(evs[x]), freq: r3(freqs[x]) }));
  // EVs are rounded for display; frequencies follow the unrounded EVs. Re-normalise rounded freqs.
  const fsum = raw.reduce((s, a) => s + a.freq, 0);
  if (fsum > 0) raw.forEach((a) => (a.freq = a.freq / fsum));
  const { actions, bestId } = finalizeActions(raw);
  const group = GROUPS[he.group];

  // Confidence: from the EV gap, overridden for flagged weak spots of the model.
  let confidence: Confidence = confidenceFromGap(actions, spot.pot);
  const osc =
    ref.node === 'flop_cbet' ? sol.flags.oscCbet : ref.node === 'flop_bb_vs_cbet' ? sol.flags.oscBb[ref.k] : sol.flags.oscXr[ref.k][ref.ai];
  const agg = nodeAggregate(sol, ref);
  let uncertainWhy: string | null = isUncertainRule(sol, ref, group);
  // Range-level c-bet flags only touch the part of this hand's decision they are about: a size flag
  // needs the top two options to be bet sizes, a bet-frequency flag needs bet vs check to be close.
  if (uncertainWhy === 'anchor_size' && !topTwoAreSizes(actions)) uncertainWhy = null;
  if (!uncertainWhy && osc > sol.params.confidence.oscillation) uncertainWhy = 'oscillation';
  if (!uncertainWhy && ref.node === 'flop_cbet') {
    const bet = 1 - (agg.check ?? 0);
    if (Math.abs(bet - sol.facts.targetBet) > sol.params.confidence.baselineDeviation && !betVsCheckClear(actions, spot.pot))
      uncertainWhy = 'baseline';
  }
  // A line the opponent model almost never takes: the range behind it is a thin estimate.
  const lineShare = opponentLineShare(sol, ref);
  if (!uncertainWhy && lineShare !== null && lineShare < sol.params.confidence.rareLine) uncertainWhy = 'rare_line';
  if (uncertainWhy) confidence = 'uncertain';

  // ---- facts
  const cfg = configFor(spot.depth);
  const st = replay(cfg, spot.history);
  const behind = Math.min(st.stacks[spot.opener], st.stacks.BB);
  const hr = heroReach(sol, ref);
  const vr = villainReach(sol, ref);
  const side = heroIsIp ? sol.ip : sol.bb;
  const opp = heroIsIp ? sol.bb : sol.ip;
  const strength = strengthNowOf(sol);
  const thr = sol.facts.nutThreshold;
  const heroRangeEq = nodeRangeEquity(sol, ref);
  const villainName = heroIsIp ? 'BB' : spot.opener;
  const facts: SpotFacts = {
    rangeEquity: { hero: r3(heroRangeEq), villain: r3(1 - heroRangeEq) },
    nutShare: { hero: r3(shareAbove(side, hr, thr, strength)), villain: r3(shareAbove(opp, vr, thr, strength)) },
    heroHandClass: he.hc.label,
    heroHandGroup: group,
    heroEquity: r3(heroEquityAtNode(he, ref)),
    boardType: sol.facts.boardType,
    boardTypeName: boardTypeName(sol.facts.boardType),
    spr: r2(behind / spot.pot),
    handPlan: handPlanOf(group, bestId, heroEquityAtNode(he, ref)),
    heroPercentile: r3(he.pct),
    heroInRange: he.inRange,
    flopRangeEquity: { [spot.opener]: r3(sol.facts.rangeEquityIp), BB: r3(1 - sol.facts.rangeEquityIp) },
    flopNutShare: { [spot.opener]: r3(sol.facts.nutShareIp), BB: r3(sol.facts.nutShareBb) },
    twoPairPlus: { hero: r3(twoPairPlus(side, hr)), villain: r3(twoPairPlus(opp, vr)) },
    categories: { hero: categoryShares(side, hr), villain: categoryShares(opp, vr) },
    groups: { hero: groupShares(side, hr), villain: groupShares(opp, vr) },
    nodeAggregate: Object.fromEntries(Object.entries(agg).map(([k, v]) => [k, r3(v)])),
    targetBetFrequency: r3(sol.facts.targetBet),
    oscillation: r3(osc),
    model: 'model-v1',
  };
  if (uncertainWhy) facts.uncertainWhy = uncertainWhy;
  if (lineShare !== null) facts.opponentLineShare = r3(lineShare);
  if (spot.toCall > 0) facts.potOdds = r3(spot.toCall / (spot.pot + spot.toCall));
  const cont = heroEquityVsContinue(he, ref, bestId, sol);
  if (cont !== null) facts.heroEquityVsContinue = r3(cont);
  facts.villainResponseVsHand = responseVsHand(he, ref, sol);
  if (ref.node === 'flop_cbet') {
    const m: Record<string, number> = {};
    sol.tree.ipActs.forEach((a, k) => {
      const e = he.ipd!.eqCall[k];
      if (sol.tree.bets[k] && Number.isFinite(e)) m[a.id] = r3(e);
    });
    facts.eqVsCall = m;
  }
  facts.blockers = blockerShare(combo, opp, vr, thr, strength);

  const villainResponse = villainResponseAgg(sol, ref);
  const reasons = buildReasons(spot, sol, ref, he, actions, bestId, facts, villainResponse, villainName);

  // ---- display
  const arr = nodeArrays(sol, ref);
  const heroLabel = heroIsIp
    ? ref.node === 'flop_cbet'
      ? `${spot.opener} range on the flop (after the BB checks)`
      : `${spot.opener} range after betting ${actionShort(sol.tree.ipActs[ref.k].label)} and facing the ${sol.tree.bets[ref.k]!.bbActs[ref.ai].id === 'allin' ? 'all-in' : 'raise'}`
    : `BB range facing ${actionShort(sol.tree.ipActs[ref.k].label)}`;
  const villainLabel = heroIsIp
    ? ref.node === 'flop_cbet'
      ? 'BB range (checked)'
      : `BB range that ${sol.tree.bets[ref.k]!.bbActs[ref.ai].id === 'allin' ? 'went all-in' : 'check-raised'}`
    : `${spot.opener} range that bet ${actionShort(sol.tree.ipActs[ref.k].label)}`;
  const display = {
    hero: rangeDisplay(side, hr, heroLabel, { ids: arr.acts.map((a) => a.id), freq: arr.freq }, spot.board),
    villain: rangeDisplay(opp, vr, villainLabel, null, [...spot.board, ...spot.heroCards]),
  };

  return {
    spotId: spot.id,
    node: spot.node,
    actions,
    bestId,
    confidence,
    facts,
    reasons,
    source: 'model-v1',
    contentVersion: CONTENT_VERSION,
    display,
    aggregates: { heroRange: facts.nodeAggregate as Record<ActionId, number>, villainResponse },
  };
}

const actionShort = (label: string): string => label.replace(/^Bet /, '').toLowerCase();

function twoPairPlus(side: SideData, reach: Float64Array): number {
  let s = 0;
  let t = 0;
  for (let i = 0; i < side.n; i++) {
    t += reach[i];
    if (STRONG_SET(side.hc[i])) s += reach[i];
  }
  return t > 0 ? s / t : 0;
}

function heroEquityAtNode(he: HeroEval, ref: NodeRef): number {
  if (ref.node === 'flop_cbet') return he.eqAll;
  if (ref.node === 'flop_bb_vs_cbet') return he.bbd!.eqBet[ref.k];
  return he.ipd!.eqXr[ref.k][ref.ai] ?? he.eqAll;
}

/** Equity vs the range that continues: BB calls for a c-bet, the raiser's continuing range vs a BB raise, the BB's call of an all-in. */
function heroEquityVsContinue(he: HeroEval, ref: NodeRef, bestId: ActionId, sol: FlopSolution): number | null {
  if (ref.node === 'flop_cbet') {
    const d = he.ipd!;
    let k = sol.tree.ipActs.findIndex((a) => a.id === bestId);
    if (k < 0 || !sol.tree.bets[k]) {
      let best = -Infinity;
      sol.tree.ipActs.forEach((a, kk) => {
        if (!sol.tree.bets[kk]) return;
        const v = he.evById.get(a.id) ?? -Infinity;
        if (v > best) {
          best = v;
          k = kk;
        }
      });
    }
    const e = d.eqCall[k];
    return Number.isFinite(e) ? e : null;
  }
  if (ref.node === 'flop_bb_vs_cbet') {
    const d = he.bbd!;
    const B = sol.tree.bets[ref.k]!;
    const ai = B.bbActs.findIndex((a) => a.id === 'raise:3x');
    const aj = B.bbActs.findIndex((a) => a.id === 'allin');
    const e = (ai >= 0 ? d.eqCont[ref.k][ai] : null) ?? (aj >= 0 ? d.eqCont[ref.k][aj] : null);
    return e ?? null;
  }
  const e = he.ipd!.eqXrJam[ref.k][ref.ai];
  return e ?? null;
}

/** Villain answers seen by this exact hand (card removal), for quoting. */
function responseVsHand(he: HeroEval, ref: NodeRef, sol: FlopSolution): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  if (ref.node === 'flop_cbet') {
    sol.tree.ipActs.forEach((a, k) => {
      const B = sol.tree.bets[k];
      const r = he.ipd!.resp[k];
      if (!B || !r) return;
      out[a.id] = Object.fromEntries(B.bbActs.map((x, i) => [x.id, r3(r[i])]));
    });
  } else if (ref.node === 'flop_bb_vs_cbet') {
    const B = sol.tree.bets[ref.k]!;
    B.bbActs.forEach((x, ai) => {
      const X = B.xr[ai];
      const r = he.bbd!.ipResp[ref.k][ai];
      if (!X || !r) return;
      out[x.id] = Object.fromEntries(X.ipActs.map((o, i) => [o.id, r3(r[i])]));
    });
  } else {
    const q = he.ipd!.jamCall[ref.k][ref.ai];
    if (q !== null && q !== undefined) out.allin = { fold: r3(1 - q), call: r3(q) };
  }
  return out;
}

/** Villain answers across the villain's whole range at the node (the opponent model the EVs use). */
function villainResponseAgg(sol: FlopSolution, ref: NodeRef): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  if (ref.node === 'flop_cbet') {
    const bb = sol.bb;
    sol.tree.ipActs.forEach((a, k) => {
      const B = sol.tree.bets[k];
      if (!B) return;
      const acts = sol.bbModel.act[k]!;
      const row: Record<string, number> = {};
      let tot = 0;
      for (let g = 0; g < bb.G; g++) tot += bb.bucketW[g];
      B.bbActs.forEach((x, ai) => {
        let s = 0;
        for (let g = 0; g < bb.G; g++) s += acts[ai][g] * bb.bucketW[g];
        row[x.id] = r3(tot > 0 ? s / tot : 0);
      });
      out[a.id] = row;
    });
  } else if (ref.node === 'flop_bb_vs_cbet') {
    const ip = sol.ip;
    const B = sol.tree.bets[ref.k]!;
    const bet = sol.ipModel.bet[ref.k];
    let reach = 0;
    for (let g = 0; g < ip.G; g++) reach += bet[g] * ip.bucketW[g];
    B.bbActs.forEach((x, ai) => {
      const X = B.xr[ai];
      const tabs = sol.ipModel.xr[ref.k][ai];
      if (!X || !tabs) return;
      out[x.id] = Object.fromEntries(
        X.ipActs.map((o, oi) => {
          let s = 0;
          for (let g = 0; g < ip.G; g++) s += tabs[oi][g] * ip.bucketW[g];
          return [o.id, r3(reach > 0 ? s / reach : 0)];
        }),
      );
    });
  } else {
    const bb = sol.bb;
    const raise = sol.bbModel.act[ref.k]![ref.ai];
    const cj = sol.bbModel.callJam[ref.k][ref.ai];
    if (cj) {
      let r = 0;
      let c = 0;
      for (let g = 0; g < bb.G; g++) {
        r += raise[g] * bb.bucketW[g];
        c += cj[g] * bb.bucketW[g];
      }
      out.allin = { fold: r3(r > 0 ? 1 - c / r : 0), call: r3(r > 0 ? c / r : 0) };
    }
  }
  return out;
}

/** Share of the villain's strongest hands (above the nut threshold) that the hero's cards remove. */
function blockerShare(combo: number, opp: SideData, vr: Float64Array, thr: number, strength: (c: number) => number): Record<string, number | string> {
  const [h1, h2] = COMBO_CARDS[combo];
  let strong = 0;
  let blocked = 0;
  for (let j = 0; j < opp.n; j++) {
    const c = opp.combo[j];
    if (strength(c) < thr || vr[j] <= 0) continue;
    strong += vr[j];
    const [a, b] = COMBO_CARDS[c];
    if (a === h1 || a === h2 || b === h1 || b === h2) blocked += vr[j];
  }
  const share = strong > 0 ? blocked / strong : 0;
  // Which hero card does most of the blocking (by rank), for the explanation.
  const card = [h1, h2].sort((x, y) => rankOf(y) - rankOf(x) || suitOf(x) - suitOf(y))[0];
  return { share: r3(share), card: '23456789TJQKA'[rankOf(card)] + 'cdhs'[suitOf(card)] };
}

// ---------------------------------------------------------------------------------------------
// Reasons

function sizeWord(label: string): string {
  const m = label.match(/(\d+)%/);
  return m ? `${m[1]}%` : label.toLowerCase();
}

function buildReasons(
  spot: Spot,
  sol: FlopSolution,
  ref: NodeRef,
  he: HeroEval,
  actions: ActionEval[],
  bestId: ActionId,
  facts: SpotFacts,
  villainResponse: Record<string, Record<string, number>>,
  villainName: string,
): Reason[] {
  const out: Reason[] = [];
  const heroName = spot.hero === spot.opener ? spot.opener : 'BB';
  const re = facts.rangeEquity!;
  const ns = facts.nutShare!;
  const best = actions.find((a) => a.id === bestId)!;
  const second = actions.find((a) => a.id !== bestId);
  const group = facts.heroHandGroup as HandGroup;
  const hand = he.hc.label;
  const rangeDiff = re.hero - re.villain;
  const scope = ref.node === 'flop_cbet' ? 'flop' : 'node';
  const facingAllin = ref.node === 'flop_ip_vs_xr' && sol.tree.bets[ref.k]!.bbActs[ref.ai].action.kind === 'allin';
  const base = { hero: heroName, villain: villainName, heroEq: pct(re.hero), villainEq: pct(re.villain), heroNut: pct(ns.hero), villainNut: pct(ns.villain) };

  // 1. Range advantage.
  out.push({
    key: Math.abs(rangeDiff) < 0.04 ? `range_even_${scope}` : rangeDiff > 0 ? `range_adv_hero_${scope}` : `range_adv_villain_${scope}`,
    vars: base,
    level: 'short',
  });
  // 2. Nut advantage.
  const hi = Math.max(ns.hero, ns.villain);
  const lo = Math.min(ns.hero, ns.villain);
  const nutEven = hi - lo < 0.02 || (lo > 0 && hi / lo < 1.25);
  out.push({ key: nutEven ? 'nut_even' : ns.hero > ns.villain ? 'nut_adv_hero' : 'nut_adv_villain', vars: base, level: 'short' });

  // 3. The hand and what it wants.
  const eq = facts.heroEquity as number;
  const eqC = facts.heroEquityVsContinue as number | undefined;
  out.push({
    key: `plan_${planVariant(facts.handPlan as string, group, bestId, eq, facingAllin)}`,
    vars: { hand, group, eq: pct(eq), eqC: eqC !== undefined ? pct(eqC) : pct(eq), villain: villainName, best: best.label, pctl: pct(he.pct) },
    level: 'short',
  });

  // 4. Node-specific: why this action / size, and what the villain does.
  const evOf = (id: ActionId) => actions.find((a) => a.id === id)?.ev ?? 0;
  if (ref.node === 'flop_cbet') {
    const betIds = sol.tree.ipActs.filter((a) => a.action.kind === 'bet' || a.action.kind === 'allin').map((a) => a.id);
    const bestBet = betIds.reduce((b, id) => (evOf(id) > evOf(b) ? id : b), betIds[0]);
    const vr = villainResponse[bestBet] ?? {};
    const vh = (facts.villainResponseVsHand as Record<string, Record<string, number>>)[bestBet] ?? {};
    const raiseShare = (vr['raise:3x'] ?? 0) + (vr.allin ?? 0);
    const label = sol.tree.ipActs.find((a) => a.id === bestBet)!.label;
    const common = {
      size: sizeWord(label),
      fold: pct(vr.fold ?? 0),
      call: pct(vr.call ?? 0),
      raise: pct(raiseShare),
      foldHand: pct(vh.fold ?? 0),
      evBest: sbb(best.ev),
      evCheck: sbb(evOf('check')),
      evBet: sbb(evOf(bestBet)),
      diff: bb2(Math.abs(evOf(bestBet) - evOf('check'))),
      villain: villainName,
      eqC: eqC !== undefined ? pct(eqC) : pct(eq),
      eq: pct(eq),
    };
    if (bestId === 'check') out.push({ key: 'cbet_check', vars: common, level: 'short' });
    else out.push({ key: bestId === 'bet:small' ? 'cbet_small' : bestId === 'bet:large' ? 'cbet_large' : bestId === 'allin' ? 'cbet_allin' : 'cbet_medium', vars: common, level: 'short' });
    out.push({ key: 'villain_vs_size', vars: common, level: 'short' });
    // Size comparison in detail.
    const sizes = betIds.map((id) => {
      const r = villainResponse[id] ?? {};
      return `${sizeWord(sol.tree.ipActs.find((a) => a.id === id)!.label)}: folds ${pct(r.fold ?? 0)}%, calls ${pct(r.call ?? 0)}%, raises ${pct((r['raise:3x'] ?? 0) + (r.allin ?? 0))}%`;
    });
    out.push({ key: 'villain_by_size', vars: { list: sizes.join('; '), villain: villainName }, level: 'detail' });
    const agg = facts.nodeAggregate as Record<string, number>;
    out.push({
      key: 'range_strategy',
      vars: {
        hero: heroName,
        bet: pct(1 - (agg.check ?? 0)),
        mix: sol.tree.ipActs.filter((a) => a.id !== 'check').map((a) => `${sizeWord(a.label)} ${pct(agg[a.id] ?? 0)}%`).join(', '),
        target: pct(sol.facts.targetBet),
      },
      level: 'detail',
    });
  } else if (ref.node === 'flop_bb_vs_cbet') {
    const B = sol.tree.bets[ref.k]!;
    // The raise the numbers refer to: the best action if it is aggressive, else the 3x raise when offered.
    const raiseId = bestId === 'allin' || bestId.startsWith('raise') ? bestId : B.bbActs.some((a) => a.id === 'raise:3x') ? 'raise:3x' : 'allin';
    const ai = B.bbActs.findIndex((a) => a.id === raiseId);
    const r = villainResponse[raiseId] ?? {};
    const vh = (facts.villainResponseVsHand as Record<string, Record<string, number>>)[raiseId] ?? {};
    const eqRaise = ai >= 0 ? (he.bbd!.eqCont[ref.k][ai] ?? he.bbd!.eqJam[ref.k][ai]) : null;
    const eqVsJam = ai >= 0 && raiseId !== 'allin' ? he.bbd!.eqJam[ref.k][ai] : null;
    const common = {
      opener: spot.opener,
      size: sizeWord(B.act.label),
      toCall: bb1(spot.toCall),
      pot: bb1(spot.pot),
      potOdds: pct((facts.potOdds as number) ?? 0),
      eq: pct(eq),
      eqC: eqRaise !== null && eqRaise !== undefined ? pct(eqRaise) : pct(eq),
      realised: pct(realisedShare(sol, ref, he)),
      foldVsRaise: pct(vh.fold ?? r.fold ?? 0),
      callVsRaise: pct(vh.call ?? r.call ?? 0),
      jamVsRaise: pct(vh.allin ?? r.allin ?? 0),
      raiseTo: bb1(B.bbActs[ai]?.action.to ?? 0),
      evCall: sbb(evOf('call')),
      evBest: sbb(best.ev),
      eqJ: eqVsJam !== null && eqVsJam !== undefined ? pct(eqVsJam) : 0,
    };
    const full = realisedShare(sol, ref, he) >= 0.995; // hands that realise all their equity (or more) get no discount wording
    const key = bestId === 'fold' ? (full ? 'bb_fold_full' : 'bb_fold') : bestId === 'call' ? (full ? 'bb_call_full' : 'bb_call') : bestId === 'allin' ? 'bb_jam' : eqVsJam !== null && eqVsJam !== undefined && (vh.allin ?? r.allin ?? 0) >= 0.01 ? 'bb_raise_jam' : 'bb_raise';
    out.push({ key, vars: common, level: 'short' });
    out.push({ key: 'pot_odds', vars: common, level: bestId === 'fold' || bestId === 'call' ? 'short' : 'detail' });
    out.push({ key: raiseId === 'allin' ? 'ip_vs_jam' : 'ip_vs_raise', vars: common, level: 'detail' });
  } else {
    const B = sol.tree.bets[ref.k]!;
    const X = B.xr[ref.ai]!;
    const facingJam = B.bbActs[ref.ai].id === 'allin';
    const toCall = spot.toCall;
    const vr = villainResponse.allin ?? {};
    const common = {
      opener: spot.opener,
      toCall: bb1(toCall),
      pot: bb1(spot.pot),
      potOdds: pct((facts.potOdds as number) ?? 0),
      eq: pct(eq),
      eqC: eqC !== undefined ? pct(eqC) : pct(eq),
      callJam: pct(vr.call ?? 0),
      raiseTo: bb1(X.act.action.to ?? 0),
      behind: bb1(X.called.behind),
      evBest: sbb(best.ev),
      evCall: sbb(evOf('call')),
    };
    // Folding with more equity than the price needs: the reason is realisation, so say so.
    const foldKey = facingJam ? 'xr_fold_jam' : eq >= ((facts.potOdds as number) ?? 1) ? 'xr_fold_real' : 'xr_fold';
    const key = bestId === 'fold' ? foldKey : bestId === 'call' ? (facingJam ? 'xr_call_jam' : 'xr_call') : 'xr_jam';
    out.push({ key, vars: common, level: 'short' });
    out.push({ key: 'pot_odds_xr', vars: common, level: bestId === 'fold' || bestId === 'call' ? 'short' : 'detail' });
    if (!facingJam && X.jam) out.push({ key: 'bb_vs_jam', vars: common, level: 'detail' });
  }

  // Detail: composition, SPR, EV table, blockers, board note, confidence.
  const cat = facts.categories as { hero: Record<Category, number>; villain: Record<Category, number> };
  const comp = (c: Record<Category, number>) =>
    `straights or better ${pct(c.nutted)}%, sets ${pct(c.sets)}%, two pair ${pct(c.twoPair)}%, overpairs ${pct(c.overpair)}%, top pair ${pct(c.topPair)}%, strong draws ${pct(c.draws)}%, other pairs ${pct(c.middlePair + c.weakPair)}%, nothing ${pct(c.air)}%`;
  out.push({ key: 'composition', vars: { hero: heroName, villain: villainName, heroComp: comp(cat.hero), villainComp: comp(cat.villain) }, level: 'detail' });
  const sprNow = facts.spr as number;
  const betNodes = sol.tree.ipActs.map((a, k) => ({ a, B: sol.tree.bets[k] })).filter((x) => x.B && x.a.action.kind === 'bet');
  const after = betNodes.map((x) => `${sizeWord(x.a.label)} → ${(x.B!.called.behind / x.B!.called.pot).toFixed(1)}`).join(', ');
  const sprKey = ref.node === 'flop_cbet' || ref.node === 'flop_bb_vs_cbet' ? 'spr_flop' : facingAllin ? 'spr_allin' : 'spr_raised';
  out.push({ key: sprKey, vars: { spr: sprNow.toFixed(1), after, behind: bb1(Math.min(spot.stacks[spot.opener] ?? 0, spot.stacks.BB ?? 0)), toCall: bb1(spot.toCall) }, level: 'detail' });
  out.push({
    key: 'ev_table',
    vars: { list: actions.map((a) => `${a.label} ${a.ev >= 0 ? '+' : ''}${bb2(a.ev)}bb (${pct(a.freq)}%)`).join(', ') },
    level: 'detail',
  });
  if (second) out.push({ key: 'alternative', vars: { alt: second.label, altLoss: bb2(best.ev - second.ev), best: best.label }, level: 'detail' });
  const bl = facts.blockers as { share: number; card: string };
  if (bl.share >= 0.2) out.push({ key: 'blockers', vars: { card: bl.card, share: pct(bl.share), villain: villainName }, level: 'detail' });
  // The board type's neutral description (its teaching notes can recommend a size the model does not pick here).
  const desc = BOARD_TYPES.get(sol.facts.boardType)?.description;
  if (desc) out.push({ key: 'board_note', vars: { name: boardTypeName(sol.facts.boardType), note: desc }, level: 'detail' });
  if (facts.uncertainWhy)
    out.push({
      key: `uncertain_${facts.uncertainWhy as string}`,
      vars: { osc: pct((facts.oscillation as number) ?? 0), share: pctText((facts.opponentLineShare as number) ?? 0), villain: villainName },
      level: 'detail',
    });
  if (!he.inRange) out.push({ key: 'out_of_range', vars: { hero: heroName }, level: 'detail' });
  return out;
}

/**
 * Template variant of the hand's plan, so the wording fits the chosen action: a value hand that
 * checks or calls, and a made hand without much equity that the model still bets or raises.
 */
function planVariant(plan: string, group: HandGroup, bestId: ActionId, eq: number, facingAllin: boolean): string {
  if (plan === 'value' && bestId === 'check') return 'value_check';
  if (plan === 'give_up' && bestId === 'check') return 'check_back';
  if (plan === 'value' && bestId === 'call') return facingAllin ? 'value_call_allin' : 'value_call';
  if (bestId === 'call' && group === 'air') return facingAllin ? 'bluff_catch' : 'float';
  if (isAggressive(bestId) && (group === 'medium' || group === 'weak') && eq < 0.5) return 'thin_aggr';
  if (isAggressive(bestId) && group === 'draw') return 'semi_bluff';
  return plan;
}

/** Percentage text that does not round a small non-zero share down to 0. */
const pctText = (x: number): string => (x > 0 && x < 0.01 ? 'under 1' : String(pct(x)));

/**
 * How often the opponent's average strategy takes the action that leads to this node (share of its
 * range): the raiser's bet for flop_bb_vs_cbet, the BB's raise for flop_ip_vs_xr; null at flop_cbet.
 */
export function opponentLineShare(sol: FlopSolution, ref: NodeRef): number | null {
  if (ref.node === 'flop_cbet') return null;
  const [side, f] = ref.node === 'flop_bb_vs_cbet' ? [sol.ip, sol.ipModel.bet[ref.k]] : [sol.bb, sol.bbModel.act[ref.k]![ref.ai]];
  let s = 0;
  let t = 0;
  for (let g = 0; g < side.G; g++) {
    s += f[g] * side.bucketW[g];
    t += side.bucketW[g];
  }
  return t > 0 ? s / t : 0;
}

/** The BB's realisation factor for calling (shown as "you realise about X% of your equity"). */
function realisedShare(sol: FlopSolution, ref: NodeRef, he: HeroEval): number {
  return sol.plan.bets[ref.k]!.rBb[he.rc];
}

export { DEFAULT_PARAMS };
