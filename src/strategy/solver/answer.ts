import contentVersionFile from '../../../content/version.json';
import boardTypes from '../../../content/boards/board-types.json';
import { classifyFlop } from '../../core/board';
import type { Card } from '../../core/cards';
import { cardToString } from '../../core/cards';
import { classifyHand } from '../../core/handclass';
import { COMBO_CARDS, NUM_COMBOS, comboIndex } from '../../core/hands';
import { type PreparedBoard, prepareBoard, sweepPrepared } from '../../equity/prepared';
import { handPlanOf } from '../hand-plan';
import { legalActions } from '../actions';
import { configFor, replay, srpPreflopHistory as srpPreflop } from '../game';
import { acceptableLoss, actionKind, decisionGap, finalizeActions, sizeGap, solverConfidence } from '../grade';
import type { NodeContext, NodeContextRequest } from '../postflop/context';
import { DEFAULT_PARAMS, turnParams } from '../postflop/params';
import { GROUPS, groupOf, weightedPercentiles } from '../postflop/solve';
import { rangeDisplay } from '../postflop/range-display';
import type { ActionEval, ActionId, HandGroup, HistoryItem, Reason, Seat, Spot, SpotFacts, StrategyResult } from '../types';
import { type SolverFile, type SolverNode, pairKey } from './format';
import { describeRange, heroVsEach, shareBeatenNow } from './buckets';
import type { CoachAction, CoachFacts } from './coachfacts';
import { solverReasoning } from './reasoning';
import { canonicalPerms, inversePerm, permCard } from './suits';
import { flopFile, solverIndex, turnFile } from './store';

/*
 * Answers from the precomputed solver files: a spot on a solved flop (and stored turn card) is
 * mapped to the solved canonical flop by a suit permutation, its action line is looked up, and the
 * EVs and frequencies of the hero's exact hand are read. Facts that describe the spot (hand class,
 * hand group, equities) are computed here from the solver's ranges; the answers themselves are the
 * solver's.
 */

const CONTENT_VERSION = contentVersionFile.contentVersion;
/** Below this share of the opponent's range taking the line here, the answer is marked uncertain. */
const RARE_LINE = 0.02;
/** EV differences up to this (bb) are within the solve's precision. */
const EV_NOISE = 0.02;
const NUT_FRACTION = DEFAULT_PARAMS.nutFraction;

const r3 = (x: number): number => Math.round(x * 1000) / 1000;
const r2 = (x: number): number => Math.round(x * 100) / 100;

// ---------------------------------------------------------------------------------------------
// Locating a spot

export interface Located {
  /** The solver data set (index dataVersion), recorded with every answer. */
  dataVersion: string;
  depth: number;
  opener: Seat;
  canon: string;
  /** Suit permutation (SUIT_PERMS index) from the dealt cards to the solved ones. */
  perm: number;
  /** Board in solved suits. */
  board: Card[];
  flop: SolverFile;
  turn: SolverFile | null;
  /** The file holding the node (the turn file on the turn). */
  file: SolverFile;
  line: string[];
  node: SolverNode;
}

/** Solver token of a history item (amounts in hundredths of a bb, street totals). */
function token(h: HistoryItem): string {
  const a = h.action;
  const amt = Math.round((a.to ?? 0) * 100);
  switch (a.kind) {
    case 'fold':
      return 'F';
    case 'check':
      return 'X';
    case 'call':
      return 'C';
    case 'bet':
      return `B${amt}`;
    case 'raise':
      return `R${amt}`;
    case 'allin':
      return `A${amt}`;
  }
  return '?';
}

function lineKey(depth: number, opener: Seat, line: string): string | null {
  if (line === 'X X') return 'x';
  const cfg = configFor(depth);
  const pot = replay(cfg, srpPreflop(cfg, opener)).pot;
  const keys: Record<string, string> = { small: 's', medium: 'm', large: 'l' };
  const size = cfg.postflop.betSizes.flop.find(s => line === 'X B' + Math.round(s.potFraction * pot * 100) + ' C');
  return size ? keys[size.id] ?? null : null;
}

/** Is this flop (and turn card) solved for the opener? */
export async function solverHas(depth: number, opener: Seat, board: readonly Card[]): Promise<boolean> {
  const idx = await solverIndex();
  if (!idx || idx.depth !== depth) return false;
  const { canon, perms } = canonicalPerms(board.slice(0, 3));
  const turns = idx.flops[opener]?.[canon];
  if (!turns) return false;
  if (board.length === 3) return true;
  return perms.some((p) => turns.includes(cardToString(permCard(board[3], p))));
}

