import { type BoardTypeId, BOARD_TYPE_IDS, boardTypeFrequencies, classifyFlop, randomRawFlopOfCanonical } from '../core/board';
import type { Card } from '../core/cards';
import { cardToString, parseCards } from '../core/cards';
import type { Rng } from '../core/rng';
import { pickWeighted } from '../core/rng';
import { canonicalPerms, permCard } from '../strategy/solver/suits';
import { solverIndex } from '../strategy/solver/store';
import type { Seat } from '../strategy/types';
import { turnConceptTag } from './concepts';

/*
 * Postflop spots and full hands are dealt only on flops and turn cards with solver answers. Board
 * types keep their natural frequency; within a type the solved flops are dealt evenly, each as a
 * random suit version.
 */

/** Id of a solved board: the same flop is solved separately for each opener. */
export const boardId = (opener: string, canon: string): string => `${opener}/${canon}`;

export interface FlopWishes {
  /** Board types to choose from (default: all of them). */
  types?: readonly BoardTypeId[];
  /** Cards that are already dealt. */
  dead?: readonly Card[];
  /** Flops to leave out while others are left (see `withoutLatest`), in canonical form, latest last. */
  avoid?: readonly string[];
}

/** The options without the latest `avoid` ones, always keeping at least half, so the choice never narrows to a few. */
export function withoutLatest<T>(options: readonly T[], idOf: (option: T) => string, avoid: readonly string[] = []): readonly T[] {
  if (!avoid.length) return options;
  const ids = new Set(options.map(idOf));
  const latest = [...new Set([...avoid].reverse())].filter((id) => ids.has(id));
  const out = new Set(latest.slice(0, Math.floor(options.length / 2)));
  return options.filter((o) => !out.has(idOf(o)));
}

export interface SolvedDeck {
  /** Board types with at least one solved flop. */
  types: ReadonlySet<BoardTypeId>;
  /** A random solved flop, or null if none fits. */
  randomFlop(rng: Rng, wishes?: FlopWishes): [Card, Card, Card] | null;
  /** Turn cards with solver answers on this flop (dealt suits), minus dead cards. */
  turnOptions(flop: readonly Card[], dead?: readonly Card[]): Card[];
  /** A turn card at natural concept-tag frequency among the stored ones, or null if none is left. */
  randomTurn(flop: readonly Card[], rng: Rng, dead?: readonly Card[]): Card | null;
}

const decks = new Map<string, SolvedDeck>();

/**
 * The solved flops for an opener, or only the ones in `saved` (board ids) when that is given. Null
 * when there are none. The full deck is kept per data set.
 */
export async function solvedDeck(depth: number, opener: Seat, saved?: ReadonlySet<string> | null): Promise<SolvedDeck | null> {
  const idx = await solverIndex();
  const flops = Object.entries((idx.depth === depth && idx.flops[opener]) || {}).filter(([canon]) => !saved || saved.has(boardId(opener, canon)));
  if (!flops.length) return null;
  if (saved) return makeDeck(Object.fromEntries(flops));
  const key = `${idx.dataVersion}|${opener}`;
  const deck = decks.get(key) ?? makeDeck(Object.fromEntries(flops));
  decks.set(key, deck);
  return deck;
}

export function makeDeck(flops: Record<string, string[]>): SolvedDeck {
  const byType = new Map<BoardTypeId, { canon: string; cards: Card[] }[]>();
  const turnsOf = new Map<string, Set<string>>();
  for (const [canon, turns] of Object.entries(flops)) {
    const cards = parseCards(canon);
    const t = classifyFlop(cards);
    if (!byType.has(t)) byType.set(t, []);
    byType.get(t)!.push({ canon, cards });
    turnsOf.set(canon, new Set(turns));
  }
  const freq = boardTypeFrequencies();
  const types = new Set(byType.keys());
  const typeList = BOARD_TYPE_IDS.filter((t) => types.has(t));

  const turnOptions = (flop: readonly Card[], dead: readonly Card[] = []): Card[] => {
    const { canon, perms } = canonicalPerms(flop.slice(0, 3));
    const stored = turnsOf.get(canon);
    if (!stored) return [];
    const out: Card[] = [];
    for (let c = 0; c < 52; c++) {
      if (flop.includes(c) || dead.includes(c)) continue;
      const cards = perms.map((p) => permCard(c, p));
      if (cards.some((x) => stored.has(cardToString(x)))) out.push(c);
    }
    return out;
  };

  return {
    types,
    randomFlop(rng, { types: wanted, dead = [], avoid } = {}) {
      const choices = wanted ? typeList.filter((t) => wanted.includes(t)) : typeList;
      if (!choices.length) return null;
      for (let tries = 0; tries < 200; tries++) {
        const t = choices.length === 1 ? choices[0] : choices[pickWeighted(rng, choices.map((x) => freq[x]))];
        const list = withoutLatest(byType.get(t)!, (f) => f.canon, avoid);
        const f = randomRawFlopOfCanonical(list[Math.floor(rng() * list.length)].cards, rng, dead);
        if (f) return f;
      }
      return null;
    },
    turnOptions,
    randomTurn(flop, rng, dead = []) {
      const opts = turnOptions(flop, dead);
      if (!opts.length) return null;
      // Weight each stored card so every concept tag comes up at its natural rate on this flop.
      const all = new Map<string, number>();
      const stored = new Map<string, number>();
      for (let c = 0; c < 52; c++) {
        if (flop.includes(c) || dead.includes(c)) continue;
        const tag = turnConceptTag(flop, c);
        all.set(tag, (all.get(tag) ?? 0) + 1);
      }
      for (const c of opts) {
        const tag = turnConceptTag(flop, c);
        stored.set(tag, (stored.get(tag) ?? 0) + 1);
      }
      const w = opts.map((c) => {
        const tag = turnConceptTag(flop, c);
        return all.get(tag)! / stored.get(tag)!;
      });
      return opts[pickWeighted(rng, w)];
    },
  };
}
