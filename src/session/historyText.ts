import { cardsToString } from '../core/cards';
import { configFor, replay, SEAT_ORDER } from '../strategy/game';
import type { HistoryItem, Spot, Street } from '../strategy/types';

/*
 * Plain-English lines for the action so far, e.g.
 *   ["Folds to BTN, BTN opens to 2.2bb", "SB folds, BB calls 1.2bb", "Flop A♠7♥2♦ (pot 5.9bb): BB checks, BTN bets 1.9bb"]
 */

const fmt = (x: number): string => {
  const r = Math.round(x * 10) / 10;
  return Number.isInteger(r) ? r.toFixed(0) : r.toFixed(1);
};

const SUIT_SYMBOL: Record<string, string> = { c: '♣', d: '♦', h: '♥', s: '♠' };
export const prettyCards = (cards: readonly number[]): string =>
  cardsToString(cards).replace(/([2-9TJQKA])([cdhs])/g, (_, r: string, s: string) => `${r}${SUIT_SYMBOL[s]}`);

function verb(item: HistoryItem, toCall: number): string {
  const a = item.action;
  switch (a.kind) {
    case 'fold':
      return 'folds';
    case 'check':
      return 'checks';
    case 'call':
      return `calls ${fmt(toCall)}bb`;
    case 'bet':
      return `bets ${fmt(a.to ?? 0)}bb`;
    case 'raise':
      return item.street === 'preflop' && a.size === 'open' ? `opens to ${fmt(a.to ?? 0)}bb` : `raises to ${fmt(a.to ?? 0)}bb`;
    case 'allin':
      return `goes all-in (${fmt(a.to ?? 0)}bb)`;
  }
}

const STREET_NAME: Record<Street, string> = { preflop: 'Preflop', flop: 'Flop', turn: 'Turn', river: 'River' };
const BOARD_LEN: Record<Street, number> = { preflop: 0, flop: 3, turn: 4, river: 5 };

export function historyText(spot: Spot): string[] {
  const cfg = configFor(spot.depth);
  const lines: string[] = [];
  const pre = spot.history.filter((h) => h.street === 'preflop');
  // Leading folds collapse into "Folds to X".
  let i = 0;
  while (i < pre.length && pre[i].action.kind === 'fold') i++;
  const firstActor = i < pre.length ? pre[i].seat : spot.node === 'pf_rfi' ? spot.hero : null;
  if (firstActor) {
    const lead = i === 0 ? `${firstActor} is first to act` : `Folds to ${firstActor}`;
    if (i < pre.length) {
      const st = replay(cfg, spot.history.slice(0, spot.history.indexOf(pre[i])));
      lines.push(`${lead}, ${firstActor} ${verb(pre[i], st.lastAggressorTo - (st.streetBets[firstActor] ?? 0))}`);
      i++;
    } else lines.push(firstActor === SEAT_ORDER[0] ? `${firstActor} is first to act` : `Folds to ${firstActor}`);
  }
  // Remaining preflop actions: later folds collapse into one phrase.
  const rest: string[] = [];
  const folds: string[] = [];
  for (; i < pre.length; i++) {
    const h = pre[i];
    if (h.action.kind === 'fold') {
      folds.push(h.seat);
      continue;
    }
    if (folds.length) {
      rest.push(folds.length === 1 ? `${folds[0]} folds` : folds.length === 2 ? `${folds[0]} and ${folds[1]} fold` : `${folds.length} players fold`);
      folds.length = 0;
    }
    const st = replay(cfg, spot.history.slice(0, spot.history.indexOf(h)));
    rest.push(`${h.seat} ${verb(h, st.lastAggressorTo - (st.streetBets[h.seat] ?? 0))}`);
  }
  if (folds.length) rest.push(folds.length === 1 ? `${folds[0]} folds` : folds.length === 2 ? `${folds[0]} and ${folds[1]} fold` : `${folds.length} players fold`);
  if (rest.length) lines.push(rest.join(', '));

  for (const street of ['flop', 'turn', 'river'] as Street[]) {
    if (spot.board.length < BOARD_LEN[street]) break;
    const items = spot.history.filter((h) => h.street === street);
    const firstIdx = spot.history.findIndex((h) => h.street === street);
    const before = firstIdx < 0 ? spot.history : spot.history.slice(0, firstIdx);
    const pot = replay(cfg, before).pot;
    const shown = street === 'flop' ? spot.board.slice(0, 3) : spot.board.slice(BOARD_LEN[street] - 1, BOARD_LEN[street]);
    const head = `${STREET_NAME[street]} ${prettyCards(shown)} (pot ${fmt(pot)}bb)`;
    const parts = items.map((h) => {
      const st = replay(cfg, spot.history.slice(0, spot.history.indexOf(h)));
      const sameStreet = st.street === street;
      const toCall = sameStreet ? st.lastAggressorTo - (st.streetBets[h.seat] ?? 0) : 0;
      return `${h.seat} ${verb(h, toCall)}`;
    });
    lines.push(parts.length ? `${head}: ${parts.join(', ')}` : head);
  }
  return lines;
}
