import { type TurnTag, classifyTurn } from '../../core/board';
import type { Card } from '../../core/cards';
import { NUM_COMBOS } from '../../core/hands';
import type { RfiSeat } from '../../core/rangedata';
import { sweepPrepared } from '../../equity/prepared';
import { turnConceptTag } from '../../core/turn-concept';
import type { HistoryItem } from '../types';
import { DEFAULT_PARAMS, type PostflopParams, turnParams } from './params';
import {
  type BbIter,
  type BbTables,
  type FlopSolution,
  GROUPS,
  type IpIter,
  type IpTables,
  type Plan,
  type SideData,
  type TreeSolution,
  aggIp,
  avgBb,
  avgIp,
  bbIterate,
  bbTablesFrom,
  boardFacts,
  buildSides,
  cloneBb,
  cloneIp,
  ipIterate,
  makePlan,
  maxDiff,
  now,
  oscillationFlags,
  preparedFor,
  priorIp,
  respRootValue,
  runPasses,
  treeArrays,
} from './solve';
import { buildStreetTree } from './tree';

/*
 * Turn model (model v1): the same machinery as the flop (solve.ts), on the 4-card board.
 *
 * Ranges entering the turn come from the solved flop, combo by combo: the raiser's flop range x
 * its EV-derived frequency of the flop action it took, the BB's flop range x its frequency of the
 * flop action it took (call; the BB always checks first on the flop), with the turn card removed.
 * Lines after a called flop check-raise are not modelled.
 *
 * - After a flop bet and call the BB checks (the model has no turn donk bet there): one tree, the
 *   raiser bets first (turn_barrel -> turn_bb_vs_barrel -> turn_ip_vs_xr), solved like the flop.
 * - After a flop check-check the BB acts first: it probes (turn_bb_probe -> turn_ip_vs_probe) or
 *   checks, and the check leads into the delayed c-bet tree (turn_delay -> turn_bb_vs_barrel ->
 *   turn_ip_vs_xr). Both trees are solved together in one pass loop: the BB's EV of checking is its
 *   value in the delay tree against the raiser's averaged delay strategy (respRootValue), and the
 *   raiser in the delay tree plays against the BB's averaged checking range (reach per bucket).
 *
 * Equity is exact over the 48 river cards (prepared board); realisation R works as on the flop
 * (hand group x position x SPR; the lower SPR after a flop bet pulls R towards 1). The river is not
 * played: a called turn bet or a checked-through turn realises equity x R at the end of the turn.
 */

/** The flop line before the turn: 'x' = checked through, otherwise the raiser's flop bet id (called by the BB). */
export type FlopLine = string;

export interface TurnFacts {
  tags: TurnTag[];
  /** One tag by precedence (the turn concept tag). */
  conceptTag: string;
  /** Range equity of the raiser's turn range against the BB's turn range, on the flop (before the turn card) and now. */
  rangeEquityFlop: number;
  rangeEquityTurn: number;
  /** Share of each range in the strongest hands (each board's own nut threshold), on the flop and now. */
  nutShareFlop: { ip: number; bb: number };
  nutShareTurn: { ip: number; bb: number };
}

export interface TurnSolution {
  key: string;
  opener: RfiSeat;
  depth: number;
  flop: Card[];
  turn: Card;
  board: Card[];
  line: FlopLine;
  /** Postflop history of the flop line (BB check, raiser's action, BB call). */
  flopHistory: HistoryItem[];
  flopBetLabel: string;
  /** Ranges entering the turn (weights per combo, before removing the turn card). */
  ipRange: Float64Array;
  bbRange: Float64Array;
  /** Share of each side's flop range that took the flop line (per-combo frequencies). */
  lineShare: { ip: number; bb: number };
  /** True when a side's flop line was so rare that its entering range fell back to the averaged flop model. */
  thinLine: boolean;
  /** After a flop bet-call. */
  barrel: TreeSolution | null;
  /** After a flop check-check: the BB's probe tree (the BB bets first) and the delay tree its check leads into. */
  probe: TreeSolution | null;
  delay: TreeSolution | null;
  turnFacts: TurnFacts;
  params: PostflopParams;
  timings: Record<string, number>;
}

export const turnKey = (opener: string, flop: readonly Card[], line: FlopLine, turn: Card, depth: number): string =>
  `${depth}|${opener}|${flop.join(',')}|${line}|${turn}`;

