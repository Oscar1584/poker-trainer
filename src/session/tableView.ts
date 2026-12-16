import { configFor, replay, SEAT_ORDER, villainOf } from '../strategy/game';
import type { HistoryItem, Seat, Spot } from '../strategy/types';
import type { SeatView, TableView } from '../ui/components/Table';
import { streetOfBoard } from '../spots/generate';

/** Table state for the UI at the moment the hero decides. */
export function tableView(spot: Spot): TableView {
  const cfg = configFor(spot.depth);
  const st = replay(cfg, spot.history);
  const street = streetOfBoard(spot.board);
  const sameStreet = st.street === street;
  const villain = villainOf(spot);
  const lastOnStreet = new Map<Seat, HistoryItem>();
  if (sameStreet) for (const h of spot.history) if (h.street === street) lastOnStreet.set(h.seat, h);
  const seats: SeatView[] = (cfg.seats as Seat[]).map((seat) => {
    const live = seat === spot.hero || seat === villain;
    const folded = st.folded.has(seat) || (street !== 'preflop' && !live);
    const h = lastOnStreet.get(seat);
    return {
      seat,
      stack: st.stacks[seat],
      folded,
      bet: sameStreet ? (st.streetBets[seat] ?? 0) : 0,
      isHero: seat === spot.hero,
      isButton: seat === 'BTN',
      label: h ? label(h) : undefined,
      cards: seat === spot.hero ? spot.heroCards : folded ? undefined : live || street === 'preflop' ? 'back' : undefined,
    };
  });
  const effective = Math.min(st.stacks[spot.hero], st.stacks[villain]);
  return {
    seats: SEAT_ORDER.map((s) => seats.find((x) => x.seat === s)!),
    board: spot.board,
    boardSlots: street === 'turn' ? 4 : street === 'river' ? 5 : 3,
    pot: spot.pot,
    spr: street === 'preflop' ? undefined : Math.round((effective / spot.pot) * 10) / 10,
  };
}

function label(h: HistoryItem): string {
  const a = h.action;
  const n = (x: number | undefined) => {
    const r = Math.round((x ?? 0) * 10) / 10;
    return Number.isInteger(r) ? r.toFixed(0) : r.toFixed(1);
  };
  switch (a.kind) {
    case 'fold':
      return 'folds';
    case 'check':
      return 'checks';
    case 'call':
      return 'calls';
    case 'bet':
      return `bets ${n(a.to)}`;
    case 'raise':
      return a.size === 'open' ? `opens ${n(a.to)}` : `raises to ${n(a.to)}`;
    case 'allin':
      return 'all-in';
  }
}
