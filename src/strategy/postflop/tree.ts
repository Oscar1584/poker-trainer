import type { Card } from '../../core/cards';
import { type LegalAction, legalActions } from '../actions';
import { configFor, replay, srpPreflopHistory } from '../game';
import type { HistoryItem, NodeId, Seat, Spot, Street } from '../types';

/*
 * The betting tree of one street where the BB checks to the raiser (flop after the preflop call;
 * later also the turn after a flop bet-call or check-check). Every option list comes from
 * legalActions() on a probe spot, so the model, the UI and the grader use the same menus and
 * amounts. Pots and contributions come from replaying the history.
 *
 *   raiser: check | bet sizes | all-in (when offered)
 *     BB vs a bet: fold | call | raise 3x (when offered) | all-in
 *       raiser vs a raise: fold | call | all-in (when offered)
 *         BB vs that all-in: fold | call (not a trained node; modelled by EV)
 *       raiser vs a BB all-in: fold | call
 *     BB vs a raiser all-in: fold | call
 */

/** Chip state after a sequence, from the street's point of view. */
export interface Chips {
  pot: number;
  ip: number; // raiser's chips put in on this street
  bb: number; // BB's chips put in on this street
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
  depth: number;
  opener: Seat;
  board: Card[];
  /** Pot at the start of the street. */
  pot0: number;
  /** Effective stack behind at the start of the street. */
  behind0: number;
  /** Raiser's options after the BB checks. */
  ipActs: LegalAction[];
  /** Per raiser action: the BB node (null for check). */
  bets: (BetNode | null)[];
  /** History up to the raiser's decision (preflop + earlier streets + BB check). */
  history: HistoryItem[];
}

const isAggr = (l: LegalAction): boolean => l.action.kind === 'bet' || l.action.kind === 'raise' || l.action.kind === 'allin';

function probe(depth: number, node: NodeId, opener: Seat, hero: Seat, board: Card[], history: HistoryItem[]): Spot {
  return { id: '', node, depth, opener, defender: 'BB', hero, heroCards: [0, 1], board, history, pot: 0, stacks: {}, toCall: 0 };
}

/**
 * Tree for the flop after open + BB call + BB check. `prefix` lets later streets pass the earlier
 * postflop history (everything before the BB's check on this street).
 */
export function buildStreetTree(depth: number, opener: Seat, board: Card[], prefix: HistoryItem[] = []): StreetTree {
  const cfg = configFor(depth);
  const street: Street = board.length === 3 ? 'flop' : 'turn';
  const nodes: Record<string, NodeId> = street === 'flop'
    ? { ip: 'flop_cbet', bb: 'flop_bb_vs_cbet', xr: 'flop_ip_vs_xr' }
    : { ip: 'turn_barrel', bb: 'turn_bb_vs_barrel', xr: 'turn_bb_vs_barrel' };
  const base = [...srpPreflopHistory(cfg, opener), ...prefix];
  const hist0: HistoryItem[] = [...base, { street, seat: 'BB', action: { kind: 'check' } }];
  const chips = (h: HistoryItem[]): Chips => {
    const st = replay(cfg, h);
    const same = st.street === street;
    return {
      pot: st.pot,
      ip: same ? (st.streetBets[opener] ?? 0) : 0,
      bb: same ? (st.streetBets.BB ?? 0) : 0,
      behind: Math.min(st.stacks[opener], st.stacks.BB),
    };
  };
  const c0 = chips(hist0);
  const ipActs = legalActions(probe(depth, nodes.ip, opener, opener, board, hist0));
  const bets: (BetNode | null)[] = ipActs.map((s) => {
    if (!isAggr(s)) return null;
    const hist1 = [...hist0, { street, seat: opener, action: s.action }];
    const c1 = chips(hist1);
    const bbActs = legalActions(probe(depth, nodes.bb, opener, 'BB', board, hist1));
    const called = chips([...hist1, { street, seat: 'BB', action: { kind: 'call' } }]);
    const xr: (XrNode | null)[] = bbActs.map((x) => {
      if (!isAggr(x)) return null;
      const hist2 = [...hist1, { street, seat: 'BB' as Seat, action: x.action }];
      const c2 = chips(hist2);
      const ipActs2 = legalActions(probe(depth, nodes.xr, opener, opener, board, hist2));
      const xCalled = chips([...hist2, { street, seat: opener, action: { kind: 'call' } }]);
      const jamAct = ipActs2.find((a) => a.action.kind === 'allin') ?? null;
      let jam: JamNode | null = null;
      if (jamAct) {
        const hist3 = [...hist2, { street, seat: opener, action: jamAct.action }];
        const c3 = chips(hist3);
        jam = {
          act: jamAct,
          bbActs: legalActions(probe(depth, nodes.bb, opener, 'BB', board, hist3)),
          pot: c3.pot,
          called: chips([...hist3, { street, seat: 'BB', action: { kind: 'call' } }]),
          bbIn: c3.bb,
        };
      }
      return { act: x, ipActs: ipActs2, pot: c2.pot, ipIn: c2.ip, bbIn: c2.bb, called: xCalled, jam, history: hist2 };
    });
    return { act: s, bbActs, pot: c1.pot, ipIn: c1.ip, called, xr, history: hist1 };
  });
  return { street, depth, opener, board, pot0: c0.pot, behind0: c0.behind, ipActs, bets, history: hist0 };
}

/** Index of an action id in a list, or -1. */
export const indexOfId = (acts: readonly LegalAction[], id: string): number => acts.findIndex((a) => a.id === id);