export async function locate(depth: number, opener: Seat, board: readonly Card[], postflop: readonly HistoryItem[]): Promise<Located | null> {
  const idx = await solverIndex();
  if (!idx || idx.depth !== depth || board.length < 3 || board.length > 4) return null;
  const { canon, perms } = canonicalPerms(board.slice(0, 3));
  const turns = idx.flops[opener]?.[canon];
  if (!turns) return null;
  const flopTok = postflop.filter((h) => h.street === 'flop').map(token);
  const turnTok = postflop.filter((h) => h.street === 'turn').map(token);
  let perm = perms[0];
  let turnStr = '';
  if (board.length === 4) {
    const p = perms.find((q) => turns.includes(cardToString(permCard(board[3], q))));
    if (p === undefined) return null;
    perm = p;
    turnStr = cardToString(permCard(board[3], p));
  }
  const flop = await flopFile(depth, opener, canon);
  if (!flop) return null;
  let turn: SolverFile | null = null;
  let line: string[];
  if (board.length === 4) {
    const key = lineKey(depth, opener, flopTok.join(' '));
    if (!key) return null;
    turn = await turnFile(depth, opener, canon, key, turnStr);
    if (!turn) return null;
    line = [...flopTok, turnStr, ...turnTok];
  } else line = flopTok;
  const file = turn ?? flop;
  const node = file.nodes.get(line.join(' '));
  if (!node) return null;
  return { dataVersion: idx.dataVersion ?? '', depth, opener, canon, perm, board: board.map((c) => permCard(c, perm)), flop, turn, file, line, node };
}

// ---------------------------------------------------------------------------------------------
// Per-tree data: ranges, equities and hand groups at the start of the street (cached)

interface Side {
  /** Solver hand index -> combo index (solved suits). */
  combo: Int32Array;
  /** Combo index -> solver hand index, -1 if none. */
  loc: Int32Array;
  /** Hand group index per solver hand (-1 if not in the street's starting range). */
  group: Int8Array;
}
interface TreeData {
  prep: PreparedBoard;
  sides: [Side, Side];
}
const treeCache = new WeakMap<SolverFile, Map<string, TreeData>>();
const handLists = new WeakMap<SolverFile, [Map<number, number>, Map<number, number>]>();

function handMaps(flop: SolverFile): [Map<number, number>, Map<number, number>] {
  let m = handLists.get(flop);
  if (!m) {
    const make = (l: Uint8Array) => {
      const out = new Map<number, number>();
      for (let i = 0; i < l.length / 2; i++) out.set(pairKey(l[2 * i], l[2 * i + 1]), i);
      return out;
    };
    m = [make(flop.hands!.cards[0]), make(flop.hands!.cards[1])];
    handLists.set(flop, m);
  }
  return m;
}

/** Reach of a node's player (or the other player) as a 1326 range in solved suits. */
function reachRange(flop: SolverFile, node: SolverNode, other: boolean): Float64Array {
  const p = other ? 1 - node.player : node.player;
  const list = flop.hands!.cards[p];
  const r = other ? node.oppReach : node.reach;
  const out = new Float64Array(NUM_COMBOS);
  for (let i = 0; i < r.length; i++) if (r[i] > 0) out[comboIndex(list[2 * i], list[2 * i + 1])] = r[i] / 255;
  return out;
}

/** The first stored node of the street (the street's starting ranges). */
function streetRoot(L: Located): SolverNode {
  if (!L.turn) return L.flop.nodes.get('X')!;
  const first = L.turn.nodes.values().next().value as SolverNode;
  return first;
}

function treeData(L: Located): TreeData {
  const file = L.file;
  let byBoard = treeCache.get(file);
  if (!byBoard) {
    byBoard = new Map();
    treeCache.set(file, byBoard);
  }
  const key = L.board.join(',');
  const hit = byBoard.get(key);
  if (hit) return hit;
  const prep = prepareBoard(L.board);
  const root = streetRoot(L);
  const ranges: [Float64Array, Float64Array] = [new Float64Array(NUM_COMBOS), new Float64Array(NUM_COMBOS)];
  ranges[root.player] = reachRange(L.flop, root, false);
  ranges[1 - root.player] = reachRange(L.flop, root, true);
  const eq = sweepPrepared(prep, ranges[1], ranges[0]); // hero = raiser (1), villain = BB (0)
  const eqs = [eq.villainCombo, eq.heroCombo];
  const params = L.turn ? turnParams(DEFAULT_PARAMS) : DEFAULT_PARAMS;
  const sides = [0, 1].map((p) => {
    const list = L.flop.hands!.cards[p];
    const n = list.length / 2;
    const combo = new Int32Array(n);
    const loc = new Int32Array(NUM_COMBOS).fill(-1);
    const group = new Int8Array(n).fill(-1);
    const live: number[] = [];
    for (let i = 0; i < n; i++) {
      combo[i] = comboIndex(list[2 * i], list[2 * i + 1]);
      loc[combo[i]] = i;
      if (ranges[p][combo[i]] > 0 && Number.isFinite(eqs[p][combo[i]])) live.push(i);
    }
    const w = new Float64Array(live.map((i) => ranges[p][combo[i]]));
    const e = new Float64Array(live.map((i) => eqs[p][combo[i]]));
    const pct = weightedPercentiles(w, e);
    live.forEach((i, k) => {
      const [a, b] = COMBO_CARDS[combo[i]];
      group[i] = groupOf(params, classifyHand([a, b], L.board), pct[k], e[k]);
    });
    return { combo, loc, group } as Side;
  }) as [Side, Side];
  const td = { prep, sides };
  byBoard.set(key, td);
  return td;
}

