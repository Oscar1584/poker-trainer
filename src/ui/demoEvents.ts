/**
 * Generated event log for developing the stats screens (dev builds only, via #/stats?demo).
 * About six weeks of practice and rated sessions with a slowly improving player. Seeded, so the
 * charts look the same on every load.
 */
import { SCHEMA_VERSION, type DecisionDims, type PokerEvent } from '../data/events';
import { mulberry32 } from '../core/rng';
import { parseCards } from '../core/cards';
import { SEAT_ORDER as SEATS, configFor, replay, srpPreflopHistory } from '../strategy/game';
import { flopConceptKey, HAND_GROUPS, PREFLOP_GROUPS, preflopConceptKey } from '../spots/concepts';
import type { Grade, NodeId, Seat, Spot } from '../strategy/types';

const BOARD_TYPES = [
  'ace_high_rainbow', 'ace_high_twotone', 'king_high_rainbow', 'king_high_twotone', 'queen_high_rainbow',
  'jack_ten_high_rainbow', 'middle_gapped_rainbow', 'high_connected', 'middle_connected_twotone',
  'low_connected', 'paired_high', 'paired_low', 'monotone_high',
];
const OPENERS: Seat[] = ['UTG', 'HJ', 'BTN'];
const DAY = 86_400_000;

function demoSpot(opener: Seat, hero: Seat, node: NodeId, i: number): Spot {
  const cfg = configFor(30);
  const preflop = node === 'pf_rfi' || node === 'pf_bb_vs_open';
  const history =
    node === 'pf_rfi'
      ? srpPreflopHistory(cfg, opener, 'none').filter((h) => h.action.kind === 'fold' && SEATS.indexOf(h.seat) < SEATS.indexOf(opener))
      : srpPreflopHistory(cfg, opener, node === 'pf_bb_vs_open' ? 'none' : 'call');
  if (!preflop) history.push({ street: 'flop', seat: 'BB', action: { kind: 'check' } });
  if (node === 'flop_bb_vs_cbet') history.push({ street: 'flop', seat: opener, action: { kind: 'bet', size: 'small', to: 1.95 } });
  return {
    id: `demo-spot-${i}`,
    node,
    depth: 30,
    opener,
    defender: 'BB',
    hero,
    heroCards: parseCards('JhTh') as [number, number],
    board: preflop ? [] : parseCards('As7d2c'),
    history,
    pot: replay(cfg, history).pot,
    stacks: { [opener]: replay(cfg, history).stacks[opener], BB: replay(cfg, history).stacks.BB },
    toCall: node === 'flop_bb_vs_cbet' ? 1.95 : node === 'pf_bb_vs_open' ? 1.2 : 0,
  };
}

export function demoEvents(now: number): PokerEvent[] {
  const rng = mulberry32(20261216);
  const out: PokerEvent[] = [];
  const base = { device: 'demo', schemaVersion: SCHEMA_VERSION, contentVersion: 'demo' };
  let n = 0;
  const days = 42;
  for (let day = days; day >= 0; day--) {
    if (rng() < 0.3 && day > 0) continue; // rest days
    const sessions = rng() < 0.3 ? 2 : 1;
    for (let s = 0; s < sessions; s++) {
      const sessionId = `demo-s-${day}-${s}`;
      const mode = rng() < 0.35 ? 'rated' : 'practice';
      let t = now - day * DAY - (s ? 3 : 7) * 3_600_000 - rng() * 3_600_000;
      out.push({ ...base, id: `e${n++}`, t, sessionId, kind: 'session_start', settings: { mode, style: 'quick' } });
      const count = 15 + Math.floor(rng() * 25);
      const skill = 1 - day / (days * 1.6); // improves over time
      for (let k = 0; k < count; k++) {
        t += 20_000 + rng() * 40_000;
        const opener = OPENERS[Math.floor(rng() * 3)];
        const heroIsBB = rng() < 0.4;
        const preflop = rng() < 0.2;
        const node: NodeId = preflop ? (heroIsBB ? 'pf_bb_vs_open' : 'pf_rfi') : heroIsBB ? 'flop_bb_vs_cbet' : 'flop_cbet';
        const boardType = preflop ? undefined : BOARD_TYPES[Math.floor(rng() * BOARD_TYPES.length)];
        const roll = rng();
        const postflopGroup = HAND_GROUPS[Math.floor(roll * HAND_GROUPS.length)];
        const preflopGroup = PREFLOP_GROUPS[Math.floor(roll * PREFLOP_GROUPS.length)];
        const handGroup = preflop ? preflopGroup : postflopGroup;
        // Some concepts are persistent leaks: BB vs c-bet on connected boards with draws.
        const leak = (boardType === 'middle_connected_twotone' || boardType === 'low_connected') && handGroup === 'draw';
        const r = rng();
        const pMistake = (leak ? 0.45 : 0.22) * (1.15 - skill);
        const pBest = 0.5 + 0.25 * skill;
        const grade: Grade = r < pMistake ? 'mistake' : r < pMistake + (1 - pMistake) * pBest ? 'best' : 'acceptable';
        const evLoss = grade === 'best' ? 0 : grade === 'acceptable' ? 0.02 + rng() * 0.12 : 0.25 + rng() * (leak ? 2.2 : 1.2);
        const hero: Seat = heroIsBB ? 'BB' : opener;
        const dims: DecisionDims = {
          module: preflop ? 'preflop' : 'flop',
          node,
          position: hero,
          matchup: `${opener}vBB`,
          boardType,
          handGroup,
        };
        const variant = mode === 'rated' ? 'rated' : rng() < 0.35 ? 'new' : 'review';
        const id = `e${n++}`;
        out.push({
          ...base,
          id,
          t,
          sessionId,
          kind: 'decision',
          spot: demoSpot(opener, hero, node, n),
          conceptKey: boardType ? flopConceptKey(node, opener, boardType, postflopGroup) : preflopConceptKey(node, opener, preflopGroup),
          dims,
          chosen: grade === 'best' ? 'bet:small' : 'check',
          grade,
          evLoss,
          bestId: 'bet:small',
          confidence: 'standard',
          answerMs: 4000 + rng() * 8000,
          mode,
          variant,
          weight: variant === 'rated' ? 1 : 0.5,
          guided: false,
        });
        if (grade === 'mistake' && rng() < 0.05) {
          out.push({ ...base, id: `e${n++}`, t: t + 5000, sessionId, kind: 'flag', spotId: `demo-spot-${n - 1}`, spot: demoSpot(opener, hero, node, n - 1), note: 'Checking back with a draw felt fine here?', chosen: 'check' });
        }
      }
      out.push({ ...base, id: `e${n++}`, t: t + 1000, sessionId, kind: 'session_end', summary: { decisions: count } });
    }
  }
  return out;
}
