import type { Card } from '../../core/cards';
import { type LegalAction, legalActions } from '../actions';
import { configFor, replay, srpPreflopHistory } from '../game';
import type { HistoryItem, NodeId, Seat, Spot, Street } from '../types';

/*
 * The betting tree of one street. Every option list comes from legalActions() on a probe spot, so
 * the model, the UI and the grader use the same menus and amounts. Pots and contributions come
 * from replaying the history.
 *
 * The tree is written from the bettor's side: the player who acts first in it (after the BB's
 * check when the raiser bets first). In the flop tree and the turn barrel / delayed c-bet trees the
 * bettor is the raiser; in the turn probe tree (flop checked through, BB first to act) the bettor
 * is the BB and the responder is the raiser. Fields named `ip*` belong to the bettor and `bb*` to
 * the responder; `first` / `resp` give the seats.
 *
 *   bettor: check | bet sizes | all-in (when offered)
 *     responder vs a bet: fold | call | raise 3x (when offered) | all-in
 *       bettor vs a raise: fold | call | all-in (when offered)
 *         responder vs that all-in: fold | call
 *       bettor vs a responder all-in: fold | call
 *     responder vs a bettor all-in: fold | call
 */

/** Node ids of the four decision levels of a tree (root, responder, bettor vs raise, responder vs all-in). */
export interface TreeNodes {
  root: NodeId;
  resp: NodeId;
  xr: NodeId;
  jam: NodeId;
}

/** Which tree of a street: the flop, the turn after a flop bet-call (barrel), or the turn after a flop check-check (delay = BB checks, probe = BB bets first). */
export type TreeKind = 'flop' | 'barrel' | 'delay' | 'probe';

export const TREE_NODES: Record<TreeKind, TreeNodes> = {
  flop: { root: 'flop_cbet', resp: 'flop_bb_vs_cbet', xr: 'flop_ip_vs_xr', jam: 'flop_bb_vs_cbet' },
  barrel: { root: 'turn_barrel', resp: 'turn_bb_vs_barrel', xr: 'turn_ip_vs_xr', jam: 'turn_bb_vs_barrel' },
  delay: { root: 'turn_delay', resp: 'turn_bb_vs_barrel', xr: 'turn_ip_vs_xr', jam: 'turn_bb_vs_barrel' },
  probe: { root: 'turn_bb_probe', resp: 'turn_ip_vs_probe', xr: 'turn_bb_probe', jam: 'turn_ip_vs_probe' },
};

/** Chip state after a sequence, from the street's point of view. */
export interface Chips {
  pot: number;
  ip: number; // bettor's chips put in on this street (the raiser, except in the turn probe tree)
  bb: number; // responder's chips put in on this street
  behind: number; // smaller remaining stack
}

export interface JamNode {
  /** Raiser's all-in over the raise. */
  act: LegalAction;
  /** BB's options facing it (fold / call). */
  bbActs: LegalAction[];
  /** Pot before the BB acts. */
  pot: number;
  /** After the BB calls. */
  called: Chips;
  /** BB's chips in when it folds. */
  bbIn: number;
}

export interface XrNode {
  /** BB's raise or all-in. */
  act: LegalAction;
  /** Raiser's options (fold / call / all-in). */
  ipActs: LegalAction[];
  /** Pot before the raiser acts. */
  pot: number;
  /** Raiser's and BB's chips in before the raiser acts. */
  ipIn: number;
  bbIn: number;
  /** After the raiser calls. */
  called: Chips;
  /** Raiser's all-in, when offered. */
  jam: JamNode | null;
  history: HistoryItem[];
}

export interface BetNode {
  /** Raiser's bet or all-in. */
  act: LegalAction;
  /** BB's options. */
  bbActs: LegalAction[];
  /** Pot before the BB acts. */
  pot: number;
  ipIn: number;
  /** After the BB calls. */
  called: Chips;
  /** Per BB action: the node it leads to (raise / all-in), null for fold and call. */
  xr: (XrNode | null)[];
  history: HistoryItem[];
}

