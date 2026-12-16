import type { Card } from '../src/core/cards';
import { parseCards } from '../src/core/cards';
import { legalActions } from '../src/strategy/actions';
import { configFor, srpPreflopHistory } from '../src/strategy/game';
import type { HistoryItem, NodeId, Seat, Spot } from '../src/strategy/types';
import { finishSpot } from '../src/spots/generate';

/** Builds a flop spot: BB checks, then the given action ids (raiser bet id, BB raise id). */
export function flopSpot(opener: Seat, board: Card[] | string, heroCards: [Card, Card] | string, line: string[] = []): Spot {
  const b = typeof board === 'string' ? parseCards(board) : board;
  const h = (typeof heroCards === 'string' ? parseCards(heroCards) : heroCards) as [Card, Card];
  const cfg = configFor(30);
  const history: HistoryItem[] = [...srpPreflopHistory(cfg, opener), { street: 'flop', seat: 'BB', action: { kind: 'check' } }];
  const nodes: NodeId[] = ['flop_cbet', 'flop_bb_vs_cbet', 'flop_ip_vs_xr'];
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