/** Index of the raiser's flop action for a line ('x' = check), or -1. */
export function flopActionIndex(flop: FlopSolution, line: FlopLine): number {
  return flop.tree.ipActs.findIndex((a) => (line === 'x' ? a.action.kind === 'check' : a.id === line));
}

/** Postflop history of a flop line (what the turn tree is built after). */
export function flopLineHistory(flop: FlopSolution, line: FlopLine): HistoryItem[] {
  const k = flopActionIndex(flop, line);
  if (k < 0) throw new Error(`Unknown flop line ${line}`);
  const opener = flop.opener;
  const h: HistoryItem[] = [{ street: 'flop', seat: 'BB', action: { kind: 'check' } }, { street: 'flop', seat: opener, action: flop.tree.ipActs[k].action }];
  if (line !== 'x') h.push({ street: 'flop', seat: 'BB', action: { kind: 'call' } });
  return h;
}

/**
 * Ranges entering the turn after a flop line, combo by combo from the flop's final EV-derived
 * frequencies. When a side takes the line with less than `minLineShare` of its range (a size the
 * model hardly uses), the per-combo answers are too thin to describe a range: the bucket-averaged
 * flop model is used instead, and if that is empty too, the whole flop range.
 */
export function turnEntryRanges(flop: FlopSolution, line: FlopLine, p: PostflopParams): { ip: Float64Array; bb: Float64Array; shareIp: number; shareBb: number; thin: boolean } {
  const k = flopActionIndex(flop, line);
  if (k < 0) throw new Error(`Unknown flop line ${line}`);
  const minShare = p.turn?.minLineShare ?? 0.002;
  const A0 = flop.tree.ipActs.length;
  const ipF = Float64Array.from({ length: flop.ip.n }, (_, i) => flop.cbet.freq[i * A0 + k]);
  const ipAvg = Float64Array.from({ length: flop.ip.n }, (_, i) => {
    const g = flop.ip.bucket[i];
    if (line !== 'x') return flop.ipModel.bet[k][g];
    let bet = 0;
    for (let a = 0; a < A0; a++) if (flop.tree.bets[a]) bet += flop.ipModel.bet[a][g];
    return Math.max(0, 1 - bet);
  });
  let bbF: Float64Array;
  let bbAvg: Float64Array;
  if (line === 'x') {
    bbF = new Float64Array(flop.bb.n).fill(1);
    bbAvg = bbF;
  } else {
    const B = flop.tree.bets[k]!;
    const c = B.bbActs.findIndex((a) => a.action.kind === 'call');
    const L = B.bbActs.length;
    const fr = flop.bbVs[k]!.freq;
    bbF = Float64Array.from({ length: flop.bb.n }, (_, j) => fr[j * L + c]);
    const act = flop.bbModel.act[k]![c];
    bbAvg = Float64Array.from({ length: flop.bb.n }, (_, j) => act[flop.bb.bucket[j]]);
  }
  let thin = false;
  const build = (side: SideData, f: Float64Array, avg: Float64Array): { r: Float64Array; share: number } => {
    let tot = 0;
    let s = 0;
    for (let i = 0; i < side.n; i++) {
      tot += side.w[i];
      s += side.w[i] * f[i];
    }
    const share = tot > 0 ? s / tot : 0;
    let use = f;
    if (share < minShare) {
      thin = true;
      let sa = 0;
      for (let i = 0; i < side.n; i++) sa += side.w[i] * avg[i];
      use = sa / tot >= minShare ? avg : new Float64Array(side.n).fill(1);
    }
    const r = new Float64Array(NUM_COMBOS);
    for (let i = 0; i < side.n; i++) r[side.combo[i]] = side.w[i] * use[i];
    return { r, share };
  };
  const ip = build(flop.ip, ipF, ipAvg);
  const bb = build(flop.bb, bbF, bbAvg);
  return { ip: ip.r, bb: bb.r, shareIp: ip.share, shareBb: bb.share, thin };
}