/** Group of any combo (solved suits) for a side: from the street's ranges, or classified on the spot. */
function groupOfCombo(L: Located, td: TreeData, p: number, combo: number): HandGroup {
  const i = td.sides[p].loc[combo];
  if (i >= 0 && td.sides[p].group[i] >= 0) return GROUPS[td.sides[p].group[i]];
  const [a, b] = COMBO_CARDS[combo];
  return classifyHand([a, b], L.board).defaultGroup;
}

// ---------------------------------------------------------------------------------------------
// Node helpers

/** Share of a node player's range (weighted by reach) taking each action. */
function rangeMix(node: SolverNode): number[] {
  const tot = node.reach.reduce((s, x) => s + x, 0);
  return node.actions.map((_, a) => {
    let s = 0;
    for (let h = 0; h < node.n; h++) s += node.reach[h] * node.freq[a * node.n + h];
    return tot > 0 ? s / tot / 255 : 0;
  });
}

/**
 * The opponent's share of its range taking its actions along the line to this node (product over
 * its earlier decisions in the same files; the BB's automatic checks are not decisions).
 */
function opponentLineShare(L: Located): number {
  const opp = 1 - L.node.player;
  let share = 1;
  const nodes = (prefix: string): SolverNode | undefined => L.flop.nodes.get(prefix) ?? L.turn?.nodes.get(prefix);
  for (let k = 0; k < L.line.length; k++) {
    const prefix = L.line.slice(0, k).join(' ');
    const n = nodes(prefix);
    if (!n || n.player !== opp) continue;
    const a = n.actions.indexOf(L.line[k]);
    if (a < 0) continue;
    share *= rangeMix(n)[a];
  }
  return share;
}

const tokenId = (t: string): ActionId => (t === 'X' ? 'check' : t === 'F' ? 'fold' : t === 'C' ? 'call' : t[0] === 'A' ? 'allin' : t[0] === 'R' ? 'raise:3x' : t);

function otherBet(L: Located, td: TreeData, hero: number, spot: Spot): CoachFacts['otherBet'] {
  const last = L.line[L.line.length - 1];
  if (!last?.startsWith('B') || spot.toCall <= 0) return;
  const prefix = L.line.slice(0, -1);
  const parent = L.file.nodes.get(prefix.join(' '));
  if (!parent) return;
  const other = parent.actions.find((a) => a.startsWith('B') && a !== last);
  if (!other || rangeMix(parent)[parent.actions.indexOf(other)] < RARE_LINE) return;
  const node = L.file.nodes.get([...prefix, other].join(' '));
  if (!node || node.player !== L.node.player) return;
  return {
    potFraction: Number(other.slice(1)) / 100 / (spot.pot - spot.toCall),
    range: describeRange(td.prep, reachRange(L.flop, node, true), L.board, hero, 0),
  };
}

/** The opponent's response mix to each of the hero's aggressive actions (from the child nodes). */
function villainResponses(L: Located, heroIds: Map<string, ActionId>): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  for (const t of L.node.actions) {
    if (!/^[BRA]/.test(t)) continue;
    const child = L.file.nodes.get([...L.line, t].join(' '));
    if (!child) continue;
    const mix = rangeMix(child);
    out[heroIds.get(t) ?? tokenId(t)] = Object.fromEntries(child.actions.map((x, a) => [tokenId(x), r3(mix[a])]));
  }
  return out;
}

/**
 * What happens after each of the hero's bets and raises, against the hero's exact cards: the share
 * of the opponent's range that folds (with card removal), and the hero's equity against the hands
 * that continue and against the hands that fold.
 */
