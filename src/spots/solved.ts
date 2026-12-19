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
 * Dealing from the solved flops: when solver data is installed, postflop spots and full hands are
 * dealt only on flops (and turn cards) that have solver answers. Board types keep their natural
 * frequency; within a type the solved flops (sampled by raw-flop share) are dealt evenly, each as
 * a random suit version.
 */

export interface SolvedDeck {
  /** Board types with at least one solved flop. */
  types: ReadonlySet<BoardTypeId>;
  /** A random solved flop (of `type` when given) avoiding dead cards, or null if none fits. */
  randomFlop(rng: Rng, type?: BoardTypeId, dead?: readonly Card[]): [Card, Card, Card] | null;
  /** Turn cards with solver answers on this flop (dealt suits), minus dead cards. */
  turnOptions(flop: readonly Card[], dead?: readonly Card[]): Card[];
  /** A turn card at natural concept-tag frequency among the stored ones, or null if none is left. */
  randomTurn(flop: readonly Card[], rng: Rng, dead?: readonly Card[]): Card | null;
}

const decks = new Map<string, Promise<SolvedDeck | null>>();

export function clearSolvedDecks(): void {
  decks.clear();
}

/** The solved flops for an opener, or null when there is no solver data for it. */
export function solvedDeck(depth: number, opener: Seat): Promise<SolvedDeck | null> {
  const key = `${depth}|${opener}`;
  let d = decks.get(key);
  if (!d) {
    d = solverIndex().then((idx) => {
      const flops = idx && idx.depth === depth ? idx.flops[opener] : undefined;
      return flops && Object.keys(flops).length ? makeDeck(flops) : null;
    }).catch(() => null);
    decks.set(key, d);
    void d.then(deck => {
      if (!deck && decks.get(key) === d) decks.delete(key);
    });
  }
  return d;
}

export function makeDeck(flops: Record<string, string[]>): SolvedDeck {
  const byType = new Map<BoardTypeId, Card[][]>();
  const turnsOf = new Map<string, Set<string>>();
  for (const [canon, turns] of Object.entries(flops)) {
    const cards = parseCards(canon);
    const t = classifyFlop(cards);
    if (!byType.has(t)) byType.set(t, []);
    byType.get(t)!.push(cards);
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
    randomFlop(rng, type, dead = []) {
      for (let tries = 0; tries < 200; tries++) {
        const t = type ?? typeList[pickWeighted(rng, typeList.map((x) => freq[x]))];
        const list = byType.get(t);
        if (!list?.length) return null;
        const f = randomRawFlopOfCanonical(list[Math.floor(rng() * list.length)], rng, dead);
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