/** The raiser's initial answers to a probe (pass 0 of the check-check game): value raises, medium hands and draws call, the rest folds. */
function priorResp(plan: Plan, side: SideData): BbTables {
  const V = GROUPS.indexOf('value');
  const M = GROUPS.indexOf('medium');
  const D = GROUPS.indexOf('draw');
  const rho = plan.bets.map((bp) => {
    if (!bp) return null;
    const L = bp.L;
    const r = new Float64Array(side.n * L);
    const acts = bp.B.bbActs;
    const iF = acts.findIndex((a) => a.action.kind === 'fold');
    const iC = acts.findIndex((a) => a.action.kind === 'call');
    const iR = acts.findIndex((a) => a.action.kind === 'raise');
    const iJ = acts.findIndex((a) => a.action.kind === 'allin');
    for (let i = 0; i < side.n; i++) {
      const g = side.group[i];
      const pick = g === V ? (iR >= 0 ? iR : iJ >= 0 ? iJ : iC) : g === M || g === D ? iC : iF;
      r[i * L + (pick >= 0 ? pick : iF)] = 1;
    }
    return r;
  });
  const kappa = plan.bets.map((bp) =>
    bp
      ? bp.xr.map((xp) => {
          if (!xp || !xp.X.jam) return null;
          const k = new Float64Array(side.n * 2);
          for (let i = 0; i < side.n; i++) k[i * 2 + (side.group[i] === V ? 1 : 0)] = 1;
          return k;
        })
      : [],
  );
  return bbTablesFrom(plan, side, rho, kappa);
}

/** The best responder EV per bettor action for every entry (from an evalBb pass): input of respRootValue. */
function bestPerBet(plan: Plan, it: BbIter, n: number): Float64Array {
  const A0 = plan.A0;
  const out = new Float64Array(n * A0);
  for (let k = 0; k < A0; k++) {
    const bp = plan.bets[k];
    if (!bp) continue;
    const ev = it.rhoEv[k]!;
    for (let j = 0; j < n; j++) {
      let b = -Infinity;
      for (let a = 0; a < bp.L; a++) if (ev[j * bp.L + a] > b) b = ev[j * bp.L + a];
      out[j * A0 + k] = b;
    }
  }
  return out;
}

/** The BB's value of checking (per entry), from its answers in the delay tree against the raiser's averaged delay strategy. */
function checkValues(planD: Plan, bb: SideData, ipD: IpTables, it: BbIter): Float64Array {
  const best = bestPerBet(planD, it, bb.n);
  const A0 = planD.A0;
  const v = new Float64Array(bb.n);
  const row = { E: bb.E, C: bb.C, off: 0, rc: 0 };
  for (let j = 0; j < bb.n; j++) {
    row.off = j * bb.Gopp;
    row.rc = bb.rc[j];
    v[j] = respRootValue(planD, row, bb.Gopp, ipD, best.subarray(j * A0, (j + 1) * A0));
  }
  return v;
}

/** Per-entry share and per-bucket average of a side's root check. */
function checkShares(side: SideData, sigma: Float64Array, A0: number, checkIdx: number): { entry: Float64Array; bucket: Float64Array } {
  const entry = Float64Array.from({ length: side.n }, (_, j) => sigma[j * A0 + checkIdx]);
  const bucket = new Float64Array(side.G);
  for (let j = 0; j < side.n; j++) bucket[side.bucket[j]] += side.w[j] * entry[j];
  for (let g = 0; g < side.G; g++) bucket[g] = side.bucketW[g] > 0 ? bucket[g] / side.bucketW[g] : 0;
  return { entry, bucket };
}

interface CheckedResult {
  probe: TreeSolution;
  delay: TreeSolution;
}

/**
 * The check-check turn game: the BB's probe tree (BB bets first) and the delay tree its check leads
 * into, solved together. Pass k: the BB answers the raiser's averages in both trees (its check is
 * valued in the delay tree), then the raiser answers the BB's averages (in the delay tree against
 * the BB's averaged checking range).
 */
