/**
 * Cards are integers 0..51: card = rank * 4 + suit.
 * rank 0 = deuce ... 12 = ace; suit 0 = clubs, 1 = diamonds, 2 = hearts, 3 = spades.
 */
export type Card = number;

export const RANKS = '23456789TJQKA';
export const SUITS = 'cdhs';
export const SUIT_SYMBOLS = ['♣', '♦', '♥', '♠'];
export const SUIT_NAMES = ['clubs', 'diamonds', 'hearts', 'spades'];

export const rankOf = (c: Card): number => c >> 2;
/** Rank names by rank, from "two" to "ace". */
export const RANK_WORDS = ['two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'jack', 'queen', 'king', 'ace'];
export const suitOf = (c: Card): number => c & 3;
export const makeCard = (rank: number, suit: number): Card => rank * 4 + suit;

export function parseCard(s: string): Card {
  if (s.length !== 2) throw new Error(`Bad card: ${s}`);
  const r = RANKS.indexOf(s[0].toUpperCase());
  const su = SUITS.indexOf(s[1].toLowerCase());
  if (r < 0 || su < 0) throw new Error(`Bad card: ${s}`);
  return makeCard(r, su);
}

/** "AhKs7d" or "Ah Ks 7d" -> cards */
export function parseCards(s: string): Card[] {
  const t = s.replace(/[\s,]/g, '');
  if (t.length % 2) throw new Error(`Bad card list: ${s}`);
  const out: Card[] = [];
  for (let i = 0; i < t.length; i += 2) out.push(parseCard(t.slice(i, i + 2)));
  return out;
}

export const cardToString = (c: Card): string => RANKS[rankOf(c)] + SUITS[suitOf(c)];
export const cardsToString = (cs: readonly Card[]): string => cs.map(cardToString).join('');
/** Bitmask over 52 cards as two 26-bit halves would be awkward; use a bigint-free pair of numbers. */
export class CardSet {
  lo = 0; // cards 0..25
  hi = 0; // cards 26..51
  static of(cards: readonly Card[]): CardSet {
    const s = new CardSet();
    for (const c of cards) s.add(c);
    return s;
  }
  add(c: Card): void {
    if (c < 26) this.lo |= 1 << c;
    else this.hi |= 1 << (c - 26);
  }
  has(c: Card): boolean {
    return c < 26 ? (this.lo & (1 << c)) !== 0 : (this.hi & (1 << (c - 26))) !== 0;
  }
}

/** "A♠" (ten as "T"). */
export const cardText = (c: Card): string => RANKS[rankOf(c)] + SUIT_SYMBOLS[suitOf(c)];
export const cardsText = (cards: readonly Card[], separator = ' '): string => cards.map(cardText).join(separator);
