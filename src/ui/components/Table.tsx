import { fmtBB } from '../format';
import type { Card } from '../../core/cards';
import type { Seat } from '../../strategy/types';
import { Cards, PlayingCard } from './PlayingCard';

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
  [50, 93],
  [14, 82],
  [5, 47],
  [17, 14],
  [50, 10],
  [83, 14],
  [95, 47],
  [86, 82],
];
/* Where a seat's bet sits: pulled towards the centre (further for the top seats, whose labels hang
 * below the name, so the chip never covers "opens 2.2bb"). */
const betPos = ([x, y]: [number, number]): [number, number] => {
  const f = y < 30 ? 0.5 : 0.3;
  return [x + (50 - x) * f, y + (44 - y) * f];
};

export { fmtBB } from '../format';

export function Table({ view, compact }: { view: TableView; compact?: boolean }) {
  const heroIdx = Math.max(0, view.seats.findIndex((s) => s.isHero));
  const hero = view.seats[heroIdx];
  const n = view.seats.length;
  const heroCards = hero && Array.isArray(hero.cards) ? (hero.cards as readonly Card[]) : null;
  const remaining = view.seats.filter(s => !s.folded).map(s => s.seat).join(', ');
  const label = `Table. In the hand: ${remaining}. ${hero ? `You are ${hero.seat}.` : ''} Pot ${fmtBB(view.pot)} big blinds.`;
  return (
    <div class={`table${compact ? ' compact' : ''}`} role="group" aria-label={label}>
      {view.seats.map((s, i) => {
        const slot = (i - heroIdx + n) % n;
        const [x, y] = POS[slot];
        // The hero's chips sit beside the hole cards, not under them.
        const [bx, by] = slot === 0 ? [64, 74] : betPos(POS[slot]);
        return [
          <div key={s.seat} class={`seat${s.isHero ? ' hero' : ''}${s.folded ? ' folded' : ''}${y < 30 ? ' north' : ''}${x > 60 ? ' east' : ''}`} style={{ left: `${x}%`, top: `${y}%` }}>
            {s.cards === 'back' && !s.folded && (
              <span class="backs" aria-hidden="true">
                <span class="pcard back" />
                <span class="pcard back" />
              </span>
            )}
            {!s.isHero && Array.isArray(s.cards) && (
              <span class="backs shown" aria-label={`${s.seat} shows`}>
                {(s.cards as readonly Card[]).map((c) => (
                  <PlayingCard key={c} card={c} />
                ))}
              </span>
            )}
            <div class="name">
              {s.seat}
              {s.isButton && <span class="dealer" title="Dealer button">D</span>}
            </div>
            <div class="stack">{fmtBB(s.stack)}bb</div>
            {s.label && <div class="act">{s.label}</div>}
          </div>,
          s.bet > 0 ? (
            <div key={`${s.seat}-bet`} class="betchip" role="group" aria-label={s.seat + ' bet'} style={{ left: `${bx}%`, top: `${by}%` }}>
              {fmtBB(s.bet)}
            </div>
          ) : null,
        ];
      })}
      <div class="center">
        {view.board.length > 0 && <Cards cards={view.board} slots={view.boardSlots} />}
        <div class="pot">Pot {fmtBB(view.pot)}bb</div>
        {view.spr !== undefined && <div class="spr">SPR {view.spr.toFixed(1)}</div>}
      </div>
      {heroCards && (
        <div class="hero-cards" role="group" aria-label="Your cards">
          <Cards cards={heroCards} />
        </div>
      )}
    </div>
  );
}
