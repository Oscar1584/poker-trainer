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
import type { ActionEval, ActionId, Confidence, HandGroup, HistoryItem, NodeId, RangeCell, RangeDisplay, Reason, Seat, Spot, SpotFacts, StrategyResult } from '../types';
import { TURN_TAG_NAMES } from '../../core/board';
import { cardToString } from '../../core/cards';
import { classifyHand } from '../../core/handclass';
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
  type TreeSolution,
  evalBb,
  evalIp,
  extraRow,
  newBbDetail,
  newBbOut,
  newIpDetail,
  newIpOut,
  respRootValue,
  solutionKey,
  solveFlop,
} from './solve';
import { type TurnSolution, flopActionIndex, solveTurn, turnKey } from './turn';

/*
 * Postflop answers for one spot, read from the solved flop (src/strategy/postflop/solve.ts).
 * The hero's EVs are evaluated combo by combo against the opponent model the solve ended with;
 * frequencies come from those EVs (freqsFromEvs), the best action and confidence from
 * src/strategy/grade.ts, and every number the explanation quotes is stored in facts / reasons.
 */

export const TRAINED_OPENERS: readonly RfiSeat[] = ['UTG', 'HJ', 'BTN'];
const CONTENT_VERSION = (contentVersionFile as { contentVersion: string }).contentVersion;

// ---------------------------------------------------------------------------------------------
// Cache (LRU of solved flops and turns)

const CACHE_SIZE = 32;
const cache = new Map<string, FlopSolution>();
/** Turn solutions are small (about 0.3-0.6MB each); one per flop line and turn card. */
const TURN_CACHE_SIZE = 24;
const turnCache = new Map<string, TurnSolution>();

function lruGet<T>(m: Map<string, T>, key: string): T | undefined {
  const hit = m.get(key);
  if (hit !== undefined) {
    m.delete(key);
    m.set(key, hit);
  }
  return hit;
}
function lruSet<T>(m: Map<string, T>, key: string, v: T, size: number): void {
  m.set(key, v);
  while (m.size > size) m.delete(m.keys().next().value as string);
}

export function getSolution(opener: Seat, board: readonly Card[], depth = 30): FlopSolution {
  if (!TRAINED_OPENERS.includes(opener as RfiSeat)) throw new Error(`No postflop model for opener ${opener}`);
  if (board.length !== 3) throw new Error(board.length === 4 ? 'getSolution solves the flop: use getTurnSolution for the turn' : 'A postflop spot needs a flop');
  const key = solutionKey(opener, board, depth);
  const hit = lruGet(cache, key);
  if (hit) return hit;
  const sol = solveFlop(opener as RfiSeat, [...board], depth, DEFAULT_PARAMS);
  lruSet(cache, key, sol, CACHE_SIZE);
  return sol;
}

/**
 * The solved turn after a flop line ('x' = checked through, else the raiser's flop bet id, called),
 * from the cached flop solution. Cached per (opener, flop, line, turn card).
 */
export function getTurnSolution(opener: Seat, flop: readonly Card[], line: string, turn: Card, depth = 30): TurnSolution {
  const key = turnKey(opener, flop, line, turn, depth);
  const hit = lruGet(turnCache, key);
  if (hit) return hit;
  const fs = getSolution(opener, flop, depth);
  const ts = solveTurn(fs, line, turn, depth, DEFAULT_PARAMS);
  lruSet(turnCache, key, ts, TURN_CACHE_SIZE);
  return ts;
}

export function clearSolutionCache(): void {
  cache.clear();
  turnCache.clear();
}

// ---------------------------------------------------------------------------------------------
// Node location

/**
 * Decision levels of a tree (see tree.ts): the bettor's first decision (root), the responder facing
 * a bet (resp), the bettor facing a raise (xr) and the responder facing the bettor's all-in over its
 * raise (jam).
 */
export type Level = 'root' | 'resp' | 'xr' | 'jam';

export interface NodeRef {
  node: NodeId;
  /** Index of the bettor's action in tree.ipActs (-1 at the root). */
  k: number;
  /** Index of the responder's raise in the bet node's actions (-1 at the root and resp levels). */
  ai: number;
  /** Decision level; defaults from the flop node id (flop_cbet root, flop_bb_vs_cbet resp, flop_ip_vs_xr xr). */
  level?: Level;
}

export const levelOf = (ref: NodeRef): Level =>
  ref.level ?? (ref.node === 'flop_cbet' ? 'root' : ref.node === 'flop_bb_vs_cbet' ? 'resp' : 'xr');

const actId = (a: { kind: string; size?: string }): string => (a.kind === 'bet' || a.kind === 'raise' ? `${a.kind}:${a.size}` : a.kind);

type Item = { seat: Seat; action: { kind: string; size?: string } };

/** The node of a tree after the street's items from the tree root on (the BB's check excluded when the bettor is the raiser). */
function locateIn(tree: TreeSolution['tree'], items: readonly Item[], what: string): NodeRef {
  const t = tree;
  const nodes = t.nodes;
  if (!items.length) return { node: nodes.root, k: -1, ai: -1, level: 'root' };
  const k = t.ipActs.findIndex((a) => a.id === actId(items[0].action));
  if (k < 0 || !t.bets[k] || items[0].seat !== t.first) throw new Error(`Unknown ${what} action ${actId(items[0].action)}`);
  if (items.length === 1) return { node: nodes.resp, k, ai: -1, level: 'resp' };
  const B = t.bets[k]!;
  const ai = B.bbActs.findIndex((a) => a.id === actId(items[1].action));
  if (ai < 0 || !B.xr[ai]) throw new Error(`This ${what} line is not a decision node (${actId(items[1].action)})`);
  if (items.length === 2) return { node: nodes.xr, k, ai, level: 'xr' };
  const X = B.xr[ai]!;
  if (items.length === 3 && X.jam && actId(items[2].action) === X.jam.act.id) return { node: nodes.jam, k, ai, level: 'jam' };
  throw new Error(`This ${what} line is not a decision node`);
}

/** Find the node of a flop history (items after the preflop). */
export function locate(sol: FlopSolution, flopItems: readonly Item[]): NodeRef {
  if (!flopItems.length || flopItems[0].seat !== 'BB' || flopItems[0].action.kind !== 'check') throw new Error('The flop model needs the BB to check first');
  return locateIn(sol.tree, flopItems.slice(1), 'flop');
}

