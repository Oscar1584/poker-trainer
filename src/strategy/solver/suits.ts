import type { Card } from '../../core/cards';
import { cardToString } from '../../core/cards';
import { SUIT_PERMS, applyPerm, canonicalFlop } from '../../core/board';

/** Suit permutations (SUIT_PERMS indices) that turn this flop into its canonical form. */
export function canonicalPerms(flop: readonly Card[]): { canon: string; perms: number[] } {
  const c = canonicalFlop(flop);
  const want = [...c].sort((a, b) => a - b).join(',');
  const perms: number[] = [];
  SUIT_PERMS.forEach((p, i) => {
    const got = flop.map((x) => applyPerm(x, p)).sort((a, b) => a - b).join(',');
    if (got === want) perms.push(i);
  });
  return { canon: c.map(cardToString).join(''), perms };
}

export const permCard = (c: Card, p: number): Card => applyPerm(c, SUIT_PERMS[p]);

/** The inverse of permutation p, as a SUIT_PERMS index. */
export function inversePerm(p: number): number {
  const perm = SUIT_PERMS[p];
  const inv = [0, 0, 0, 0];
  perm.forEach((to, from) => (inv[to] = from));
  return SUIT_PERMS.findIndex((q) => q.every((v, i) => v === inv[i]));
}
