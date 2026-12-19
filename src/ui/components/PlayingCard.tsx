import { type Card, RANKS, SUITS, SUIT_NAMES, SUIT_SYMBOLS, rankOf, suitOf } from '../../core/cards';

const RANK_LABEL = (r: number) => (RANKS[r] === 'T' ? '10' : RANKS[r]);

export function PlayingCard({ card, size }: { card: Card | null; size?: number }) {
  const style = size ? { fontSize: `${size}px` } : undefined;
  if (card === null) return <span class="pcard ghost" style={style} aria-hidden="true" />;
  const r = rankOf(card);
  const s = suitOf(card);
  return (
    <span class={`pcard ${SUITS[s]}`} style={style} aria-label={`${RANK_LABEL(r)} of ${SUIT_NAMES[s]}`} role="img">
      <span class="r">{RANK_LABEL(r)}</span>
      <span class="s">{SUIT_SYMBOLS[s]}</span>
    </span>
  );
}

export function Cards({ cards, size, slots }: { cards: readonly Card[]; size?: number; slots?: number }) {
  const list: (Card | null)[] = [...cards];
  while (slots && list.length < slots) list.push(null);
  return (
    <span class="cards">
      {list.map((c, i) => (
        <PlayingCard key={i} card={c} size={size} />
      ))}
    </span>
  );
}

/** Inline text form with suit symbols, e.g. "A♠ K♥". */
export function CardText({ cards }: { cards: readonly Card[] }) {
  return (
    <span>
      {cards.map((c, i) => (
        <span key={i} role="img" aria-label={RANK_LABEL(rankOf(c)) + ' of ' + SUIT_NAMES[suitOf(c)]} class={`suit-${SUITS[suitOf(c)]}`} style={{ color: `var(--suit-${SUITS[suitOf(c)]}-text, inherit)` }}>
          {RANKS[rankOf(c)]}
          {SUIT_SYMBOLS[suitOf(c)]}
          {i < cards.length - 1 ? ' ' : ''}
        </span>
      ))}
    </span>
  );
}
