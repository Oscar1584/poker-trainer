import type { Card } from '../../src/core/cards';
import { parseCards } from '../../src/core/cards';
import { legalActions } from '../../src/strategy/actions';
import { configFor, srpPreflopHistory } from '../../src/strategy/game';
import type { HistoryItem, NodeId, Seat, Spot } from '../../src/strategy/types';
import { finishSpot } from '../../src/spots/generate';

/**
 * Builds a flop spot: BB checks, then the given action ids (raiser bet id, BB raise id, and the
 * raiser's all-in over the raise: the BB facing it is node flop_bb_vs_cbet, as in full-hand mode).
 */
export function flopSpot(opener: Seat, board: Card[] | string, heroCards: [Card, Card] | string, line: string[] = []): Spot {
  const b = typeof board === 'string' ? parseCards(board) : board;
  const h = (typeof heroCards === 'string' ? parseCards(heroCards) : heroCards) as [Card, Card];
  const cfg = configFor(30);
  const history: HistoryItem[] = [...srpPreflopHistory(cfg, opener), { street: 'flop', seat: 'BB', action: { kind: 'check' } }];
  const nodes: NodeId[] = ['flop_cbet', 'flop_bb_vs_cbet', 'flop_ip_vs_xr', 'flop_bb_vs_cbet'];
  for (let i = 0; i < line.length; i++) {
    const node = nodes[i];
    const actor: Seat = i % 2 === 0 ? opener : 'BB';
    const probe = { id: '', node, depth: 30, opener, defender: 'BB' as Seat, hero: actor, heroCards: h, board: b, history, pot: 0, stacks: {}, toCall: 0 };
    const l = legalActions(probe).find((x) => x.id === line[i]);
    if (!l) throw new Error(`Action ${line[i]} not legal at ${node}`);
    history.push({ street: 'flop', seat: actor, action: l.action });
  }
  const node = nodes[line.length];
  const hero: Seat = line.length % 2 === 0 ? opener : 'BB';
  return finishSpot({ node, depth: 30, opener, defender: 'BB', hero, heroCards: h, board: b, history });
}

/**
 * Builds a turn spot. `flopLine` is 'x' (checked through) or the raiser's flop bet id (called by the
 * BB). `turnLine` lists the turn action ids from the BB's first action on: actors alternate BB,
 * raiser, BB, ... Examples: ['check'] = turn_barrel / turn_delay, ['check', 'bet:medium'] = BB facing
 * the bet, [] = turn_bb_probe, ['bet:medium'] = turn_ip_vs_probe, ['bet:medium', 'raise:3x'] = BB
 * facing a raise of its probe (node turn_bb_probe).
 */
export function turnSpot(
  opener: Seat,
  flop: Card[] | string,
  turn: Card | string,
  heroCards: [Card, Card] | string,
  flopLine: string,
  turnLine: string[] = [],
): Spot {
  const f = typeof flop === 'string' ? parseCards(flop) : flop;
  const t = typeof turn === 'string' ? parseCards(turn)[0] : turn;
  const board = [...f, t];
  const h = (typeof heroCards === 'string' ? parseCards(heroCards) : heroCards) as [Card, Card];
  const cfg = configFor(30);
  const history: HistoryItem[] = [...srpPreflopHistory(cfg, opener), { street: 'flop', seat: 'BB', action: { kind: 'check' } }];
  const flopProbe = (node: NodeId, hero: Seat) => ({ id: '', node, depth: 30, opener, defender: 'BB' as Seat, hero, heroCards: h, board: f, history, pot: 0, stacks: {}, toCall: 0 });
  const fl = legalActions(flopProbe('flop_cbet', opener)).find((x) => x.id === (flopLine === 'x' ? 'check' : flopLine));
  if (!fl) throw new Error(`Flop action ${flopLine} not legal`);
  history.push({ street: 'flop', seat: opener, action: fl.action });
  if (flopLine !== 'x') history.push({ street: 'flop', seat: 'BB', action: { kind: 'call' } });
  const nodeAt = (n: number): NodeId => {
    if (flopLine !== 'x') return (['turn_bb_vs_barrel', 'turn_barrel', 'turn_bb_vs_barrel', 'turn_ip_vs_xr', 'turn_bb_vs_barrel'] as NodeId[])[n];
    if (n === 0) return 'turn_bb_probe';
    if (turnLine[0] === 'check') return (['turn_bb_probe', 'turn_delay', 'turn_bb_vs_barrel', 'turn_ip_vs_xr', 'turn_bb_vs_barrel'] as NodeId[])[n];
    return (['turn_bb_probe', 'turn_ip_vs_probe', 'turn_bb_probe', 'turn_ip_vs_probe'] as NodeId[])[n];
  };
  for (let i = 0; i < turnLine.length; i++) {
    const actor: Seat = i % 2 === 0 ? 'BB' : opener;
    const probe = { id: '', node: nodeAt(i), depth: 30, opener, defender: 'BB' as Seat, hero: actor, heroCards: h, board, history, pot: 0, stacks: {}, toCall: 0 };
    const l = legalActions(probe).find((x) => x.id === turnLine[i]);
    if (!l) throw new Error(`Action ${turnLine[i]} not legal on the turn at step ${i}`);
    history.push({ street: 'turn', seat: actor, action: l.action });
  }
  const hero: Seat = turnLine.length % 2 === 0 ? 'BB' : opener;
  return finishSpot({ node: nodeAt(turnLine.length), depth: 30, opener, defender: 'BB', hero, heroCards: h, board, history });
}
