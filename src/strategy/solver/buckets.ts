import type { Card } from '../../core/cards';
import { RANKS, rankOf } from '../../core/cards';
import { classifyHand } from '../../core/handclass';
import { COMBO_CARDS, NUM_COMBOS } from '../../core/hands';
import { type PreparedBoard, sweepPrepared } from '../../equity/prepared';

/*
 * A range described the way a player thinks about it at the table: "Kx", "flush draws",
 * "ace-high", with each group's share of the range and the hero's equity against it. Explanations
 * use these to say which hands fold and which continue, instead of quoting range equity.
 */

export interface Bucket {
  /** Short name used in text: "Kx", "flush draws", "small pocket pairs". */
  name: string;
  /** Share of the described range (card removal for the hero's cards applied). */
  share: number;
  /** Hero equity against this group (only for the groups that are reported). */
  eq?: number;
}

const RANK_NAME = ['two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'jack', 'queen', 'king', 'ace'];

/** The group a two-card hand belongs to on this board. */
export function bucketOf(hole: readonly [Card, Card], board: readonly Card[]): string {
  const hc = classifyHand(hole, board);
  const ranks = [...new Set(board.map(rankOf))].sort((a, b) => b - a);
  const top = ranks[0];
  const pocket = rankOf(hole[0]) === rankOf(hole[1]);
  const boardHasTrips = board.some((c) => board.filter((d) => rankOf(d) === rankOf(c)).length >= 3);
  switch (hc.made) {
    case 'straight_flush':
    case 'quads':
      return 'quads or better';
    case 'full_house':
      return pocket && boardHasTrips ? 'pocket pairs' : 'full houses';
    case 'flush':
      return 'flushes';
    case 'straight':
      return 'straights';
    case 'set':
      return 'sets';
    case 'trips': {
      const paired = board.find((c) => board.filter((d) => rankOf(d) === rankOf(c)).length === 2);
      return paired !== undefined ? `${RANKS[rankOf(paired)]}x` : 'trips';
    }
    case 'two_pair':
      return 'two pair';
    case 'overpair':
      return 'overpairs';
    case 'top_pair':
      return `${RANKS[top]}x`;
    case 'second_pair':
    case 'bottom_pair': {
      // The board rank the hand pairs.
      const r = [rankOf(hole[0]), rankOf(hole[1])].find((x) => ranks.includes(x));
      return r !== undefined ? `${RANKS[r]}x` : 'weak pairs';
    }
    case 'pocket_pair_below_top':
      return `pocket pairs below the ${RANK_NAME[top]}`;
    case 'underpair':
      return 'small pocket pairs';
    default:
      break;
  }
  // No pair: the draw first, then the high card.
  if (hc.draws.includes('nut_flush_draw') || hc.draws.includes('flush_draw')) return 'flush draws';
  if (hc.draws.includes('oesd') || hc.draws.includes('double_gutshot')) return 'straight draws';
  if (hc.draws.includes('gutshot')) return 'gutshots';
  if (hc.made === 'ace_high') return 'ace-high';
  if (hc.made === 'king_high') return 'king-high';
  if (hc.made === 'board_plays') return 'hands that play the board';
  return 'hands with nothing';
}

/**
 * Groups of a range (1326 weights, same suits as `board`), largest first. Combos holding a hero
 * card are left out. The hero's equity is computed for the first `withEq` groups.
 */
export function describeRange(prep: PreparedBoard, weights: Float64Array, board: readonly Card[], heroCombo: number, withEq = 4): Bucket[] {
  const [ha, hb] = COMBO_CARDS[heroCombo];
  let names = bucketCache.get(prep);
  if (!names) bucketCache.set(prep, (names = []));
  const byName = new Map<string, Float64Array>();
  const share = new Map<string, number>();
  let total = 0;
  for (let c = 0; c < NUM_COMBOS; c++) {
    const w = weights[c];
    if (!(w > 0)) continue;
    const [x, y] = COMBO_CARDS[c];
    if (x === ha || x === hb || y === ha || y === hb) continue;
    const name = names[c] ??= bucketOf([x, y], board);
    let arr = byName.get(name);
    if (!arr) byName.set(name, (arr = new Float64Array(NUM_COMBOS)));
    arr[c] = w;
    share.set(name, (share.get(name) ?? 0) + w);
    total += w;
  }
  if (!(total > 0)) return [];
  const out: Bucket[] = [...share].map(([name, s]) => ({ name, share: Math.round((s / total) * 1000) / 1000 })).sort((a, b) => b.share - a.share || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const vs = heroVsEach(prep, heroCombo);
  for (const b of out.slice(0, withEq)) {
    // Every compatible pair of combos shares the same runouts, so the equity against a group is
    // the weighted mean of the equity against each of its combos.
    const ws = byName.get(b.name)!;
    let sw = 0;
    let se = 0;
    for (let c = 0; c < NUM_COMBOS; c++) {
      if (!(ws[c] > 0) || Number.isNaN(vs[c])) continue;
      sw += ws[c];
      se += ws[c] * vs[c];
    }
    if (sw > 0) b.eq = Math.round((se / sw) * 1000) / 1000;
  }
  return out;
}

// One sweep per board and hero hand: the hero's equity against every single combo.
const bucketCache = new WeakMap<PreparedBoard, string[]>();
const vsCache = new WeakMap<PreparedBoard, Map<number, Float64Array>>();
export function heroVsEach(prep: PreparedBoard, heroCombo: number): Float64Array {
  let m = vsCache.get(prep);
  if (!m) vsCache.set(prep, (m = new Map()));
  let vs = m.get(heroCombo);
  if (!vs) {
    const one = new Float64Array(NUM_COMBOS);
    one[heroCombo] = 1;
    const all = new Float64Array(NUM_COMBOS).fill(1);
    const villainEq = sweepPrepared(prep, one, all).villainCombo;
    vs = new Float64Array(NUM_COMBOS);
    for (let c = 0; c < NUM_COMBOS; c++) vs[c] = 1 - villainEq[c];
    if (m.size > 8) m.clear();
    m.set(heroCombo, vs);
  }
  return vs;
}

/** Share of a range the hero's hand beats right now (made-hand strength; ties count half). */
export function shareBeatenNow(prep: PreparedBoard, weights: Float64Array, heroCombo: number): number {
  const s = prep.strengthNow;
  const [ha, hb] = COMBO_CARDS[heroCombo];
  const mine = s[heroCombo];
  let tot = 0;
  let beat = 0;
  for (let c = 0; c < NUM_COMBOS; c++) {
    const w = weights[c];
    if (!(w > 0)) continue;
    const [x, y] = COMBO_CARDS[c];
    if (x === ha || x === hb || y === ha || y === hb) continue;
    tot += w;
    if (mine > s[c]) beat += w;
    else if (mine === s[c]) beat += w / 2;
  }
  return tot > 0 ? Math.round((beat / tot) * 1000) / 1000 : 0;
}
