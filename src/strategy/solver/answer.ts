import contentVersionFile from '../../../content/version.json';
import type { Card } from '../../core/cards';
import { cardToString } from '../../core/cards';
import { classifyHand } from '../../core/handclass';
import { COMBO_CARDS, NUM_COMBOS, comboIndex } from '../../core/hands';
import { type PreparedBoard, prepareBoard, sweepPrepared } from '../../equity/prepared';
import { legalActions } from '../actions';
import { UnsolvedSpotError } from '../errors';
import { configFor, replay, srpPreflopHistory } from '../game';
import { finalizeActions, solverConfidence } from '../grade';
import type { NodeContext, NodeContextRequest } from '../node-context';
import type { ActionEval, ActionId, HandGroup, HistoryItem, Seat, Spot, SpotActions, SpotFacts, StrategyResult, Street } from '../types';
import { type SolverFile, type SolverNode, pairKey } from './format';
import { bucketName, describeRange, heroVsEach, shareBeatenNow } from './buckets';
import type { CoachAction, CoachFacts, Example } from './coachfacts';
import { GROUPS, groupOf, weightedPercentiles } from './groups';
import { rangeDisplay } from './range-display';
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
/** The strongest hands that count as the nuts: this share of both ranges together. */
const NUT_FRACTION = 0.08;
/** Opponent hands rarer than this at a decision are not used as examples. */
const EXAMPLE_MIN_WEIGHT = 0.2;

const r3 = (x: number): number => Math.round(x * 1000) / 1000;
const r2 = (x: number): number => Math.round(x * 100) / 100;

// ---------------------------------------------------------------------------------------------
// Locating a spot