/** The flop line of a history before the turn: 'x' or the raiser's called bet id. Throws for lines the turn model does not cover. */
export function flopLineOf(opener: Seat, flopItems: readonly Item[]): string {
  const f = flopItems;
  if (f.length < 2 || f[0].seat !== 'BB' || f[0].action.kind !== 'check' || f[1].seat !== opener) throw new Error('The turn model needs a flop where the BB checks and the raiser acts');
  if (f.length === 2 && f[1].action.kind === 'check') return 'x';
  if (f.length === 3 && f[1].action.kind === 'bet' && f[2].seat === 'BB' && f[2].action.kind === 'call') return actId(f[1].action);
  if (f.some((h) => h.seat === 'BB' && (h.action.kind === 'raise' || h.action.kind === 'allin'))) throw new Error('Turn lines after a flop check-raise are not modelled');
  throw new Error('This flop line does not reach the turn in the model');
}

/** The tree and node of a turn history (items on the turn). */
export function locateTurn(ts: TurnSolution, turnItems: readonly Item[]): { sol: TreeSolution; ref: NodeRef } {
  if (ts.barrel) {
    if (!turnItems.length || turnItems[0].seat !== 'BB' || turnItems[0].action.kind !== 'check') throw new Error('After a called flop bet the BB checks the turn in the model (no lead)');
    return { sol: ts.barrel, ref: locateIn(ts.barrel.tree, turnItems.slice(1), 'turn') };
  }
  if (turnItems.length && turnItems[0].seat === 'BB' && turnItems[0].action.kind === 'check') return { sol: ts.delay!, ref: locateIn(ts.delay!.tree, turnItems.slice(1), 'turn') };
  return { sol: ts.probe!, ref: locateIn(ts.probe!.tree, turnItems, 'turn') };
}

/** Solution and node of any modelled postflop history (flop or turn board). */
export function locateSpot(opener: Seat, board: readonly Card[], history: readonly HistoryItem[], depth = 30): { sol: TreeSolution; ref: NodeRef; turn: TurnSolution | null } {
  const flopItems = history.filter((h) => h.street === 'flop');
  if (board.length === 3) {
    const sol = getSolution(opener, board, depth);
    return { sol, ref: locate(sol, flopItems), turn: null };
  }
  if (board.length !== 4) throw new Error('The postflop model answers flop and turn spots');
  const line = flopLineOf(opener, flopItems);
  const ts = getTurnSolution(opener, board.slice(0, 3), line, board[3], depth);
  const { sol, ref } = locateTurn(ts, history.filter((h) => h.street === 'turn'));
  return { sol, ref, turn: ts };
}

// ---------------------------------------------------------------------------------------------
// Per-combo strategy views

const scaleByBucket = (side: SideData, f: Float64Array | null): Float64Array =>
  f ? Float64Array.from(side.w, (w, i) => w * f[side.bucket[i]]) : side.w.slice();

/** The bettor's joint table for its all-in over the responder's raise (bet x that answer), per bettor bucket. */
function jamTable(sol: TreeSolution, ref: NodeRef): Float64Array {
  const X = sol.tree.bets[ref.k]!.xr[ref.ai]!;
  const o = X.ipActs.findIndex((a) => a.action.kind === 'allin');
  return sol.ipModel.xr[ref.k][ref.ai]![o];
}

/**
 * Arriving weight per entry of the acting side at a node. Earlier actions on the street use the
 * averaged strategies the solve ends with (the same opponent models the EVs use), so ranges, facts
 * and EVs agree: the bettor's range that bet = range x its average frequency for that bet.
 */
export function heroReach(sol: TreeSolution, ref: NodeRef): Float64Array {
  switch (levelOf(ref)) {
    case 'root':
      return sol.ip.w.slice();
    case 'resp':
      return scaleByBucket(sol.bb, sol.respReach);
    case 'xr':
      return scaleByBucket(sol.ip, sol.ipModel.bet[ref.k]);
    case 'jam':
      return scaleByBucket(sol.bb, sol.bbModel.act[ref.k]![ref.ai]);
  }
}

/** The opponent's range at the node, per entry of the opponent's side (from the averaged strategies). */
export function villainReach(sol: TreeSolution, ref: NodeRef): Float64Array {
  switch (levelOf(ref)) {
    case 'root':
      return scaleByBucket(sol.bb, sol.respReach);
    case 'resp':
      return scaleByBucket(sol.ip, sol.ipModel.bet[ref.k]);
    case 'xr':
      return scaleByBucket(sol.bb, sol.bbModel.act[ref.k]![ref.ai]);
    case 'jam':
      return scaleByBucket(sol.ip, jamTable(sol, ref));
  }
}

/** Node arrays (acts, EVs, freqs) of the acting side. */
export function nodeArrays(sol: TreeSolution, ref: NodeRef) {
  switch (levelOf(ref)) {
    case 'root':
      return sol.cbet;
    case 'resp':
      return sol.bbVs[ref.k]!;
    case 'xr':
      return sol.ipVsXr[ref.k][ref.ai]!;
    case 'jam':
      return sol.bbVsJam[ref.k][ref.ai]!;
  }
}

export const heroSide = (ref: NodeRef): 'ip' | 'bb' => {
  const l = levelOf(ref);
  return l === 'resp' || l === 'jam' ? 'bb' : 'ip';
};

/** Seat of the acting player at a node. */
export const actingSeat = (sol: TreeSolution, ref: NodeRef): Seat => (heroSide(ref) === 'ip' ? sol.tree.first : sol.tree.resp);

