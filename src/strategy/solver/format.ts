/*
 * Reader for the precomputed solver files (public/solver/...). One file holds the flop decisions of
 * one solved flop (with the hand lists of both players), or the turn decisions after one flop line
 * and one turn card. Numbers are stored low byte first:
 *
 *   "PTS1", u16 version, f32 exploitability (% of the pot), u16 iterations, u8 hasHands
 *   if hasHands: per player (0 = BB, 1 = raiser): u16 n, n x (u8 card, u8 card)
 *   u16 node count, then per node:
 *     u8 len + line   tokens joined by spaces: X check, C call, F fold, B<to> bet, R<to> raise,
 *                     A<to> all-in (amounts in hundredths of a bb, street totals), a turn card as "Td"
 *     u8 player, u8 action count, per action u8 len + token
 *     u8 reach x n            acting player's reach, x255 of the node's largest
 *     u8 freq x actions x n   action-major, x255
 *     i16 ev x actions x n    action-major, hundredths of a bb
 *     u8 reach x n(other)     the other player's reach, x255 of its largest
 *
 * Pure: no fetch, no DOM.
 */

export interface SolverHands {
  /** Per player (0 = BB, 1 = raiser): the solver's hand list as [card, card] pairs. */
  cards: [Uint8Array, Uint8Array];
}

export interface SolverNode {
  line: string;
  /** 0 = BB, 1 = the raiser. */
  player: 0 | 1;
  actions: string[];
  n: number;
  reach: Uint8Array;
  /** freq[a * n + h], x255. */
  freq: Uint8Array;
  /** ev[a * n + h], hundredths of a bb. */
  ev: Int16Array;
  oppReach: Uint8Array;
}

export interface SolverFile {
  exploitabilityPct: number;
  iterations: number;
  hands: SolverHands | null;
  nodes: Map<string, SolverNode>;
}

export function parseSolverFile(buf: ArrayBuffer, hands: SolverHands | null = null): SolverFile {
  const dv = new DataView(buf);
  const u8 = new Uint8Array(buf);
  const magic = String.fromCharCode(u8[0], u8[1], u8[2], u8[3]);
  if (magic !== 'PTS1') throw new Error('Not a solver file');
  let o = 4;
  const version = dv.getUint16(o, true);
  if (version !== 1) throw new Error(`Unknown solver file version ${version}`);
  o += 2;
  const exploitabilityPct = dv.getFloat32(o, true);
  o += 4;
  const iterations = dv.getUint16(o, true);
  o += 2;
  const hasHands = u8[o++] === 1;
  let own: SolverHands | null = null;
  if (hasHands) {
    const lists: Uint8Array[] = [];
    for (let p = 0; p < 2; p++) {
      const n = dv.getUint16(o, true);
      o += 2;
      lists.push(u8.slice(o, o + 2 * n));
      o += 2 * n;
    }
    own = { cards: [lists[0], lists[1]] };
  }
  const H = own ?? hands;
  if (!H) throw new Error('A turn file needs the flop file’s hand lists');
  const text = (len: number): string => {
    let s = '';
    for (let i = 0; i < len; i++) s += String.fromCharCode(u8[o + i]);
    o += len;
    return s;
  };
  const count = dv.getUint16(o, true);
  o += 2;
  const nodes = new Map<string, SolverNode>();
  for (let k = 0; k < count; k++) {
    const line = text(u8[o++]);
    const player = u8[o++] as 0 | 1;
    const nA = u8[o++];
    const actions: string[] = [];
    for (let a = 0; a < nA; a++) actions.push(text(u8[o++]));
    const n = H.cards[player].length / 2;
    const m = H.cards[1 - player].length / 2;
    const reach = u8.slice(o, o + n);
    o += n;
    const freq = u8.slice(o, o + nA * n);
    o += nA * n;
    const ev = new Int16Array(nA * n);
    for (let i = 0; i < nA * n; i++, o += 2) ev[i] = dv.getInt16(o, true);
    const oppReach = u8.slice(o, o + m);
    o += m;
    nodes.set(line, { line, player, actions, n, reach, freq, ev, oppReach });
  }
  if (o !== buf.byteLength) throw new Error(`Solver file has ${buf.byteLength - o} unread bytes`);
  return { exploitabilityPct, iterations, hands: own, nodes };
}

/** Index of each hand (by the two cards, either order) in a player's list. */
export function handIndex(list: Uint8Array): Map<number, number> {
  const m = new Map<number, number>();
  for (let i = 0; i < list.length / 2; i++) {
    const a = list[2 * i];
    const b = list[2 * i + 1];
    m.set(a < b ? a * 52 + b : b * 52 + a, i);
  }
  return m;
}

export const pairKey = (a: number, b: number): number => (a < b ? a * 52 + b : b * 52 + a);