export interface StreetTree {
  street: Street;
  kind: TreeKind;
  nodes: TreeNodes;
  /** Bettor (acts first in the tree) and responder seats. */
  first: Seat;
  resp: Seat;
  depth: number;
  opener: Seat;
  board: Card[];
  /** Pot at the start of the street. */
  pot0: number;
  /** Effective stack behind at the start of the street. */
  behind0: number;
  /** Bettor's options at the root. */
  ipActs: LegalAction[];
  /** Per bettor action: the responder node (null for check). */
  bets: (BetNode | null)[];
  /** History up to the bettor's decision (preflop + earlier streets + the BB's check when the raiser bets first). */
  history: HistoryItem[];
}

const isAggr = (l: LegalAction): boolean => l.action.kind === 'bet' || l.action.kind === 'raise' || l.action.kind === 'allin';

function probe(depth: number, node: NodeId, opener: Seat, hero: Seat, board: Card[], history: HistoryItem[]): Spot {
  return { id: '', node, depth, opener, defender: 'BB', hero, heroCards: [0, 1], board, history, pot: 0, stacks: {}, toCall: 0 };
}

/**
 * Tree of one street. `prefix` is the postflop history before this street (the flop line for a
 * turn tree). The flop and turn barrel / delay trees start after the BB's check (bettor = raiser);
 * the probe tree starts with the BB to act (bettor = BB).
 */
export function buildStreetTree(depth: number, opener: Seat, board: Card[], prefix: HistoryItem[] = [], kind?: TreeKind): StreetTree {
  const cfg = configFor(depth);
  const street: Street = board.length === 3 ? 'flop' : 'turn';
  const k: TreeKind = kind ?? (street === 'flop' ? 'flop' : 'barrel');
  const nodes = TREE_NODES[k];
  const first: Seat = k === 'probe' ? 'BB' : opener;
  const resp: Seat = k === 'probe' ? opener : 'BB';
  const base = [...srpPreflopHistory(cfg, opener), ...prefix];
  const hist0: HistoryItem[] = k === 'probe' ? base : [...base, { street, seat: 'BB', action: { kind: 'check' } }];
  const chips = (h: HistoryItem[]): Chips => {
    const st = replay(cfg, h);
    const same = st.street === street;
    return {
      pot: st.pot,
      ip: same ? (st.streetBets[first] ?? 0) : 0,
      bb: same ? (st.streetBets[resp] ?? 0) : 0,
      behind: Math.min(st.stacks[opener], st.stacks.BB),
    };
  };
  const c0 = chips(hist0);
  const ipActs = legalActions(probe(depth, nodes.root, opener, first, board, hist0));
  const bets: (BetNode | null)[] = ipActs.map((s) => {
    if (!isAggr(s)) return null;
    const hist1 = [...hist0, { street, seat: first, action: s.action }];
    const c1 = chips(hist1);
    const bbActs = legalActions(probe(depth, nodes.resp, opener, resp, board, hist1));
    const called = chips([...hist1, { street, seat: resp, action: { kind: 'call' } }]);
    const xr: (XrNode | null)[] = bbActs.map((x) => {
      if (!isAggr(x)) return null;
      const hist2 = [...hist1, { street, seat: resp, action: x.action }];
      const c2 = chips(hist2);
      const ipActs2 = legalActions(probe(depth, nodes.xr, opener, first, board, hist2));
      const xCalled = chips([...hist2, { street, seat: first, action: { kind: 'call' } }]);
      const jamAct = ipActs2.find((a) => a.action.kind === 'allin') ?? null;
      let jam: JamNode | null = null;
      if (jamAct) {
        const hist3 = [...hist2, { street, seat: first, action: jamAct.action }];
        const c3 = chips(hist3);
        jam = {
          act: jamAct,
          bbActs: legalActions(probe(depth, nodes.jam, opener, resp, board, hist3)),
          pot: c3.pot,
          called: chips([...hist3, { street, seat: resp, action: { kind: 'call' } }]),
          bbIn: c3.bb,
        };
      }
      return { act: x, ipActs: ipActs2, pot: c2.pot, ipIn: c2.ip, bbIn: c2.bb, called: xCalled, jam, history: hist2 };
    });
    return { act: s, bbActs, pot: c1.pot, ipIn: c1.ip, called, xr, history: hist1 };
  });
  return { street, kind: k, nodes, first, resp, depth, opener, board, pot0: c0.pot, behind0: c0.behind, ipActs, bets, history: hist0 };
}

/** Index of an action id in a list, or -1. */
export const indexOfId = (acts: readonly LegalAction[], id: string): number => acts.findIndex((a) => a.id === id);
