import { cardsText } from '../core/cards';
import { amount, applyAction, type ChipState, configFor, initialState, streetOfBoard } from '../strategy/game';
import type { HistoryItem, Spot, Street } from '../strategy/types';

const STREETS: Record<Street, { name: string; cards: [from: number, to: number] }> = {
  preflop: { name: 'Preflop', cards: [0, 0] },
  flop: { name: 'Flop', cards: [0, 3] },
  turn: { name: 'Turn', cards: [3, 4] },
  river: { name: 'River', cards: [4, 5] },
};

function describe({ seat, street, action }: HistoryItem, before: ChipState, after: ChipState): string {
  const total = after.streetBets[seat] ?? 0;
  const already = before.street === street ? (before.streetBets[seat] ?? 0) : 0;
  switch (action.kind) {
    case 'fold':
      return `${seat} folds`;
    case 'check':
      return `${seat} checks`;
    case 'call':
      return `${seat} calls ${amount(total - already)}bb`;
    case 'bet':
      return `${seat} bets ${amount(total)}bb (${Math.round((total / before.pot) * 100)}% pot)`;
    case 'raise':
      if (action.size === 'open') return `${seat} opens to ${amount(total)}bb`;
      if (action.size === '3bet') return `${seat} 3-bets to ${amount(total)}bb`;
      return `${seat} raises to ${amount(total)}bb`;
    case 'allin':
      return `${seat} goes all-in (${amount(total)}bb)`;
  }
}

/**
 * The action so far in words, one line per street:
 *   "Preflop: folds to BTN, BTN opens to 2.2bb, SB folds, BB calls 1.2bb"
 *   "Flop A♥ 7♣ 2♦ (pot 5.9bb): BB checks"
 * A run of preflop folds becomes "folds to X". The hero's street gets a line even when nobody has
 * acted on it yet.
 */
export function historyText(spot: Spot): string[] {
  let state = initialState(configFor(spot.depth));
  const lines: string[] = [];
  const heroStreet = streetOfBoard(spot.board);
  const header = (street: Street): string => {
    const { name, cards } = STREETS[street];
    return street === 'preflop' ? name : `${name} ${cardsText(spot.board.slice(...cards))} (pot ${amount(state.pot)}bb)`;
  };
  for (const street of Object.keys(STREETS) as Street[]) {
    const items = spot.history.filter((h) => h.street === street);
    if (!items.length) {
      if (street === heroStreet) lines.push(`${header(street)}: ${spot.hero} is first to act`);
      continue;
    }
    const start = header(street);
    const parts: string[] = [];
    let folds: string[] = [];
    const closeFolds = (next: string): void => {
      if (folds.length) parts.push(folds.length === 1 ? `${folds[0]} folds` : `folds to ${next}`);
      folds = [];
    };
    for (const item of items) {
      const after = applyAction(state, item);
      if (street === 'preflop' && item.action.kind === 'fold') folds.push(item.seat);
      else {
        closeFolds(item.seat);
        parts.push(describe(item, state, after));
      }
      state = after;
    }
    closeFolds(spot.hero);
    lines.push(`${start}: ${parts.join(', ')}`);
  }
  return lines;
}
