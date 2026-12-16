/**
 * Builds the table picture (TableView) and the action-history lines for any Spot, from the same
 * chip accounting the strategy uses (strategy/game.ts). Used by the flag re-open view and the demo
 * controller; the real session controller supplies its own TableView.
 */
import { SEAT_ORDER, configFor, replay } from '../strategy/game';
import type { HistoryItem, Spot, Street } from '../strategy/types';
import type { SeatView, TableView } from './components/Table';
import { fmtBB } from './format';

export const streetOf = (spot: Pick<Spot, 'board'>): Street => (spot.board.length === 0 ? 'preflop' : spot.board.length === 3 ? 'flop' : 'turn');

function verb(h: HistoryItem): string {
  const a = h.action;
  switch (a.kind) {
    case 'fold':
      return 'folds';
    case 'check':
      return 'checks';
    case 'call':
      return 'calls';
    case 'allin':
      return `goes all-in${a.to ? ` (${fmtBB(a.to)}bb)` : ''}`;
    case 'bet':
      return `bets ${fmtBB(a.to ?? 0)}bb`;
    case 'raise':
      if (a.size === 'open') return `opens ${fmtBB(a.to ?? 0)}bb`;
      if (a.size === '3bet') return `3-bets to ${fmtBB(a.to ?? 0)}bb`;
      return `raises to ${fmtBB(a.to ?? 0)}bb`;
  }
}

const STREET_LABEL: Record<Street, string> = { preflop: 'Preflop', flop: 'Flop', turn: 'Turn', river: 'River' };

/** One line per street, e.g. "Preflop: folds to BTN, BTN opens 2.2bb, SB folds, BB calls". */
export function historyLines(spot: Pick<Spot, 'history' | 'depth' | 'board' | 'hero'>): string[] {
  const cfg = configFor(spot.depth);
  const lines: string[] = [];
  const byStreet = new Map<Street, HistoryItem[]>();
  for (const h of spot.history) {
    const list = byStreet.get(h.street) ?? [];
    list.push(h);
    byStreet.set(h.street, list);
  }
  const current = streetOf(spot);
  for (const street of ['preflop', 'flop', 'turn', 'river'] as Street[]) {
    const items = byStreet.get(street);
    if (!items?.length) continue;
    const parts: string[] = [];
    let i = 0;
    // Leading folds collapse into "folds to X".
    while (i < items.length && items[i].action.kind === 'fold') i++;
    if (i >= 2 && i < items.length) parts.push(`folds to ${items[i].seat}`);
    else if (i >= 2 && street === current) parts.push(`folds to ${spot.hero}`);
    else for (let k = 0; k < i; k++) parts.push(`${items[k].seat} folds`);
    for (; i < items.length; i++) parts.push(`${items[i].seat} ${verb(items[i])}`);
    let label = STREET_LABEL[street];
    if (street !== 'preflop') {
      // Pot at the start of the street.
      const before = spot.history.slice(0, spot.history.indexOf(items[0]));
      label += ` (${fmtBB(replay(cfg, before).pot)}bb)`;
    }
    lines.push(`${label}: ${parts.join(', ')}`);
  }
  if (current !== 'preflop' && !byStreet.get(current)?.length) {
    lines.push(`${STREET_LABEL[current]} (${fmtBB(replay(cfg, spot.history).pot)}bb): first to act`);
  }
  return lines;
}

/** Table picture for a spot: seats in UTG..BB order, current-street bets, pot and SPR. */
export function spotToTableView(spot: Spot): TableView {
  const cfg = configFor(spot.depth);
  const st = replay(cfg, spot.history);
  const street = streetOf(spot);
  const sameStreet = st.street === street;
  // Last action label on the current street for each seat.
  const last = new Map<string, string>();
  for (const h of spot.history) if (h.street === street) last.set(h.seat, verb(h));
  const villain = spot.hero === spot.opener ? spot.defender : spot.opener;
  const seats: SeatView[] = SEAT_ORDER.map((seat) => {
    const inHand = seat === spot.hero || seat === villain;
    return {
      seat,
      stack: st.stacks[seat],
      folded: st.folded.has(seat) || (street !== 'preflop' && !inHand),
      bet: sameStreet ? (st.streetBets[seat] ?? 0) : 0,
      isHero: seat === spot.hero,
      isButton: seat === 'BTN',
      label: last.get(seat),
      cards: seat === spot.hero ? spot.heroCards : inHand ? 'back' : undefined,
    };
  });
  const behind = Math.min(st.stacks[spot.hero], st.stacks[villain]);
  return {
    seats,
    board: spot.board,
    boardSlots: street === 'preflop' ? 0 : street === 'flop' ? 3 : 4,
    pot: st.pot,
    spr: street === 'preflop' || st.pot <= 0 ? undefined : behind / st.pot,
  };
}