function runCheckedPasses(planD: Plan, planP: Plan, ip: SideData, bb: SideData, base: Omit<TreeSolution, 'tree' | 'plan' | 'ip' | 'bb' | 'facts' | 'bbModel' | 'ipModel' | 'cbet' | 'bbVs' | 'ipVsXr' | 'bbVsJam' | 'flags' | 'respReach' | 'checkInto'>, factsD: TreeSolution['facts'], factsP: TreeSolution['facts'], p: PostflopParams): CheckedResult {
  const K = Math.max(1, Math.round(p.passes));
  const power = p.averagingPower ?? 0;
  const widen = p.passSmoothing ?? 1;
  const checkP = planP.tree.ipActs.findIndex((a) => a.action.kind === 'check');
  const A0P = planP.A0;
  let ipD: IpTables = priorIp(planD, ip, factsD);
  let ipP: BbTables = priorResp(planP, ip);
  let bbP: IpTables | null = null;
  let bbD: BbTables | null = null;
  let reach: Float64Array | null = null;
  let W = 0;
  let lastBbD: BbIter | null = null;
  let prevBbD: BbIter | null = null;
  let lastBbP: IpIter | null = null;
  let prevBbPAgg: number[] | null = null;
  let prevBbP: IpIter | null = null;
  let lastIpD: IpIter | null = null;
  let prevIpD: IpIter | null = null;
  let prevIpDAgg: number[] | null = null;
  let lastIpP: BbIter | null = null;
  let prevIpP: BbIter | null = null;
  let oscD = 0;
  let oscP = 0;
  for (let k = 1; k <= K; k++) {
    const wk = Math.pow(k, power);
    W += wk;
    // BB: answers in the delay tree, its value of checking, then its probe decision.
    const bbItD = bbIterate(planD, bb, ipD, widen);
    const cv = checkValues(planD, bb, ipD, bbItD);
    const bbItP = ipIterate(planP, bb, ipP, widen, null, cv);
    const cs = checkShares(bb, bbItP.sigma, A0P, checkP);
    const tabD = bbTablesFrom(planD, bb, bbItD.rho, bbItD.kappa, cs.entry);
    bbD = bbD ? avgBb(bbD, tabD, wk, W) : cloneBb(tabD);
    bbP = bbP ? avgIp(bbP, bbItP.tables, wk, W) : cloneIp(bbItP.tables);
    if (!reach) reach = cs.bucket.slice();
    else for (let g = 0; g < reach.length; g++) reach[g] += (cs.bucket[g] - reach[g]) * (wk / W);
    prevBbD = lastBbD;
    lastBbD = bbItD;
    const aggP = aggIp(planP.tree, bb, bbItP.sigma);
    if (k === K && prevBbPAgg) oscP = maxDiff(aggP, prevBbPAgg);
    if (k === K - 1) {
      prevBbPAgg = aggP;
      prevBbP = bbItP;
    }
    lastBbP = bbItP;
    // Raiser: the delay tree against the BB's checking range, and its answers to the probes.
    const ipItD = ipIterate(planD, ip, bbD, widen, reach);
    const ipItP = bbIterate(planP, ip, bbP, widen);
    ipD = k === 1 ? cloneIp(ipItD.tables) : avgIp(ipD, ipItD.tables, wk, W);
    ipP = k === 1 ? cloneBb(ipItP.tables) : avgBb(ipP, ipItP.tables, wk, W);
    const aggD = aggIp(planD.tree, ip, ipItD.sigma);
    if (k === K && prevIpDAgg) oscD = maxDiff(aggD, prevIpDAgg);
    if (k === K - 1) {
      prevIpDAgg = aggD;
      prevIpD = ipItD;
    }
    lastIpD = ipItD;
    prevIpP = lastIpP;
    lastIpP = ipItP;
  }
  // Final answers at the normal band, each side against the other's averages.
  const bbFinD = bbIterate(planD, bb, ipD);
  const cvFin = checkValues(planD, bb, ipD, bbFinD);
  const bbFinP = ipIterate(planP, bb, ipP, 1, null, cvFin);
  const ipFinD = ipIterate(planD, ip, bbD!, 1, reach);
  const ipFinP = bbIterate(planP, ip, bbP!);
  const reachEntry = Float64Array.from(bb.bucket, (g) => reach![g]);
  const flagsD = oscillationFlags(planD.tree, ip, bb, ipD, lastBbD, prevBbD, lastIpD, prevIpD, oscD, reachEntry);
  // Probe tree: the bettor is the BB; its raise answers are the raiser's (bbIterate on the raiser).
  const flagsP = oscillationFlags(planP.tree, bb, ip, bbP!, lastIpP, prevIpP, lastBbP, prevBbP, oscP);
  const delay: TreeSolution = {
    ...base,
    tree: planD.tree,
    plan: planD,
    ip,
    bb,
    facts: factsD,
    bbModel: bbD!,
    ipModel: ipD,
    ...treeArrays(planD.tree, ipFinD, bbFinD),
    flags: flagsD,
    respReach: reach!,
    checkInto: null,
  };
  const probe: TreeSolution = {
    ...base,
    tree: planP.tree,
    plan: planP,
    ip: bb,
    bb: ip,
    facts: factsP,
    bbModel: ipP,
    ipModel: bbP!,
    ...treeArrays(planP.tree, bbFinP, ipFinP),
    flags: flagsP,
    respReach: null,
    checkInto: delay,
  };
  return { probe, delay };
}