export interface Located {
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

/** The turn files that follow a flop line: 'x' checked through, 's' or 'l' that bet size called. */
function turnKey(depth: number, opener: Seat, line: string): string | undefined {
  if (line === 'X X') return 'x';
  const cfg = configFor(depth);
  const { pot } = replay(cfg, srpPreflopHistory(cfg, opener));
  const size = cfg.postflop.betSizes.flop.find((b) => line === `X B${Math.round(b.potFraction * pot * 100)} C`);
  return size?.id[0];
}

/** Finds a spot's node in the solver files. Throws UnsolvedSpotError when the board or the line isn't stored. */
export async function locate(depth: number, opener: Seat, board: readonly Card[], postflop: readonly HistoryItem[]): Promise<Located> {
  const idx = await solverIndex();
  const { canon, perms } = canonicalPerms(board.slice(0, 3));
  const turns = idx.depth === depth ? idx.flops[opener]?.[canon] : undefined;
  if (!turns || board.length > 4) throw new UnsolvedSpotError();
  const tokens = (street: Street): string[] => postflop.filter((h) => h.street === street).map(token);
  const flopLine = tokens('flop');
  let perm = perms[0];
  let line = flopLine;
  let turn: SolverFile | null = null;
  if (board.length === 4) {
    const stored = perms.find((p) => turns.includes(cardToString(permCard(board[3], p))));
    const key = turnKey(depth, opener, flopLine.join(' '));
    if (stored === undefined || !key) throw new UnsolvedSpotError();
    perm = stored;
    const card = cardToString(permCard(board[3], perm));
    turn = await turnFile(opener, canon, key, card);
    line = [...flopLine, card, ...tokens('turn')];
  }
  const flop = await flopFile(opener, canon);
  const file = turn ?? flop;
  const node = file.nodes.get(line.join(' '));
  if (!node) throw new UnsolvedSpotError();
  return { depth, opener, canon, perm, board: board.map((c) => permCard(c, perm)), flop, turn, file, line, node };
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
      group[i] = GROUPS.indexOf(groupOf(classifyHand([a, b], L.board), pct[k], e[k], L.turn !== null));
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

/** Collects one kind of opponent hand and returns a typical one: the likeliest hand of the biggest group. */
function typicalHand(L: Located, td: TreeData) {
  const groups = new Map<string, { total: number; top: number; combo: number }>();
  return {
    add(combo: number, weight: number, importance = 1): void {
      if (weight < EXAMPLE_MIN_WEIGHT) return;
      const name = bucketName(td.prep, L.board, combo);
      const g = groups.get(name) ?? { total: 0, top: 0, combo };
      g.total += weight * importance;
      if (weight >= g.top) Object.assign(g, { top: weight, combo });
      groups.set(name, g);
    },
    get(): Example | undefined {
      const best = [...groups.values()].sort((a, b) => b.total - a.total)[0];
      const inverse = inversePerm(L.perm);
      return best && (COMBO_CARDS[best.combo].map((c) => permCard(c, inverse)) as Example);
    },
  };
}

/** What happens after each of the hero's bets and raises, against the hero's exact cards. */
function responseSignals(L: Located, td: TreeData, heroCombo: number, ids: Map<string, ActionId>): Record<ActionId, CoachAction> {
  const out: Record<ActionId, CoachAction> = {};
  const vs = heroVsEach(td.prep, heroCombo);
  const strength = td.prep.strengthNow;
  for (const t of L.node.actions) {
    const child = /^[BRA]/.test(t) && L.file.nodes.get([...L.line, t].join(' '));
    if (!child) continue;
    const { combo } = td.sides[child.player];
    const sum = { cont: 0, eqCont: 0, fold: 0 };
    const iF = child.actions.indexOf('F');
    const iC = child.actions.indexOf('C');
    const share = (action: number, h: number) => (action < 0 ? 0 : (child.reach[h] * child.freq[action * child.n + h]) / 255 / 255);
    const worseCall = typicalHand(L, td);
    const worseFold = typicalHand(L, td);
    const betterFold = typicalHand(L, td);
    const betterContinue = typicalHand(L, td);
    for (let h = 0; h < child.n; h++) {
      const c = combo[h];
      // Hands blocked by the board or the hero's cards have no equity.
      if (!child.reach[h] || !Number.isFinite(vs[c]) || COMBO_CARDS[heroCombo].some((x) => COMBO_CARDS[c].includes(x))) continue;
      const folds = share(iF, h);
      const continues = child.reach[h] / 255 - folds;
      if (strength[c] < strength[heroCombo]) {
        // Among weaker hands that fold, the ones most likely to have caught up say the most.
        worseFold.add(c, folds, 1 - vs[c]);
        worseCall.add(c, share(iC, h));
      } else if (strength[c] > strength[heroCombo]) {
        betterFold.add(c, folds);
        betterContinue.add(c, continues);
      }
      sum.cont += continues;
      sum.fold += folds;
      sum.eqCont += continues * vs[c];
    }
    out[ids.get(t)!] = {
      fold: sum.fold ? r3(sum.fold / (sum.cont + sum.fold)) : 0,
      eqCont: sum.cont ? r3(sum.eqCont / sum.cont) : undefined,
      worseCall: worseCall.get(),
      worseFold: worseFold.get(),
      betterFold: betterFold.get(),
      betterContinue: betterContinue.get(),
    };
  }
  return out;
}

/** Typical opponent hands that are behind and ahead of the hero right now. */
function currentHands(L: Located, td: TreeData, range: Float64Array, heroCombo: number): Pick<CoachFacts, 'behind' | 'ahead'> {
  const strength = td.prep.strengthNow;
  const behind = typicalHand(L, td);
  const ahead = typicalHand(L, td);
  for (let c = 0; c < NUM_COMBOS; c++) {
    if (!range[c] || COMBO_CARDS[heroCombo].some((x) => COMBO_CARDS[c].includes(x))) continue;
    if (strength[c] < strength[heroCombo]) behind.add(c, range[c]);
    else if (strength[c] > strength[heroCombo]) ahead.add(c, range[c]);
  }
  return { behind: behind.get(), ahead: ahead.get() };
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

async function evaluate(spot: Spot): Promise<Evaluated> {
  const L = await locate(spot.depth, spot.opener, spot.board, spot.history.filter((h) => h.street !== 'preflop'));
  const { node } = L;
  const player = spot.hero === 'BB' ? 0 : 1;
  const [a, b] = spot.heroCards.map((c) => permCard(c, L.perm));
  const heroIdx = handMaps(L.flop)[player].get(pairKey(a, b));
  // A hand that never reaches this node has no solver values: its EVs are all zero.
  if (node.player !== player || heroIdx === undefined || (node.reach[heroIdx] === 0 && node.actions.every((_, k) => node.ev[k * node.n + heroIdx] === 0)))
    throw new UnsolvedSpotError();
  const tokens = new Map<string, ActionId>();
  const actions = legalActions(spot).map((l): ActionEval => {
    const t = token({ street: 'flop', seat: spot.hero, action: l.action });
    tokens.set(t, l.id);
    return { id: l.id, action: l.action, label: l.label, ...solverValues(node, node.actions.indexOf(t), heroIdx) };
  });
  // Never answer from a node whose options differ from the ones on the table.
  if (tokens.size !== node.actions.length || !node.actions.every((t) => tokens.has(t))) throw new UnsolvedSpotError();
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
  let chosen: { combo: number; action: ActionId } | undefined;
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
    chosen = { combo, action };
    distance = gap;
  }
  if (!chosen) return;
  const cards = COMBO_CARDS[chosen.combo];
  return {
    cards: cards.map((c) => permCard(c, inv)) as Example,
    action: chosen.action,
    equity: equity[chosen.combo],
    hand: classifyHand(cards, L.board).label,
  };
}

/** Only the acting player's options, best first: enough to play a hand on, and cheaper than the full answer. */
export async function solverActions(spot: Spot): Promise<SpotActions> {
  const { actions, bestId } = await evaluate(spot);
  return { actions, bestId };
}

/** The solver's full answer for a spot. */
export async function solverStrategy(spot: Spot): Promise<StrategyResult> {
  const e = await evaluate(spot);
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
  if (!(th > 0 && tv > 0)) throw new UnsolvedSpotError();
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

  const rareLine = opponentLineShare(L) < RARE_LINE;
  const facts: SpotFacts = {
    rangeEquity: { hero: r3(eq.heroEquity), villain: r3(1 - eq.heroEquity) },
    nutShare: { hero: r3(nut(heroRange, th)), villain: r3(nut(villRange, tv)) },
    heroHandClass: hc.label,
    heroHandGroup: group,
    heroEquity: r3(Number.isFinite(heroEq) ? heroEq : 0),
  };
  facts.coach = {
    villainRange: describeRange(td.prep, villRange, L.board, heroCombo, 0),
    beatNow: shareBeatenNow(td.prep, villRange, heroCombo),
    ...currentHands(L, td, villRange, heroCombo),
    actions: responseSignals(L, td, heroCombo, e.tokens),
    comparison: rareLine ? undefined : comparisonHand(e, td, eq.heroCombo),
  } satisfies CoachFacts;
  if (spot.toCall > 0) facts.potOdds = r3(spot.toCall / (spot.pot + spot.toCall));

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
    confidence: rareLine ? 'uncertain' : solverConfidence(actions, bestId),
    facts,
    source: 'solver',
    contentVersion: CONTENT_VERSION,
    display,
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

export async function solverNodeContext(req: NodeContextRequest): Promise<NodeContext> {
  const L = await locate(req.depth, req.opener, req.board, req.postflopHistory);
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
    history: [...srpPreflopHistory(configFor(req.depth), req.opener), ...req.postflopHistory], pot: 0, stacks: {}, toCall: 0,
  };
  for (const l of legalActions(probe)) {
    const k = node.actions.indexOf(token({ street: 'flop', seat: heroSeat, action: l.action }));
    if (k >= 0) heroActionFreqs[l.id] = mix[k];
  }
  return { heroSeat, heroRange, villainRange, heroActionFreqs, heroGroups };
}