function responseSignals(
  L: Located,
  td: TreeData,
  heroCombo: number,
  ids: Map<string, ActionId>,
): Record<string, CoachAction> {
  const out: Record<string, CoachAction> = {};
  const vs = heroVsEach(td.prep, heroCombo);
  const inverse = inversePerm(L.perm);
  const strength = td.prep.strengthNow;
  const sizes = L.node.actions.filter((t) => t.startsWith('B')).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  const foldRanges = new Map<string, Float64Array>();
  for (const t of L.node.actions) {
    if (!/^[BRA]/.test(t)) continue;
    const child = L.file.nodes.get([...L.line, t].join(' '));
    if (!child) continue;
    const list = L.flop.hands!.cards[child.player];
    const cont = new Float64Array(NUM_COMBOS);
    const fold = new Float64Array(NUM_COMBOS);
    let wCont = 0;
    let eqCont = 0;
    let eqFold = 0;
    let wFold = 0;
    const iF = child.actions.indexOf('F');
    const iC = child.actions.indexOf('C');
    // Pick high-weight examples from this exact response, excluding ties and blockers.
    const weights = { worseCall: 0, worseFold: 0, betterFold: 0, betterContinue: 0 };
    const examples: Pick<CoachAction, keyof typeof weights> = {};
    function consider(key: keyof typeof weights, weight: number, x: Card, y: Card) {
      if (weight <= weights[key]) return;
      weights[key] = weight;
      examples[key] = [permCard(x, inverse), permCard(y, inverse)];
    }
    for (let h = 0; h < child.n; h++) {
      if (!child.reach[h]) continue;
      const x = list[2 * h];
      const y = list[2 * h + 1];
      const r = child.reach[h] / 255;
      const f = iF >= 0 ? child.freq[iF * child.n + h] / 255 : 0;
      const c = comboIndex(x, y);
      // Incompatible combos (blocked by the board or hero) have no equity.
      if (!Number.isFinite(vs[c]) || COMBO_CARDS[heroCombo].includes(x) || COMBO_CARDS[heroCombo].includes(y)) continue;
      cont[c] = r * (1 - f);
      fold[c] = r * f;
      if (strength[c] < strength[heroCombo]) {
        consider('worseFold', fold[c] * vs[c], x, y);
        if (iC >= 0) consider('worseCall', r * child.freq[iC * child.n + h] / 255, x, y);
      } else if (strength[c] > strength[heroCombo]) {
        consider('betterFold', fold[c], x, y);
        consider('betterContinue', cont[c], x, y);
      }
      wCont += cont[c];
      wFold += fold[c];
      eqCont += cont[c] * vs[c];
      eqFold += fold[c] * vs[c];
    }
    const signal: CoachAction = {
      ...examples,
      fold: wFold ? r3(wFold / (wCont + wFold)) : 0,
      eqCont: wCont ? r3(eqCont / wCont) : undefined,
      eqFold: wFold ? r3(eqFold / wFold) : undefined,
      conts: describeRange(td.prep, cont, L.board, heroCombo, 0),
    };
    out[ids.get(t) ?? tokenId(t)] = signal;
    if (sizes.length === 2 && sizes.includes(t)) foldRanges.set(t, fold);
  }
  // Compare the same opponent combos at both sizes, ignoring changes below 2% of the range.
  const small = foldRanges.get(sizes[0]);
  const big = foldRanges.get(sizes[1]);
  if (small && big) {
    const total = L.node.oppReach.reduce((sum, w) => sum + w, 0) / 255;
    let extra = 0;
    for (let i = 0; i < big.length; i++) {
      big[i] = Math.max(0, big[i] - small[i]);
      extra += big[i];
    }
    if (extra > 0.02 * total) {
      const [group] = describeRange(td.prep, big, L.board, heroCombo, 1);
      if (group && extra * group.share > 0.02 * total) out[ids.get(sizes[1])!].extraFolds = group;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Answers

interface Evaluated {
  L: Located;
  heroIdx: number;
  actions: ActionEval[];
  bestId: ActionId;
  tokens: Map<string, ActionId>;
}

function solverValues(node: SolverNode, action: number, hand: number) {
  const index = action * node.n + hand;
  return { ev: r2(node.ev[index] / 100), freq: r3(node.freq[index] / 255) };
}

async function evaluate(spot: Spot): Promise<Evaluated | null> {
  if (spot.board.length < 3) return null;
  const post = spot.history.filter((h) => h.street !== 'preflop');
  const L = await locate(spot.depth, spot.opener, spot.board, post);
  if (!L) return null;
  const heroP = spot.hero === 'BB' ? 0 : 1;
  if (L.node.player !== heroP) return null;
  const [a, b] = spot.heroCards.map((c) => permCard(c, L.perm));
  const heroIdx = handMaps(L.flop)[heroP].get(pairKey(a, b));
  if (heroIdx === undefined) return null;
  // A hand that never reaches this node has no solver values (its EVs are all zero): no answer.
  if (L.node.reach[heroIdx] === 0 && L.node.actions.every((_, k) => L.node.ev[k * L.node.n + heroIdx] === 0)) return null;
  const legal = legalActions(spot);
  const tokens = new Map<string, ActionId>();
  const actions: ActionEval[] = [];
  for (const l of legal) {
    const t = token({ street: 'flop', seat: spot.hero, action: l.action });
    const k = L.node.actions.indexOf(t);
    if (k < 0) return null; // the trees differ: never answer from a mismatched node
    tokens.set(t, l.id);
    actions.push({ id: l.id, action: l.action, label: l.label, ...solverValues(L.node, k, heroIdx) });
  }
  if (actions.length !== L.node.actions.length) return null;
  const { actions: sorted, bestId } = pickBest(actions);
  return { L, heroIdx, actions: sorted, bestId, tokens };
}

/**
 * Best action: EVs this close to the top are the same within the solve's precision, so among them
 * the one the solver plays most often is best. Best first, then by EV.
 */
function pickBest(actions: ActionEval[]): { actions: ActionEval[]; bestId: ActionId } {
  const total = actions.reduce((sum, a) => sum + a.freq, 0);
  if (total > 0) for (const a of actions) a.freq /= total;
  const { actions: byEv } = finalizeActions(actions);
  const top = byEv[0].ev;
  const best = byEv.filter((a) => a.ev >= top - EV_NOISE).reduce((x, y) => (y.freq > x.freq ? y : x));
  return { actions: [best, ...byEv.filter((a) => a !== best)], bestId: best.id };
}

/** Change one hole card. Prefer a clear switch at similar equity, using the same solved line. */
function comparisonHand(e: Evaluated, td: TreeData, equity: Float64Array): CoachFacts['comparison'] {
  const { L, actions, bestId, tokens, heroIdx } = e;
  const { node } = L;
  const side = td.sides[node.player];
  const hero = side.combo[heroIdx];
  const [a, b] = COMBO_CARDS[hero];
  const inv = inversePerm(L.perm);
  let distance = Infinity;
  let chosen: { combo: number; action: ActionId; frequency: number } | undefined;
  for (const fixed of [a, b]) for (let card = 0; card < 52; card++) {
    if (card === a || card === b || L.board.includes(card)) continue;
    const combo = comboIndex(fixed, card);
    const i = side.loc[combo];
    if (i < 0 || node.reach[i] < 25 || !Number.isFinite(equity[combo])) continue;
    const gap = Math.abs(equity[hero] - equity[combo]);
    if (gap >= distance) continue;
    const k = node.actions.findIndex((_, j) => node.freq[j * node.n + i] >= 0.8 * 255);
    if (k < 0) continue;
    const action = tokens.get(node.actions[k])!;
    if (action === bestId || actions.find((x) => x.id === action)!.freq > 0.25) continue;
    const sample = node.actions.map((t, j) => ({
      ...actions.find((x) => x.id === tokens.get(t))!,
      ...solverValues(node, j, i),
    }));
    if (pickBest(sample).bestId !== action) continue;
    chosen = { combo, action, frequency: sample[k].freq };
    distance = gap;
  }
  if (!chosen) return;
  const { combo, action, frequency } = chosen;
  const [x, y] = COMBO_CARDS[combo];
  const result: CoachFacts['comparison'] = {
    cards: [permCard(x, inv), permCard(y, inv)], action, frequency,
    equity: equity[combo], hand: classifyHand([x, y], L.board).label,
  };
  // Use a common hand from the opponent's actual range that is legal in both deals.
  const strength = td.prep.strengthNow;
  const opponent = td.sides[1 - node.player];
  let weight = 0;
  for (let i = 0; i < node.oppReach.length; i++) {
    if (node.oppReach[i] <= weight) continue;
    const other = opponent.combo[i];
    if ((strength[combo] - strength[other]) * (strength[hero] - strength[other]) >= 0) continue;
    const [u, v] = COMBO_CARDS[other];
    if ([a, b, x, y].some((card) => card === u || card === v)) continue;
    result.opponent = [permCard(u, inv), permCard(v, inv)];
    result.ahead = strength[combo] > strength[other];
    weight = node.oppReach[i];
  }
  return result;
}

/** The hero's options with the solver's EVs and frequencies, or null when the spot is not solved. */
export async function solverActions(spot: Spot): Promise<{ actions: ActionEval[]; bestId: ActionId } | null> {
  const e = await evaluate(spot);
  return e ? { actions: e.actions, bestId: e.bestId } : null;
}

const BOARD_TYPE_NAMES = new Map((boardTypes as { types: { id: string; name: string }[] }).types.map((t) => [t.id, t.name]));

/** "Bet 33% (1.9bb)" -> "33%". */
const sizeLabel = (label: string): string => label.match(/(\d+)%/)?.[1].concat('%') ?? label.toLowerCase();

const mixText = (pairs: [string, number][]): string =>
  pairs
    .filter(([, f]) => f >= 0.05)
    .sort((x, y) => y[1] - x[1])
    .map(([l, f]) => `${l} ${Math.round(f * 100)}%`)
    .join(', ');

/** The solver's full answer for a spot, or null when the spot is not solved. */
export async function solverStrategy(spot: Spot): Promise<StrategyResult | null> {
  const e = await evaluate(spot);
  if (!e) return null;
  const { L, heroIdx, actions, bestId } = e;
  const node = L.node;
  const heroP = node.player;
  const td = treeData(L);
  const heroCombo = td.sides[heroP].combo[heroIdx];
  const group = groupOfCombo(L, td, heroP, heroCombo);

  // Node ranges (solved suits) and equities.
  const heroRange = reachRange(L.flop, node, false);
  const villRange = reachRange(L.flop, node, true);
  const eq = sweepPrepared(td.prep, heroRange, villRange);
  const heroEq = eq.heroCombo[heroCombo];
  const [ha, hb] = COMBO_CARDS[heroCombo];
  const hc = classifyHand([ha, hb], L.board);

  // Nut share: both ranges at equal weight, ranked by made-hand strength now.
  const s = td.prep.strengthNow;
  const tot = (r: Float64Array) => r.reduce((x, y) => x + y, 0);
  const th = tot(heroRange);
  const tv = tot(villRange);
  if (!(th > 0 && tv > 0)) return null;
  const items: { s: number; x: number }[] = [];
  for (let c = 0; c < NUM_COMBOS; c++) {
    if (heroRange[c] > 0) items.push({ s: s[c], x: heroRange[c] / th / 2 });
    if (villRange[c] > 0) items.push({ s: s[c], x: villRange[c] / tv / 2 });
  }
  items.sort((x, y) => y.s - x.s);
  let acc = 0;
  let thr = items.length ? items[0].s : 0;
  for (const it of items) {
    if (acc >= NUT_FRACTION) break;
    thr = it.s;
    acc += it.x;
  }
  const nut = (r: Float64Array, t: number) => {
    let x = 0;
    for (let c = 0; c < NUM_COMBOS; c++) if (r[c] > 0 && s[c] >= thr) x += r[c];
    return t > 0 ? x / t : 0;
  };

  const mix = rangeMix(node);
  const nodeAggregate: Record<ActionId, number> = {};
  node.actions.forEach((t, a) => (nodeAggregate[e.tokens.get(t)!] = r3(mix[a])));
  const villainResponse = villainResponses(L, e.tokens);
  const lineShare = opponentLineShare(L);
  let confidence = solverConfidence(actions, bestId);
  const uncertainWhy = lineShare < RARE_LINE ? 'solver_rare_line' : null;
  if (uncertainWhy) confidence = 'uncertain';

  const cfg = configFor(spot.depth);
  const st = replay(cfg, spot.history);
  const behind = Math.min(st.stacks[spot.opener], st.stacks.BB);
  const boardType = classifyFlop(spot.board.slice(0, 3));
  const villain: Seat = spot.hero === spot.opener ? 'BB' : spot.opener;
  const facts: SpotFacts = {
    rangeEquity: { hero: r3(eq.heroEquity), villain: r3(1 - eq.heroEquity) },
    nutShare: { hero: r3(nut(heroRange, th)), villain: r3(nut(villRange, tv)) },
    heroHandClass: hc.label,
    heroHandGroup: group,
    heroEquity: r3(Number.isFinite(heroEq) ? heroEq : 0),
    boardType,
    boardTypeName: BOARD_TYPE_NAMES.get(boardType) ?? boardType,
    spr: r2(behind / spot.pot),
    handPlan: handPlanOf(group, bestId, Number.isFinite(heroEq) ? heroEq : 0),
    nodeAggregate,
    model: 'solver',
    solverExploitability: r3(L.file.exploitabilityPct),
    solverData: L.dataVersion,
    opponentLineShare: r3(lineShare),
  };
  if (uncertainWhy) facts.uncertainWhy = uncertainWhy;
  const signals = responseSignals(L, td, heroCombo, e.tokens);
  facts.coach = {
    comparison: uncertainWhy ? undefined : comparisonHand(e, td, eq.heroCombo),
    villainRange: describeRange(td.prep, villRange, L.board, heroCombo, 0),
    beatNow: shareBeatenNow(td.prep, villRange, heroCombo),
    actions: signals,
    otherBet: uncertainWhy ? undefined : otherBet(L, td, heroCombo, spot),
  } satisfies CoachFacts;
  const eqVsCont: Record<string, number> = {};
  for (const [id, sg] of Object.entries(signals)) if (sg.eqCont !== undefined) eqVsCont[id] = sg.eqCont;
  if (Object.keys(eqVsCont).length) facts.eqVsCont = eqVsCont;
  if (spot.toCall > 0) facts.potOdds = r3(spot.toCall / (spot.pot + spot.toCall));

  // Reasons (rendered by the explanation templates). First the reasoning in words, then the numbers.
  const byId = new Map(actions.map((a) => [a.id, a]));
  const heroMix = mixText(actions.map((a) => [a.label, a.freq]));
  const rangeMixText = mixText(node.actions.map((t, a) => [byId.get(e.tokens.get(t)!)!.label, mix[a]]));
  const aggrTokens = node.actions.map((t, a) => ({ id: e.tokens.get(t)!, f: mix[a] })).filter((x) => actionKind(x.id) === 'aggressive');
  const mainAggr = aggrTokens.sort((x, y) => y.f - x.f)[0];
  const lastVillain = [...spot.history.filter((h) => h.street !== 'preflop')].reverse().find((h) => h.seat !== spot.hero && ['bet', 'raise', 'allin'].includes(h.action.kind));
  // When facing a bet or raise: how much of the opponent's range took that exact bet or raise.
  let villainAggrShare = 0;
  if (spot.toCall > 0) {
    for (let k = L.line.length - 1; k >= 0; k--) {
      const prev = L.flop.nodes.get(L.line.slice(0, k).join(' ')) ?? L.turn?.nodes.get(L.line.slice(0, k).join(' '));
      if (!prev || prev.player === heroP) continue;
      const a = prev.actions.indexOf(L.line[k]);
      villainAggrShare = a >= 0 ? rangeMix(prev)[a] : 0;
      break;
    }
  }
  const villainAllIn = Math.min(st.stacks[spot.opener], st.stacks.BB) <= 1e-6 || spot.toCall >= (st.stacks[spot.hero] ?? Infinity) - 1e-6;
  const reasoning = solverReasoning({
    hero: spot.hero,
    villain,
    villainAggrShare,
    made: !['ace_high', 'king_high', 'no_pair', 'board_plays'].includes(hc.made),
    noMoreBetting: spot.toCall > 0 && villainAllIn,
    villainAction: lastVillain ? (lastVillain.action.kind === 'bet' ? 'betting' : lastVillain.action.kind === 'raise' ? 'raising' : 'all-in') : 'betting',
    heroIsRaiser: spot.hero === spot.opener,
    facing: spot.toCall > 0,
    checkEndsStreet: spot.toCall === 0 && spot.hero === spot.opener,
    street: spot.board.length === 3 ? 'flop' : 'turn',
    boardType,
    hand: hc.label.charAt(0).toUpperCase() + hc.label.slice(1),
    group,
    heroEq: Number.isFinite(heroEq) ? heroEq : 0,
    outs: hc.outs,
    rangeEq: eq.heroEquity,
    heroNut: nut(heroRange, th),
    villainNut: nut(villRange, tv),
    rangeAggr: aggrTokens.reduce((x, y) => x + y.f, 0),
    rangeMainSize: mainAggr ? sizeLabel(byId.get(mainAggr.id)?.label ?? '') : '',
    potOdds: spot.toCall > 0 ? spot.toCall / (spot.pot + spot.toCall) : undefined,
    actions,
    bestId,
    signals,
    noise: EV_NOISE,
  });
  facts.handRole = reasoning.role;
  facts.whyNot = reasoning.whyNot;
  const reasons: Reason[] = [...reasoning.reasons];
  const evs = actions.map((a) => a.ev);
  const spread = Math.max(...evs) - Math.min(...evs);
  const sz = sizeGap(actions, bestId);
  // Fourth bullet: the bet size when there is a choice of sizes, else a note when every option is close.
  const pure = confidence === 'clear';
  if (sz && bestId === sz.best.id && reasoning.whyNot[sz.other.id]) reasons.push({ key: reasoning.whyNot[sz.other.id].key, level: 'short', vars: reasoning.whyNot[sz.other.id].vars });
  else if (actions.length > 1 && spread <= acceptableLoss(spot.pot) && !pure) reasons.push({ key: 'solver_all_close', level: 'short', vars: { spread: spread.toFixed(2) } });
  if (actions.length > 1 && spread <= acceptableLoss(spot.pot) && pure) reasons.push({ key: 'solver_all_close_pure', level: 'detail', vars: { spread: spread.toFixed(2) } });
  reasons.push({ key: 'range_solver', level: 'detail', vars: { hero: spot.hero, villain, heq: Math.round(eq.heroEquity * 100), veq: Math.round((1 - eq.heroEquity) * 100) } });
  reasons.push({ key: 'nut_solver', level: 'detail', vars: { hero: spot.hero, villain, hnut: Math.round(nut(heroRange, th) * 100), vnut: Math.round(nut(villRange, tv) * 100) } });
  reasons.push({ key: 'solver_hand', level: 'detail', vars: { hand: hc.label, eq: Math.round((Number.isFinite(heroEq) ? heroEq : 0) * 100), villain } });
  reasons.push({ key: heroMix.includes(',') ? 'solver_hand_mix' : 'solver_hand_pure', level: 'detail', vars: { mix: heroMix || actions[0].label } });
  if (actions.length > 1 && spread > acceptableLoss(spot.pot)) {
    const top = byId.get(bestId)!;
    const other = actions.filter((a) => actionKind(a.id) !== actionKind(top.id)).sort((a, b) => b.ev - a.ev)[0];
    const gap = decisionGap(actions, bestId);
    if (other && gap > EV_NOISE) reasons.push({ key: 'solver_gap', level: 'detail', vars: { best: top.label, second: other.label, gap: gap.toFixed(2) } });
    if (sz) reasons.push({ key: sz.gap <= EV_NOISE ? 'solver_size_close' : 'solver_size_gap', level: 'detail', vars: { best: sz.best.label, second: sz.other.label, gap: sz.gap.toFixed(2) } });
  }
  for (const [id, resp] of Object.entries(villainResponse)) {
    const parts = Object.entries(resp)
      .filter(([, f]) => f >= 0.01)
      .map(([k, f]) => `${k === 'raise:3x' ? 'raises' : k === 'allin' ? 'goes all-in' : k === 'fold' ? 'folds' : k === 'call' ? 'calls' : k} ${Math.round(f * 100)}%`);
    if (parts.length) reasons.push({ key: 'solver_villain_response', level: 'detail', vars: { villain, action: byId.get(id)?.label ?? id, list: parts.join(', ') } });
  }
  reasons.push({ key: 'solver_range_mix', level: 'detail', vars: { hero: spot.hero, mix: rangeMixText } });
  reasons.push({ key: 'solver_evs', level: 'detail', vars: { list: actions.map((a) => `${a.label} ${a.ev >= 0 ? '+' : ''}${a.ev.toFixed(2)} (${Math.round(a.freq * 100)}%)`).join(', ') } });
  if (uncertainWhy) reasons.push({ key: 'uncertain_solver_rare_line', level: 'short', vars: { villain, share: Math.max(0.1, Math.round(lineShare * 1000) / 10) } });

  // Hand classes are invariant under suit permutations. Keep blockers and ranges in solver suits.
  const labels = rangeLabels(spot, L);
  const display = {
    hero: rangeDisplay(td.sides[heroP], L.board, labels.hero, (i) => node.reach[i] / 255, {
      ids: node.actions.map((t) => e.tokens.get(t)!),
      freq: (i, k) => node.freq[k * node.n + i] / 255,
    }),
    villain: rangeDisplay(td.sides[1 - heroP], [...L.board, ha, hb], labels.villain, (i) => node.oppReach[i] / 255),
  };

  return {
    spotId: spot.id,
    node: spot.node,
    actions,
    bestId,
    confidence,
    facts,
    reasons,
    source: 'solver',
    contentVersion: CONTENT_VERSION,
    display,
    aggregates: { heroRange: nodeAggregate, villainResponse },
  };
}

function rangeLabels(spot: Spot, L: Located): { hero: string; villain: string } {
  const hero = spot.hero;
  const villain: Seat = hero === spot.opener ? 'BB' : spot.opener;
  const street = L.turn ? 'turn' : 'flop';
  const last = [...spot.history].reverse().find((h) => h.street === street && h.seat === villain);
  const did = !last ? 'reaching here' : last.action.kind === 'check' ? 'checked' : last.action.kind === 'bet' ? 'bet' : last.action.kind === 'raise' ? 'raised' : last.action.kind === 'allin' ? 'went all-in' : last.action.kind === 'call' ? 'called' : 'acted';
  return { hero: `${hero} range here (${street}, solver)`, villain: `${villain} range that ${did}` };
}

// ---------------------------------------------------------------------------------------------
// Node context for the spot generator

export async function solverNodeContext(req: NodeContextRequest): Promise<NodeContext | null> {
  const L = await locate(req.depth, req.opener, req.board, req.postflopHistory);
  if (!L) return null;
  const td = treeData(L);
  const node = L.node;
  const p = node.player;
  const heroSeat: Seat = p === 0 ? 'BB' : req.opener;
  const inv = inversePerm(L.perm);
  const heroRange = new Float64Array(NUM_COMBOS);
  const villainRange = new Float64Array(NUM_COMBOS);
  const heroGroups: (HandGroup | '')[] = new Array(NUM_COMBOS).fill('');
  const dealt = (list: Uint8Array, i: number) => comboIndex(permCard(list[2 * i], inv), permCard(list[2 * i + 1], inv));
  const hl = L.flop.hands!.cards[p];
  for (let i = 0; i < node.n; i++) {
    const w = node.reach[i] / 255;
    if (!(w > 0)) continue;
    const c = dealt(hl, i);
    heroRange[c] = w;
    heroGroups[c] = groupOfCombo(L, td, p, td.sides[p].combo[i]);
  }
  const vl = L.flop.hands!.cards[1 - p];
  for (let i = 0; i < node.oppReach.length; i++) if (node.oppReach[i] > 0) villainRange[dealt(vl, i)] = node.oppReach[i] / 255;
  const mix = rangeMix(node);
  const heroActionFreqs: Record<ActionId, number> = {};
  // Ids of the node's actions: from the legal menu at the node.
  const probe = {
    id: '', node: req.node, depth: req.depth, opener: req.opener, defender: 'BB' as Seat, hero: heroSeat, heroCards: [0, 1] as [Card, Card], board: req.board,
    history: [...preflopOf(req), ...req.postflopHistory], pot: 0, stacks: {}, toCall: 0,
  };
  for (const l of legalActions(probe)) {
    const k = node.actions.indexOf(token({ street: 'flop', seat: heroSeat, action: l.action }));
    if (k >= 0) heroActionFreqs[l.id] = mix[k];
  }
  return { heroSeat, heroRange, villainRange, heroActionFreqs, heroGroups };
}

function preflopOf(req: NodeContextRequest): HistoryItem[] {
  const cfg = configFor(req.depth);
  // Same preflop line as every trained postflop spot: the opener opens, the BB calls.
  return srpPreflop(cfg, req.opener);
}