/** Aggregate action shares of the acting side at a node. */
export function nodeAggregate(sol: TreeSolution, ref: NodeRef): Record<ActionId, number> {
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
  const { sol, ref } = locateSpot(req.opener, req.board, req.postflopHistory, req.depth);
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

/** The hero row for a combo: its stored row, or an exact row when it is outside the side's range. */
function heroRow(sol: TreeSolution, sideKey: 'ip' | 'bb', combo: number): { row: Row; group: number; pct: number; hc: HandClass; inRange: boolean } {
  const side = sol[sideKey];
  const i = side.loc[combo];
  if (i >= 0) return { row: { E: side.E, C: side.C, off: i * side.Gopp, rc: side.rc[i] }, group: side.group[i], pct: side.pct[i], hc: side.hc[i], inRange: true };
  const x = extraRow(sol, sideKey, combo);
  return { row: x, group: x.group, pct: x.pct, hc: x.hc, inRange: false };
}

/**
 * The responder's EV of letting the bettor act first, for a row of the responder in `tree`: used for
 * the BB's check at the turn probe node (its value in the delay tree, with its best answers there).
 */
export function checkIntoValue(tree: TreeSolution, row: Row): number {
  const plan = tree.plan;
  const out = newBbOut(plan);
  evalBb(plan, row, tree.bb.Gopp, tree.ipModel, out);
  const best = plan.bets.map((bp, k) => (bp ? Math.max(...out.vs[k]!) : 0));
  return respRootValue(plan, row, tree.bb.Gopp, tree.ipModel, best);
}

/** The acting player's EVs at a node for one combo (by legal action id), relative to folding now. */
function evaluateHero(sol: TreeSolution, ref: NodeRef, combo: number): HeroEval {
  const sideKey = heroSide(ref);
  const side = sol[sideKey];
  const { row, group, pct: pctl, hc, inRange } = heroRow(sol, sideKey, combo);
  const evById = new Map<ActionId, number>();
  const plan = sol.plan;
  const level = levelOf(ref);
  if (sideKey === 'ip') {
    const out = newIpOut(plan);
    const d = newIpDetail();
    evalIp(plan, row, side.Gopp, sol.bbModel, out, d, sol.respReach);
    if (level === 'root') {
      sol.tree.ipActs.forEach((a, k) => evById.set(a.id, out.cbet[k]));
      if (sol.checkInto) evById.set('check', checkIntoValue(sol.checkInto, row));
    } else {
      const X = sol.tree.bets[ref.k]!.xr[ref.ai]!;
      X.ipActs.forEach((a, o) => evById.set(a.id, out.xr[ref.k][ref.ai]![o]));
    }
    return { evById, group, rc: row.rc, eqAll: d.eqAll, pct: pctl, hc, ipd: d, inRange };
  }
  const out = newBbOut(plan);
  const d = newBbDetail();
  evalBb(plan, row, side.Gopp, sol.ipModel, out, d);
  if (level === 'resp') sol.tree.bets[ref.k]!.bbActs.forEach((a, x) => evById.set(a.id, out.vs[ref.k]![x]));
  else {
    const J = sol.tree.bets[ref.k]!.xr[ref.ai]!.jam!;
    const jam = out.jam[ref.k][ref.ai]!;
    J.bbActs.forEach((a) => evById.set(a.id, a.action.kind === 'fold' ? jam[0] : jam[1]));
  }
  return { evById, group, rc: row.rc, eqAll: d.eqAll, pct: pctl, hc, bbd: d, inRange };
}

/** The opponent's per-bucket weights at a node (its range there, as a multiplier of its whole range). */
function villainTable(sol: TreeSolution, ref: NodeRef): Float64Array | null {
  switch (levelOf(ref)) {
    case 'root':
      return sol.respReach;
    case 'resp':
      return sol.ipModel.bet[ref.k];
    case 'xr':
      return sol.bbModel.act[ref.k]![ref.ai];
    case 'jam':
      return jamTable(sol, ref);
  }
}

/** Range equity of the acting side's node range vs the opponent model (bucket tables), from the matrices. */
function nodeRangeEquity(sol: TreeSolution, ref: NodeRef): number {
  const sideKey = heroSide(ref);
  const side = sol[sideKey];
  const reach = heroReach(sol, ref);
  const f = villainTable(sol, ref) ?? new Float64Array(side.Gopp).fill(1);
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

/** Made-hand strength on the board (the ordering used for the nut threshold). */
const strengthNowOf = (sol: TreeSolution) => (c: number): number => sol.strengthNow[c];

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

function isUncertainRule(sol: TreeSolution, ref: NodeRef, group: HandGroup, turn: TurnSolution | null): string | null {
  const facing = levelOf(ref) === 'xr' ? (sol.tree.bets[ref.k]!.bbActs[ref.ai].action.kind === 'allin' ? 'allin' : 'raise') : undefined;
  for (const r of sol.params.confidence.uncertain) {
    if ((r.flopLine || r.turnTag) && !turn) continue;
    if (r.flopLine && r.flopLine !== turn!.line) continue;
    if (r.turnTag && r.turnTag !== turn!.turnFacts.conceptTag) continue;
    if (r.node && r.node !== ref.node) continue;
    if (r.boardType && r.boardType !== sol.facts.boardType) continue;
    if (r.opener && r.opener !== sol.tree.opener) continue;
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

/** Rules that describe a weakness of a whole line; they only flag hands whose decision is not clear-cut. */
const LINE_RULES: ReadonlySet<string> = new Set(['turn_probe']);

interface Located {
  sol: TreeSolution;
  ref: NodeRef;
  turn: TurnSolution | null;
  heroIsIp: boolean;
  combo: number;
  he: HeroEval;
  actions: ActionEval[];
  bestId: ActionId;
}

/** Locate the spot, check the hero seat and evaluate the hero's options (EVs, frequencies, best). */
function evaluateSpot(spot: Spot): Located {
  const { sol, ref, turn } = locateSpot(spot.opener, spot.board, spot.history, spot.depth);
  if (ref.node !== spot.node) throw new Error(`Spot history leads to ${ref.node}, not ${spot.node}`);
  const heroIsIp = heroSide(ref) === 'ip';
  if (spot.hero !== actingSeat(sol, ref)) throw new Error('Hero seat does not match the node');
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
  return { sol, ref, turn, heroIsIp, combo, he, actions, bestId };
}

/**
 * Just the acting player's options for a spot (EVs, EV-derived frequencies, best first), without
 * facts, reasons or range grids: the cheap call for sampling a villain's action in a full hand.
 * Same numbers as postflopStrategyLocal(spot).actions.
 */
export function postflopActionsLocal(spot: Spot): { actions: ActionEval[]; bestId: ActionId } {
  const { actions, bestId } = evaluateSpot(spot);
  return { actions, bestId };
}

/**
 * The model's answer for a flop or turn spot, from the acting player's point of view (the spot's
 * hero is whoever acts at the node: the raiser or the BB). Deterministic for a given content version.
 * Untrained follow-up decisions are answered too when they are nodes of a modelled tree: the BB
 * facing the raiser's all-in over its check-raise (node id flop_bb_vs_cbet / turn_bb_vs_barrel), the
 * BB facing a raise of its turn probe (turn_bb_probe) and the raiser facing the BB's all-in over
 * that raise (turn_ip_vs_probe). result.actions[].freq is the model's frequency for the hero's exact combo.
 */
export function postflopStrategyLocal(spot: Spot): StrategyResult {
  const { sol, ref, turn, heroIsIp, combo, he, actions, bestId } = evaluateSpot(spot);
  const group = GROUPS[he.group];
  const level = levelOf(ref);

  // Confidence: from the EV gap, overridden for flagged weak spots of the model.
  let confidence: Confidence = confidenceFromGap(actions, spot.pot);
  const osc = level === 'root' ? sol.flags.oscCbet : level === 'resp' ? sol.flags.oscBb[ref.k] : level === 'xr' ? sol.flags.oscXr[ref.k][ref.ai] : 0;
  const agg = nodeAggregate(sol, ref);
  let uncertainWhy: string | null = isUncertainRule(sol, ref, group, turn);
  // Range-level c-bet flags only touch the part of this hand's decision they are about: a size flag
  // needs the top two options to be bet sizes, a bet-frequency flag needs bet vs check to be close.
  if (uncertainWhy === 'anchor_size' && !topTwoAreSizes(actions)) uncertainWhy = null;
  if (uncertainWhy === 'turn_anchor_freq' && (level !== 'root' || betVsCheckClear(actions, spot.pot))) uncertainWhy = null;
  if (uncertainWhy && LINE_RULES.has(uncertainWhy) && confidence === 'clear') uncertainWhy = null;
  if (!uncertainWhy && osc > sol.params.confidence.oscillation) uncertainWhy = 'oscillation';
  if (!uncertainWhy && level === 'root' && sol.tree.kind === 'flop') {
    const bet = 1 - (agg.check ?? 0);
    if (Math.abs(bet - sol.facts.targetBet) > sol.params.confidence.baselineDeviation && !betVsCheckClear(actions, spot.pot))
      uncertainWhy = 'baseline';
  }
  // A line the opponent model almost never takes: the range behind it is a thin estimate.
  const lineShare = opponentLineShare(sol, ref);
  if (!uncertainWhy && lineShare !== null && lineShare < sol.params.confidence.rareLine) uncertainWhy = 'rare_line';
  // On the turn, the same for the flop line that led here (either player's flop action).
  const flopLineShare = turn ? Math.min(turn.lineShare.ip, turn.lineShare.bb) : null;
  if (!uncertainWhy && turn && (turn.thinLine || flopLineShare! < sol.params.confidence.rareLine)) uncertainWhy = 'rare_flop_line';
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
  const villainName = seatName(heroIsIp ? sol.tree.resp : sol.tree.first);
  const first = sol.tree.first;
  const resp = sol.tree.resp;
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
  };
  if (!turn) {
    facts.flopRangeEquity = { [first]: r3(sol.facts.rangeEquityIp), [resp]: r3(1 - sol.facts.rangeEquityIp) };
    facts.flopNutShare = { [first]: r3(sol.facts.nutShareIp), [resp]: r3(sol.facts.nutShareBb) };
  }
  Object.assign(facts, {
    twoPairPlus: { hero: r3(twoPairPlus(side, hr)), villain: r3(twoPairPlus(opp, vr)) },
    categories: { hero: categoryShares(side, hr), villain: categoryShares(opp, vr) },
    groups: { hero: groupShares(side, hr), villain: groupShares(opp, vr) },
    nodeAggregate: Object.fromEntries(Object.entries(agg).map(([k, v]) => [k, r3(v)])),
    targetBetFrequency: r3(sol.facts.targetBet),
    oscillation: r3(osc),
    model: 'model-v1',
  });
  if (uncertainWhy) facts.uncertainWhy = uncertainWhy;
  if (lineShare !== null) facts.opponentLineShare = r3(lineShare);
  if (spot.toCall > 0) facts.potOdds = r3(spot.toCall / (spot.pot + spot.toCall));
  const cont = heroEquityVsContinue(he, ref, bestId, sol);
  if (cont !== null) facts.heroEquityVsContinue = r3(cont);
  facts.villainResponseVsHand = responseVsHand(he, ref, sol);
  if (level === 'root') {
    const m: Record<string, number> = {};
    sol.tree.ipActs.forEach((a, k) => {
      const e = he.ipd!.eqCall[k];
      if (sol.tree.bets[k] && Number.isFinite(e)) m[a.id] = r3(e);
    });
    facts.eqVsCall = m;
    if (turn) {
      // On the turn the responder often raises all-in rather than calls: also the equity against every hand that continues.
      const mc: Record<string, number> = {};
      sol.tree.ipActs.forEach((a, k) => {
        const e = he.ipd!.eqCont[k];
        if (sol.tree.bets[k] && Number.isFinite(e)) mc[a.id] = r3(e);
      });
      facts.eqVsCont = mc;
    }
  }
  facts.blockers = blockerShare(combo, opp, vr, thr, strength);
  if (turn) Object.assign(facts, turnFactsFor(spot, turn, sol, heroIsIp, flopLineShare!));
  if (level === 'root' && sol.checkInto) facts.ifCheck = ifCheckFacts(sol.checkInto);

  const villainResponse = villainResponseAgg(sol, ref);
  const reasons = turn
    ? buildTurnReasons(spot, sol, ref, he, actions, bestId, facts, villainResponse, villainName)
    : buildReasons(spot, sol, ref, he, actions, bestId, facts, villainResponse, villainName);

  // ---- display
  const arr = nodeArrays(sol, ref);
  const labels = rangeLabels(spot, sol, ref, turn);
  const display = {
    hero: rangeDisplay(side, hr, labels.hero, { ids: arr.acts.map((a) => a.id), freq: arr.freq }, spot.board),
    villain: rangeDisplay(opp, vr, labels.villain, null, [...spot.board, ...spot.heroCards]),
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

/** Seat name used in explanations ("BB" or the opener's seat). */
const seatName = (s: Seat): string => s;

/** Labels of the range grids. */
function rangeLabels(spot: Spot, sol: TreeSolution, ref: NodeRef, turn: TurnSolution | null): { hero: string; villain: string } {
  const level = levelOf(ref);
  const t = sol.tree;
  const first = t.first;
  const resp = t.resp;
  const bet = ref.k >= 0 ? actionShort(t.ipActs[ref.k].label) : '';
  const raise = ref.ai >= 0 ? t.bets[ref.k]!.bbActs[ref.ai] : null;
  if (!turn) {
    if (level === 'root') return { hero: `${spot.opener} range on the flop (after the BB checks)`, villain: 'BB range (checked)' };
    if (level === 'resp') return { hero: `BB range facing ${bet}`, villain: `${spot.opener} range that bet ${bet}` };
    if (level === 'xr')
      return {
        hero: `${spot.opener} range after betting ${bet} and facing the ${raise!.id === 'allin' ? 'all-in' : 'raise'}`,
        villain: `BB range that ${raise!.id === 'allin' ? 'went all-in' : 'check-raised'}`,
      };
    return { hero: `BB range after check-raising ${bet}, facing the all-in`, villain: `${spot.opener} range that went all-in over the raise` };
  }
  const line = turn.line === 'x' ? 'after the flop checked through' : `after a ${sizeLabelOf(turn)} flop bet and a call`;
  const firstChecked = t.kind === 'probe' ? '' : ', BB checked';
  if (level === 'root') return { hero: `${first} range on the turn (${line}${firstChecked})`, villain: `${resp} range${t.kind === 'probe' ? '' : ' (checked)'}` };
  if (level === 'resp') return { hero: `${resp} range facing a ${bet} turn bet`, villain: `${first} range that bet ${bet}` };
  if (level === 'xr')
    return {
      hero: `${first} range after betting ${bet} and facing the ${raise!.id === 'allin' ? 'all-in' : 'raise'}`,
      villain: `${resp} range that ${raise!.id === 'allin' ? 'went all-in' : 'raised'}`,
    };
  return { hero: `${resp} range after raising, facing the all-in`, villain: `${first} range that went all-in over the raise` };
}

/** "33%" for the flop bet of a turn solution's line. */
function sizeLabelOf(turn: TurnSolution): string {
  const fs = getSolution(turn.opener, turn.flop, turn.depth);
  const k = flopActionIndex(fs, turn.line);
  return sizeWord(fs.tree.ipActs[k].label);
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
  switch (levelOf(ref)) {
    case 'root':
      return he.eqAll;
    case 'resp':
      return he.bbd!.eqBet[ref.k];
    case 'xr':
      return he.ipd!.eqXr[ref.k][ref.ai] ?? he.eqAll;
    case 'jam':
      return he.bbd!.eqJam[ref.k][ref.ai] ?? he.eqAll;
  }
}

/** Equity vs the range that continues: the responder's calls for a bet, the bettor's continuing range vs a raise, the responder's call of an all-in. */
function heroEquityVsContinue(he: HeroEval, ref: NodeRef, bestId: ActionId, sol: TreeSolution): number | null {
  const level = levelOf(ref);
  if (level === 'root') {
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
    // On the turn the responder often raises all-in rather than calls: quote the whole continuing range.
    const e = sol.tree.street === 'turn' ? d.eqCont[k] : d.eqCall[k];
    return Number.isFinite(e) ? e : null;
  }
  if (level === 'resp') {
    const d = he.bbd!;
    const B = sol.tree.bets[ref.k]!;
    const ai = B.bbActs.findIndex((a) => a.id === 'raise:3x');
    const aj = B.bbActs.findIndex((a) => a.id === 'allin');
    const e = (ai >= 0 ? d.eqCont[ref.k][ai] : null) ?? (aj >= 0 ? d.eqCont[ref.k][aj] : null);
    return e ?? null;
  }
  if (level === 'jam') return null;
  const e = he.ipd!.eqXrJam[ref.k][ref.ai];
  return e ?? null;
}

/** Villain answers seen by this exact hand (card removal), for quoting. */
function responseVsHand(he: HeroEval, ref: NodeRef, sol: TreeSolution): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  const level = levelOf(ref);
  if (level === 'root') {
    sol.tree.ipActs.forEach((a, k) => {
      const B = sol.tree.bets[k];
      const r = he.ipd!.resp[k];
      if (!B || !r) return;
      out[a.id] = Object.fromEntries(B.bbActs.map((x, i) => [x.id, r3(r[i])]));
    });
  } else if (level === 'resp') {
    const B = sol.tree.bets[ref.k]!;
    B.bbActs.forEach((x, ai) => {
      const X = B.xr[ai];
      const r = he.bbd!.ipResp[ref.k][ai];
      if (!X || !r) return;
      out[x.id] = Object.fromEntries(X.ipActs.map((o, i) => [o.id, r3(r[i])]));
    });
  } else if (level === 'xr') {
    const q = he.ipd!.jamCall[ref.k][ref.ai];
    if (q !== null && q !== undefined) out.allin = { fold: r3(1 - q), call: r3(q) };
  }
  return out;
}

/** Total of a per-bucket table weighted by a side's bucket weights (and an optional reach per bucket). */
function bucketTotal(side: SideData, f: Float64Array | null, reach: Float64Array | null = null): number {
  let s = 0;
  for (let g = 0; g < side.G; g++) s += (f ? f[g] : 1) * (reach ? reach[g] : 1) * side.bucketW[g];
  return s;
}

/** Villain answers across the villain's whole range at the node (the opponent model the EVs use). */
function villainResponseAgg(sol: TreeSolution, ref: NodeRef): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  const level = levelOf(ref);
  if (level === 'root') {
    const bb = sol.bb;
    const tot = bucketTotal(bb, sol.respReach);
    sol.tree.ipActs.forEach((a, k) => {
      const B = sol.tree.bets[k];
      if (!B) return;
      const acts = sol.bbModel.act[k]!;
      const row: Record<string, number> = {};
      B.bbActs.forEach((x, ai) => {
        // The responder tables are joint with the reach (delay tree), so the plain sum is the share.
        row[x.id] = r3(tot > 0 ? bucketTotal(bb, acts[ai]) / tot : 0);
      });
      out[a.id] = row;
    });
  } else if (level === 'resp') {
    const ip = sol.ip;
    const B = sol.tree.bets[ref.k]!;
    const reach = bucketTotal(ip, sol.ipModel.bet[ref.k]);
    B.bbActs.forEach((x, ai) => {
      const X = B.xr[ai];
      const tabs = sol.ipModel.xr[ref.k][ai];
      if (!X || !tabs) return;
      out[x.id] = Object.fromEntries(X.ipActs.map((o, oi) => [o.id, r3(reach > 0 ? bucketTotal(ip, tabs[oi]) / reach : 0)]));
    });
  } else if (level === 'xr') {
    const bb = sol.bb;
    const cj = sol.bbModel.callJam[ref.k][ref.ai];
    if (cj) {
      const r = bucketTotal(bb, sol.bbModel.act[ref.k]![ref.ai]);
      const c = bucketTotal(bb, cj);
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
  sol: TreeSolution,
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
  const level = levelOf(ref);
  const scope = level === 'root' ? 'flop' : 'node';
  const facingAllin = (level === 'xr' && sol.tree.bets[ref.k]!.bbActs[ref.ai].action.kind === 'allin') || level === 'jam';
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
  if (level === 'root') {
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
  } else if (level === 'resp') {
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
  } else if (level === 'jam') {
    out.push(...jamReasons(spot, sol, ref, facts, best, evOf, villainName));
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
  const sprKey = level === 'root' || level === 'resp' ? 'spr_flop' : facingAllin ? 'spr_allin' : 'spr_raised';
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

// ---------------------------------------------------------------------------------------------
// Turn facts and reasons

/** Facts only turn spots have: the turn card, what it changed and the flop line. */
function turnFactsFor(spot: Spot, ts: TurnSolution, sol: TreeSolution, heroIsIp: boolean, flopLineShare: number): SpotFacts {
  const tf = ts.turnFacts;
  const heroIsRaiser = (heroIsIp ? sol.tree.first : sol.tree.resp) === spot.opener;
  const mine = (x: number) => r3(heroIsRaiser ? x : 1 - x);
  const card = cardToString(ts.turn);
  const [hero, villain] = heroIsRaiser ? (['ip', 'bb'] as const) : (['bb', 'ip'] as const);
  const combo = comboIndex(spot.heroCards[0], spot.heroCards[1]);
  const flopClass = classifyHand(COMBO_CARDS[combo], ts.flop);
  return {
    turnCard: card,
    turnTag: tf.conceptTag,
    // Four to a flush / straight keys with the completing draws (see turnConceptTag); the text names it exactly.
    turnTagName:
      (tf.conceptTag === 'flush_completes' && !tf.tags.includes('flush_completes') && tf.tags.includes('four_flush')) ||
      (tf.conceptTag === 'straight_completes' && !tf.tags.includes('straight_completes') && tf.tags.includes('four_straight'))
        ? TURN_TAG_NAMES[tf.conceptTag === 'flush_completes' ? 'four_flush' : 'four_straight']
        : (TURN_TAG_NAMES[tf.conceptTag as keyof typeof TURN_TAG_NAMES] ?? tf.conceptTag),
    turnTags: tf.tags,
    flopLine: ts.line,
    flopLineShare: r3(flopLineShare),
    turnRangeEquity: { hero: mine(tf.rangeEquityTurn), villain: r3(1 - mine(tf.rangeEquityTurn)) },
    rangeEquityOnFlop: { hero: mine(tf.rangeEquityFlop), villain: r3(1 - mine(tf.rangeEquityFlop)) },
    nutShareOnFlop: { hero: r3(tf.nutShareFlop[hero]), villain: r3(tf.nutShareFlop[villain]) },
    nutShareOnTurn: { hero: r3(tf.nutShareTurn[hero]), villain: r3(tf.nutShareTurn[villain]) },
    heroHandClassFlop: flopClass.label,
    riverNotModelled: true,
  };
}

/** What the raiser does when the BB checks at the probe node (the delay tree's root aggregate). */
function ifCheckFacts(delay: TreeSolution): Record<string, number> {
  const agg = nodeAggregate(delay, { node: delay.tree.nodes.root, k: -1, ai: -1, level: 'root' });
  return Object.fromEntries(Object.entries(agg).map(([k, v]) => [k, r3(v)]));
}

/** Reasons for the responder facing the bettor's all-in over its own raise (fold / call; flop or turn). */
function jamReasons(spot: Spot, sol: TreeSolution, ref: NodeRef, facts: SpotFacts, best: ActionEval, evOf: (id: ActionId) => number, villainName: string): Reason[] {
  void ref;
  const vars = {
    villain: villainName,
    toCall: bb1(spot.toCall),
    pot: bb1(spot.pot),
    potOdds: pct((facts.potOdds as number) ?? 0),
    eq: pct(facts.heroEquity as number),
    evCall: sbb(evOf('call')),
    evBest: sbb(best.ev),
  };
  return [
    // On the turn a called all-in realises in full, so an equal rounded equity can only be rounding.
    { key: best.id === 'call' ? 'jam_call' : sol.tree.street === 'turn' && vars.eq >= vars.potOdds ? 'jam_fold_close' : 'jam_fold', vars, level: 'short' },
    { key: 'pot_odds_jam', vars, level: 'short' },
  ];
}

/** River SPR after a bet of a tree's bet node is called. */
const sprAfterCall = (B: { called: { pot: number; behind: number } }): number => (B.called.pot > 0 ? B.called.behind / B.called.pot : 0);

function riverNote(spr: number): string {
  if (spr <= 0.05) return 'no chips are left for the river';
  if (spr < 1) return 'one river bet puts the rest in, so this call nearly commits the stack';
  if (spr < 2) return 'one river bet of about pot size gets the rest in';
  return 'there is room for a normal river bet and still some chips behind';
}

function buildTurnReasons(
  spot: Spot,
  sol: TreeSolution,
  ref: NodeRef,
  he: HeroEval,
  actions: ActionEval[],
  bestId: ActionId,
  facts: SpotFacts,
  villainResponse: Record<string, Record<string, number>>,
  villainName: string,
): Reason[] {
  const out: Reason[] = [];
  const level = levelOf(ref);
  const t = sol.tree;
  const heroName = spot.hero;
  const best = actions.find((a) => a.id === bestId)!;
  const second = actions.find((a) => a.id !== bestId);
  const group = facts.heroHandGroup as HandGroup;
  const hand = he.hc.label;
  const evOf = (id: ActionId) => actions.find((a) => a.id === id)?.ev ?? 0;
  const facingAllin = (level === 'xr' && t.bets[ref.k]!.bbActs[ref.ai].action.kind === 'allin') || level === 'jam';
  const re = facts.rangeEquity as { hero: number; villain: number };
  const ns = facts.nutShare as { hero: number; villain: number };
  const fl = facts.rangeEquityOnFlop as { hero: number; villain: number };
  const tu = facts.turnRangeEquity as { hero: number; villain: number };
  const nf = facts.nutShareOnFlop as { hero: number; villain: number };
  const nt = facts.nutShareOnTurn as { hero: number; villain: number };
  const card = facts.turnCard as string;
  const tagName = facts.turnTagName as string;

  // 1. What the turn card changed (ranges entering the turn, flop vs now), then the range at this node.
  const shift = tu.hero - fl.hero;
  const turnVars = {
    card,
    tagName,
    villain: villainName,
    eqFlop: pct(fl.hero),
    eqTurn: pct(tu.hero),
    heroNutFlop: pctText(nf.hero),
    heroNutTurn: pctText(nt.hero),
    villainNutFlop: pctText(nf.villain),
    villainNutTurn: pctText(nt.villain),
    heroEq: pct(re.hero),
    villainEq: pct(re.villain),
    heroNut: pctText(ns.hero),
    villainNut: pctText(ns.villain),
  };
  out.push({ key: Math.abs(shift) < 0.02 ? 'range_turn_same' : shift > 0 ? 'range_turn_up' : 'range_turn_down', vars: turnVars, level: 'short' });
  out.push({ key: level === 'root' ? 'nut_turn' : Math.abs(re.hero - re.villain) < 0.04 ? 'range_even_node' : re.hero > re.villain ? 'range_adv_hero_node' : 'range_adv_villain_node', vars: turnVars, level: 'short' });

  // 2. The hand and its job on this card.
  const eq = facts.heroEquity as number;
  const eqC = facts.heroEquityVsContinue as number | undefined;
  const variant = turnPlanVariant(planVariant(facts.handPlan as string, group, bestId, eq, facingAllin), bestId, eq, t.kind === 'probe' && level === 'root');
  out.push({
    key: `plan_${variant === 'float' ? 'float_turn' : variant}`,
    vars: { hand, group, eq: pct(eq), eqC: eqC !== undefined ? pct(eqC) : pct(eq), villain: villainName, best: best.label, pctl: pct(he.pct) },
    level: 'short',
  });

  // 3. Node-specific: why this action / size, what the villain does, and the river ahead.
  const sprNow = facts.spr as number;
  if (level === 'root') {
    const betIds = t.ipActs.filter((a) => a.action.kind === 'bet' || a.action.kind === 'allin').map((a) => a.id);
    const bestBet = betIds.reduce((b, id) => (evOf(id) > evOf(b) ? id : b), betIds[0]);
    const k = t.ipActs.findIndex((a) => a.id === bestBet);
    const vr = villainResponse[bestBet] ?? {};
    const vh = (facts.villainResponseVsHand as Record<string, Record<string, number>>)[bestBet] ?? {};
    const label = t.ipActs[k].label;
    const B = t.bets[k]!;
    const ifCheck = facts.ifCheck as Record<string, number> | undefined;
    const common = {
      size: bestBet === 'allin' ? 'all-in' : sizeWord(label),
      fold: pct(vr.fold ?? 0),
      call: pct(vr.call ?? 0),
      raise: pct((vr['raise:3x'] ?? 0) + (vr.allin ?? 0)),
      foldHand: pct(vh.fold ?? 0),
      evBest: sbb(best.ev),
      evCheck: sbb(evOf('check')),
      evBet: sbb(evOf(bestBet)),
      villain: villainName,
      eqC: eqC !== undefined ? pct(eqC) : pct(eq),
      eq: pct(eq),
      sprRiver: sprAfterCall(B).toFixed(1),
      riverNote: riverNote(sprAfterCall(B)),
      delayBet: pct(ifCheck ? 1 - (ifCheck.check ?? 0) : 0),
    };
    const probe = t.kind === 'probe';
    const key = bestId === 'check' ? (probe ? 'probe_check' : 'turn_check') : bestId === 'allin' ? 'turn_bet_allin' : bestId === 'bet:large' ? 'turn_bet_large' : 'turn_bet_medium';
    out.push({ key, vars: common, level: 'short' });
    out.push({ key: 'villain_vs_size', vars: common, level: 'short' });
    const sizes = betIds.map((id) => {
      const r = villainResponse[id] ?? {};
      const l = t.ipActs.find((a) => a.id === id)!;
      return `${id === 'allin' ? 'all-in' : sizeWord(l.label)}: folds ${pct(r.fold ?? 0)}%, calls ${pct(r.call ?? 0)}%, raises ${pct((r['raise:3x'] ?? 0) + (r.allin ?? 0))}%`;
    });
    out.push({ key: 'villain_by_size', vars: { list: sizes.join('; '), villain: villainName }, level: 'detail' });
    const agg = facts.nodeAggregate as Record<string, number>;
    out.push({
      key: 'range_strategy_turn',
      vars: { hero: heroName, bet: pct(1 - (agg.check ?? 0)), mix: t.ipActs.filter((a) => a.id !== 'check').map((a) => `${a.id === 'allin' ? 'all-in' : sizeWord(a.label)} ${pct(agg[a.id] ?? 0)}%`).join(', ') },
      level: 'detail',
    });
    if (probe && ifCheck) out.push({ key: 'probe_if_check', vars: common, level: 'detail' });
    const after = t.ipActs
      .map((a, kk) => ({ a, B: t.bets[kk] }))
      .filter((x) => x.B && x.a.action.kind === 'bet')
      .map((x) => `${sizeWord(x.a.label)} → ${sprAfterCall(x.B!).toFixed(1)}`)
      .join(', ');
    out.push({ key: 'spr_turn', vars: { spr: sprNow.toFixed(1), after: after || 'all-in only' }, level: 'detail' });
  } else if (level === 'resp') {
    const B = t.bets[ref.k]!;
    const raiseId = bestId === 'allin' || bestId.startsWith('raise') ? bestId : B.bbActs.some((a) => a.id === 'raise:3x') ? 'raise:3x' : 'allin';
    const ai = B.bbActs.findIndex((a) => a.id === raiseId);
    const r = villainResponse[raiseId] ?? {};
    const vh = (facts.villainResponseVsHand as Record<string, Record<string, number>>)[raiseId] ?? {};
    const eqRaise = ai >= 0 ? (he.bbd!.eqCont[ref.k][ai] ?? he.bbd!.eqJam[ref.k][ai]) : null;
    const eqVsJam = ai >= 0 && raiseId !== 'allin' ? he.bbd!.eqJam[ref.k][ai] : null;
    const realised = realisedShare(sol, ref, he);
    const common = {
      villain: villainName,
      size: sizeWord(B.act.label),
      toCall: bb1(spot.toCall),
      pot: bb1(spot.pot),
      potOdds: pct((facts.potOdds as number) ?? 0),
      eq: pct(eq),
      eqC: eqRaise !== null && eqRaise !== undefined ? pct(eqRaise) : pct(eq),
      realised: pct(realised),
      foldVsRaise: pct(vh.fold ?? r.fold ?? 0),
      callVsRaise: pct(vh.call ?? r.call ?? 0),
      jamVsRaise: pct(vh.allin ?? r.allin ?? 0),
      raiseTo: bb1(B.bbActs[ai]?.action.to ?? 0),
      evCall: sbb(evOf('call')),
      evBest: sbb(best.ev),
      eqJ: eqVsJam !== null && eqVsJam !== undefined ? pct(eqVsJam) : 0,
      sprRiver: sprAfterCall(B).toFixed(1),
      riverNote: riverNote(sprAfterCall(B)),
    };
    const full = realised >= 0.995;
    const key =
      bestId === 'fold'
        ? full ? 'turn_fold_full' : 'turn_fold'
        : bestId === 'call'
          ? full ? 'turn_call_full' : 'turn_call'
          : bestId === 'allin'
            ? 'turn_jam'
            : eqVsJam !== null && eqVsJam !== undefined && (vh.allin ?? r.allin ?? 0) >= 0.01 ? 'turn_raise_jam' : 'turn_raise';
    out.push({ key, vars: common, level: 'short' });
    out.push({ key: 'pot_odds_turn', vars: common, level: bestId === 'fold' || bestId === 'call' ? 'short' : 'detail' });
    if (ai >= 0) out.push({ key: raiseId === 'allin' ? 'turn_vs_jam' : 'turn_vs_raise', vars: common, level: 'detail' });
    out.push({ key: 'spr_turn_call', vars: { ...common, spr: sprNow.toFixed(1) }, level: 'detail' });
  } else if (level === 'xr') {
    const B = t.bets[ref.k]!;
    const X = B.xr[ref.ai]!;
    const vr = villainResponse.allin ?? {};
    const common = {
      villain: villainName,
      toCall: bb1(spot.toCall),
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
    const evenOdds = pct(eq) >= pct((facts.potOdds as number) ?? 1);
    const foldKey = facingAllin ? (evenOdds ? 'turn_xr_fold_jam_close' : 'turn_xr_fold_jam') : eq >= ((facts.potOdds as number) ?? 1) ? 'turn_xr_fold_real' : 'turn_xr_fold';
    // Facing an all-in smaller than the hero's stack, the menu also offers all-in: it is a call.
    const key = bestId === 'fold' ? foldKey : bestId === 'call' || facingAllin ? (facingAllin ? 'turn_xr_call_jam' : 'turn_xr_call') : 'turn_xr_jam';
    out.push({ key, vars: common, level: 'short' });
    out.push({ key: 'pot_odds_xr_turn', vars: common, level: bestId === 'fold' || bestId === 'call' ? 'short' : 'detail' });
    if (!facingAllin && X.jam) out.push({ key: 'bb_vs_jam_turn', vars: common, level: 'detail' });
    out.push({ key: facingAllin ? 'spr_allin' : 'spr_raised', vars: { spr: sprNow.toFixed(1), behind: bb1(X.called.behind), toCall: bb1(spot.toCall) }, level: 'detail' });
  } else {
    out.push(...jamReasons(spot, sol, ref, facts, best, evOf, villainName));
    out.push({ key: 'spr_allin', vars: { toCall: bb1(spot.toCall) }, level: 'detail' });
  }

  // Detail: how the hand changed on the turn, composition, EV table, blockers, confidence.
  const flopHand = facts.heroHandClassFlop as string;
  if (flopHand && flopHand !== hand) out.push({ key: 'hand_turn_change', vars: { flopHand, hand, card }, level: 'detail' });
  const cat = facts.categories as { hero: Record<Category, number>; villain: Record<Category, number> };
  const comp = (c: Record<Category, number>) =>
    `straights or better ${pct(c.nutted)}%, sets ${pct(c.sets)}%, two pair ${pct(c.twoPair)}%, overpairs ${pct(c.overpair)}%, top pair ${pct(c.topPair)}%, strong draws ${pct(c.draws)}%, other pairs ${pct(c.middlePair + c.weakPair)}%, nothing ${pct(c.air)}%`;
  out.push({ key: 'composition', vars: { hero: heroName, villain: villainName, heroComp: comp(cat.hero), villainComp: comp(cat.villain) }, level: 'detail' });
  out.push({
    key: 'ev_table',
    vars: { list: actions.map((a) => `${a.label} ${a.ev >= 0 ? '+' : ''}${bb2(a.ev)}bb (${pct(a.freq)}%)`).join(', ') },
    level: 'detail',
  });
  if (second) out.push({ key: 'alternative', vars: { alt: second.label, altLoss: bb2(best.ev - second.ev), best: best.label }, level: 'detail' });
  const bl = facts.blockers as { share: number; card: string };
  if (bl.share >= 0.2) out.push({ key: 'blockers', vars: { card: bl.card, share: pct(bl.share), villain: villainName }, level: 'detail' });
  if (facts.uncertainWhy)
    out.push({
      key: `uncertain_${facts.uncertainWhy as string}`,
      vars: {
        osc: pct((facts.oscillation as number) ?? 0),
        share: pctText((facts.opponentLineShare as number) ?? 0),
        flopShare: pctText((facts.flopLineShare as number) ?? 0),
        villain: villainName,
      },
      level: 'detail',
    });
  if (!he.inRange) out.push({ key: 'out_of_range', vars: { hero: heroName }, level: 'detail' });
  return out;
}

/**
 * Turn wording on top of planVariant, from the hand's equity at the node: a hand that only checks
 * with low equity gives up rather than catches bluffs, a "value" hand by rank that calls with
 * under half the equity is a bluff-catcher, and the BB checking first does not check "behind".
 */
function turnPlanVariant(v: string, bestId: ActionId, eq: number, bbFirst: boolean): string {
  if (bestId === 'check' && v === 'bluff_catch' && eq < 0.25) v = 'check_back';
  if (v === 'value_call') v = eq < 0.5 ? 'bluff_catch' : 'value_call_turn'; // no "later streets" talk: the river isn't played out
  if (v === 'check_back' && bbFirst) v = 'check_first';
  return v;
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
 * range there): the bettor's bet at the responder node, the responder's raise at the bettor's node,
 * the bettor's all-in over the raise at the responder's last node; null at the root.
 */
export function opponentLineShare(sol: TreeSolution, ref: NodeRef): number | null {
  switch (levelOf(ref)) {
    case 'root':
      return null;
    case 'resp': {
      const t = bucketTotal(sol.ip, null);
      return t > 0 ? bucketTotal(sol.ip, sol.ipModel.bet[ref.k]) / t : 0;
    }
    case 'xr': {
      const t = bucketTotal(sol.bb, sol.respReach);
      return t > 0 ? bucketTotal(sol.bb, sol.bbModel.act[ref.k]![ref.ai]) / t : 0;
    }
    case 'jam': {
      const t = bucketTotal(sol.ip, sol.ipModel.bet[ref.k]);
      return t > 0 ? bucketTotal(sol.ip, jamTable(sol, ref)) / t : 0;
    }
  }
}

/** The responder's realisation factor for calling (shown as "you realise about X% of your equity"). */
function realisedShare(sol: TreeSolution, ref: NodeRef, he: HeroEval): number {
  const eq = he.bbd?.eqBet[ref.k];
  const real = he.bbd?.realBet[ref.k];
  // With the relative split, the share depends on the hand's equity against each part of the range.
  if (eq !== undefined && real !== undefined && real === real && eq > 1e-6) return real / eq;
  return sol.plan.bets[ref.k]!.rBb[he.rc];
}

export { DEFAULT_PARAMS };
