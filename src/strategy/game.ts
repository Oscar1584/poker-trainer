import config30 from '../../content/config/30bb.json';
import { cardsToString } from '../core/cards';
import { hashString } from '../core/rng';
import type { Action, HistoryItem, Seat, Spot, Street } from './types';

export type GameConfig = typeof config30;
export const CONFIGS: Record<number, GameConfig> = { 30: config30 };
export const configFor = (depth: number): GameConfig => {
  const c = CONFIGS[depth];
  if (!c) throw new Error(`No config for ${depth}bb`);
  return c;
};

export const SEAT_ORDER: Seat[] = ['UTG', 'UTG+1', 'LJ', 'HJ', 'CO', 'BTN', 'SB', 'BB'];
export const STREETS: Street[] = ['preflop', 'flop', 'turn', 'river'];

/** Chip state at some point in the hand. Amounts in bb. */
export interface ChipState {
  pot: number; // all chips in the middle, including current-street bets
  stacks: Record<Seat, number>; // behind, after posting
  streetBets: Partial<Record<Seat, number>>; // chips put in on the current street
  folded: Set<Seat>;
  street: Street;
  lastAggressorTo: number; // highest street bet so far
}

/** Blinds and antes posted, nothing else. */
export function initialState(cfg: GameConfig): ChipState {
  const stacks = Object.fromEntries(SEAT_ORDER.map((s) => [s, cfg.startingStack])) as Record<Seat, number>;
  const streetBets: Partial<Record<Seat, number>> = {};
  let pot = 0;
  stacks.SB -= cfg.blinds.sb;
  streetBets.SB = cfg.blinds.sb;
  stacks.BB -= cfg.blinds.bb;
  streetBets.BB = cfg.blinds.bb;
  pot += cfg.blinds.sb + cfg.blinds.bb;
  if (cfg.ante.amount > 0) {
    // Big-blind ante: dead money paid by the BB from its own stack; it is not part of the BB's street bet.
    stacks.BB -= cfg.ante.amount;
    pot += cfg.ante.amount;
  }
  return { pot, stacks, streetBets, folded: new Set(), street: 'preflop', lastAggressorTo: cfg.blinds.bb };
}

/** Apply one history item. Bets/raises use `action.to` (total on this street); call matches the highest bet. */
export function applyAction(st: ChipState, item: HistoryItem): ChipState {
  const s: ChipState = { ...st, stacks: { ...st.stacks }, streetBets: { ...st.streetBets }, folded: new Set(st.folded) };
  if (item.street !== s.street) {
    // New street: bets are already in the pot; reset street bets.
    s.street = item.street;
    s.streetBets = {};
    s.lastAggressorTo = 0;
  }
  const seat = item.seat;
  const a: Action = item.action;
  const already = s.streetBets[seat] ?? 0;
  const put = (to: number) => {
    const add = Math.min(to - already, s.stacks[seat]);
    s.stacks[seat] = round2(s.stacks[seat] - add);
    s.streetBets[seat] = round2(already + add);
    s.pot = round2(s.pot + add);
  };
  switch (a.kind) {
    case 'fold':
      s.folded.add(seat);
      break;
    case 'check':
      break;
    case 'call':
      put(s.lastAggressorTo);
      break;
    case 'bet':
    case 'raise':
      put(a.to ?? 0);
      s.lastAggressorTo = Math.max(s.lastAggressorTo, s.streetBets[seat] ?? 0);
      break;
    case 'allin': {
      // Never put in more than the biggest live opponent can match (no uncalled chips in the pot).
      let cover = 0;
      for (const o of SEAT_ORDER) {
        if (o === seat || s.folded.has(o)) continue;
        cover = Math.max(cover, s.stacks[o] + (s.streetBets[o] ?? 0));
      }
      put(Math.min(already + s.stacks[seat], cover));
      s.lastAggressorTo = Math.max(s.lastAggressorTo, s.streetBets[seat] ?? 0);
      break;
    }
  }
  return s;
}

export function replay(cfg: GameConfig, history: readonly HistoryItem[]): ChipState {
  let st = initialState(cfg);
  for (const h of history) st = applyAction(st, h);
  return st;
}

export const round2 = (x: number): number => Math.round(x * 100) / 100;

/** Standard preflop history for "opener opens, everyone else folds to the BB, BB calls". */
export function srpPreflopHistory(cfg: GameConfig, opener: Seat, bbAction: 'call' | 'none' = 'call'): HistoryItem[] {
  const h: HistoryItem[] = [];
  const openTo = (cfg.openSize as Record<string, number>)[opener];
  for (const s of SEAT_ORDER) {
    if (s === 'BB') break;
    if (s === opener) h.push({ street: 'preflop', seat: s, action: { kind: 'raise', size: 'open', to: openTo } });
    else if (SEAT_ORDER.indexOf(s) < SEAT_ORDER.indexOf(opener)) h.push({ street: 'preflop', seat: s, action: { kind: 'fold' } });
  }
  // seats after the opener fold
  for (const s of SEAT_ORDER.slice(SEAT_ORDER.indexOf(opener) + 1)) {
    if (s === 'BB') break;
    h.push({ street: 'preflop', seat: s, action: { kind: 'fold' } });
  }
  if (bbAction === 'call') h.push({ street: 'preflop', seat: 'BB', action: { kind: 'call' } });
  return h;
}

/** Seats still in the hand who are not the hero, for a heads-up spot. */
export function villainOf(spot: Pick<Spot, 'hero' | 'opener' | 'defender'>): Seat {
  return spot.hero === spot.opener ? spot.defender : spot.opener;
}

/** Deterministic id from everything that defines the decision. */
export function spotId(s: Omit<Spot, 'id'>): string {
  const key = [
    s.depth,
    s.node,
    s.opener,
    s.defender,
    s.hero,
    cardsToString(s.heroCards),
    cardsToString(s.board),
    s.history.map((h) => `${h.street[0]}${h.seat}:${h.action.kind}${h.action.to ?? ''}`).join(','),
  ].join('|');
  return `${s.node}-${hashString(key).toString(36)}-${hashString(key + '#').toString(36)}`;
}

/** Effective stack between the two remaining players (behind). */
export function effectiveStack(st: ChipState, a: Seat, b: Seat): number {
  return Math.min(st.stacks[a], st.stacks[b]);
}

export function actionLabel(a: Action, pot?: number): string {
  switch (a.kind) {
    case 'fold':
      return 'Fold';
    case 'check':
      return 'Check';
    case 'call':
      return 'Call';
    case 'allin':
      return 'All-in';
    case 'bet':
      return pot && a.to ? `Bet ${Math.round((a.to / pot) * 100)}% (${fmt(a.to)}bb)` : `Bet ${fmt(a.to ?? 0)}bb`;
    case 'raise':
      return `Raise to ${fmt(a.to ?? 0)}bb`;
  }
}
const fmt = (x: number) => (Math.round(x * 10) / 10).toString();