/** Share of a range (weights per combo) at or above a strength threshold on a board. */
function nutShareOf(range: Float64Array, strength: Uint16Array, thr: number): number {
  let s = 0;
  let t = 0;
  for (let c = 0; c < NUM_COMBOS; c++) {
    const w = range[c];
    if (!(w > 0) || strength[c] === 0) continue;
    t += w;
    if (strength[c] >= thr) s += w;
  }
  return t > 0 ? s / t : 0;
}

/** Solve the turn after a flop line (cached by the engine). Deterministic. */
export function solveTurn(flop: FlopSolution, line: FlopLine, turn: Card, depth = 30, params: PostflopParams = DEFAULT_PARAMS): TurnSolution {
  if (flop.board.includes(turn)) throw new Error('The turn card is already on the flop');
  const p = turnParams(params);
  const timings: Record<string, number> = {};
  const t0 = now();
  const board = [...flop.board, turn];
  const prep = preparedFor(board);
  timings.prepare = now() - t0;
  const entry = turnEntryRanges(flop, line, p);
  const flopHistory = flopLineHistory(flop, line);
  const { ip, bb } = buildSides(flop.opener, entry.ip, entry.bb, board, prep, p, timings);
  if (!ip.n || !bb.n) throw new Error('No range reaches this turn');
  const base = { board, strengthNow: prep.strengthNow.slice(), params: p };
  const t1 = now();
  let barrel: TreeSolution | null = null;
  let probe: TreeSolution | null = null;
  let delay: TreeSolution | null = null;
  if (line !== 'x') {
    const tree = buildStreetTree(depth, flop.opener, board, flopHistory, 'barrel');
    const facts = boardFacts(tree, ip, bb, prep, p);
    const plan = makePlan(tree, p, { ip, bb });
    const r = runPasses(plan, ip, bb, facts, p);
    barrel = { ...base, tree, plan, ip, bb, facts, bbModel: r.bbAvg, ipModel: r.ipAvg, ...treeArrays(tree, r.ipFinal, r.bbFinal), flags: r.flags, respReach: null, checkInto: null };
  } else {
    const treeD = buildStreetTree(depth, flop.opener, board, flopHistory, 'delay');
    const treeP = buildStreetTree(depth, flop.opener, board, flopHistory, 'probe');
    const factsD = boardFacts(treeD, ip, bb, prep, p);
    const factsP = boardFacts(treeP, bb, ip, prep, p);
    const planD = makePlan(treeD, p, { ip, bb });
    const planP = makePlan(treeP, p, { ip: bb, bb: ip });
    const r = runCheckedPasses(planD, planP, ip, bb, base, factsD, factsP, p);
    probe = r.probe;
    delay = r.delay;
  }
  timings.passes = now() - t1;
  // What the turn card changed: the same entering ranges on the flop and on the turn.
  const t2 = now();
  const main = (barrel ?? delay)!;
  const flopEq = sweepPrepared(preparedFor(flop.board), entry.ip, entry.bb).heroEquity;
  const turnFacts: TurnFacts = {
    tags: classifyTurn(flop.board, turn).tags,
    conceptTag: turnConceptTag(flop.board, turn),
    rangeEquityFlop: flopEq,
    rangeEquityTurn: main.facts.rangeEquityIp,
    nutShareFlop: { ip: nutShareOf(entry.ip, flop.strengthNow, flop.facts.nutThreshold), bb: nutShareOf(entry.bb, flop.strengthNow, flop.facts.nutThreshold) },
    nutShareTurn: { ip: main.facts.nutShareIp, bb: main.facts.nutShareBb },
  };
  timings.facts = now() - t2;
  timings.total = now() - t0;
  return {
    key: turnKey(flop.opener, flop.board, line, turn, depth),
    opener: flop.opener,
    depth,
    flop: [...flop.board],
    turn,
    board,
    line,
    flopHistory,
    flopBetLabel: flop.tree.ipActs[flopActionIndex(flop, line)].label,
    ipRange: entry.ip,
    bbRange: entry.bb,
    lineShare: { ip: entry.shareIp, bb: entry.shareBb },
    thinLine: entry.thin,
    barrel,
    probe,
    delay,
    turnFacts,
    params: p,
    timings,
  };
}
