import type { Card } from '../../core/cards';
import type { Seat } from '../../strategy/types';
import { Cards } from './PlayingCard';

export interface SeatView {
  seat: Seat;
  stack: number;
  folded: boolean;
  bet: number; // chips in front this street
  isHero: boolean;
  isButton: boolean;
  label?: string; // e.g. "checks", "calls"
  cards?: readonly Card[] | 'back';
}

export interface TableView {
  seats: SeatView[]; // in table order UTG..BB
  board: readonly Card[];
  boardSlots: number; // 3 for flop, 4 for turn (ghost slots shown for missing)
  pot: number;
  spr?: number;
}

/* Eight seat positions on the oval, clockwise from the bottom centre (where the hero sits). */
const POS: [number, number][] = [
  [50, 94],
  [16, 84],
  [3, 50],
  [16, 15],
  [50, 5],
  [84, 15],
  [97, 50],
  [84, 84],
];
/* Where a seat's bet sits: pulled 30% of the way towards the centre. */
const betPos = ([x, y]: [number, number]): [number, number] => [x + (50 - x) * 0.33, y + (46 - y) * 0.33];

export const fmtBB = (x: number): string => {
  const r = Math.round(x * 10) / 10;
  return `${Number.isInteger(r) ? r.toFixed(0) : r.toFixed(1)}`;
};

export function Table({ view }: { view: TableView }) {
  const heroIdx = Math.max(0, view.seats.findIndex((s) => s.isHero));
  const n = view.seats.length;
  return (
    <div class="table" role="img" aria-label="Poker table">
      {view.seats.map((s, i) => {
        const slot = (i - heroIdx + n) % n;
        const [x, y] = POS[slot];
        const [bx, by] = betPos(POS[slot]);
        return (
          <>
            <div key={s.seat} class={`seat${s.isHero ? ' hero' : ''}${s.folded ? ' folded' : ''}`} style={{ left: `${x}%`, top: `${y}%` }}>
              <div class="name">
                {s.seat}
                {s.isButton ? ' Ⓓ' : ''}
              </div>
              <div class="stack">{fmtBB(s.stack)}bb</div>
              {s.label && <div class="stack dim">{s.label}</div>}
            </div>
            {s.bet > 0 && (
              <div key={`${s.seat}-bet`} class="seat" style={{ left: `${bx}%`, top: `${by}%` }}>
                <div class="bet">{fmtBB(s.bet)}</div>
              </div>
            )}
          </>
        );
      })}
      <div class="center">
        <Cards cards={view.board} slots={view.boardSlots} />
        <div class="pot">Pot {fmtBB(view.pot)}bb</div>
        {view.spr !== undefined && <div class="spr">SPR {view.spr.toFixed(1)}</div>}
      </div>
    </div>
  );
}
