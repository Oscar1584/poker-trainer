import { describe, expect, it } from 'vitest';
import { BOARD_TYPE_IDS, classifyFlop } from '../src/core/board';
import { parseCards } from '../src/core/cards';
import { ALL_CLASSES, comboIndex, handClassOf } from '../src/core/hands';
import { rngFromString } from '../src/core/rng';
import {
  conceptName,
  flopConceptKey,
  handsInPreflopGroup,
  matchesFilter,
  parseConceptKey,
  PREFLOP_GROUPS,
  preflopConceptKey,
  preflopGroupOf,
  turnConceptKey,
  turnConceptTag,
} from '../src/spots/concepts';
import { curriculum, curriculumIndex, fullCurriculum } from '../src/spots/curriculum';
import { buildPreflopSpot, generateSpot, preflopHandWeights } from '../src/spots/generate';
import { legalActions } from '../src/strategy/actions';
import { UnsolvedSpotError } from '../src/strategy/errors';
import { configFor, replay, round2, spotId, villainOf } from '../src/strategy/game';
import { preflopInstructiveWeight } from '../src/strategy/preflop';
import type { ActionId, Spot } from '../src/strategy/types';
import { FAKE_DECK, fakeNodeContext, type RangeFreqs } from './helpers/fake-solver';

const source = (freqs?: RangeFreqs) => ({ deck: async () => FAKE_DECK, nodeContext: fakeNodeContext(freqs) });

/** Checks a generated spot is a legal, self-consistent decision. */
function checkSpot(spot: Spot) {
  const all = [...spot.heroCards, ...spot.board];
  expect(new Set(all).size, 'no duplicate cards').toBe(all.length);
  for (const c of all) expect(c >= 0 && c < 52).toBe(true);
  const { id, ...rest } = spot;
  expect(spotId(rest)).toBe(id);
  const cfg = configFor(spot.depth);
  const st = replay(cfg, spot.history);
  expect(st.pot).toBeCloseTo(spot.pot, 6);
  const villain = villainOf(spot);
  expect(spot.stacks[spot.hero]).toBeCloseTo(st.stacks[spot.hero], 6);
  expect(spot.stacks[villain]).toBeCloseTo(st.stacks[villain], 6);
  // Chips are conserved: 8 x 30bb at the start.
  const behind = Object.values(st.stacks).reduce((a, b) => a + b, 0);
  expect(round2(behind + st.pot)).toBe(240);
  // Only the hero and the villain are left in after preflop.
  if (spot.board.length) for (const s of cfg.seats) if (s !== spot.hero && s !== villain) expect(st.folded.has(s as never)).toBe(true);
  // toCall matches the last bet the hero faces.
  const street = spot.board.length === 0 ? 'preflop' : spot.board.length === 3 ? 'flop' : 'turn';
  const facing = st.street === street ? (street === 'preflop' ? st.lastAggressorTo : (st.streetBets[villain] ?? 0)) : 0;
  const heroIn = st.street === street ? (st.streetBets[spot.hero] ?? 0) : 0;
  expect(spot.toCall).toBeCloseTo(Math.max(0, facing - heroIn), 6);
  // The hero is the player to act: the last action was the villain's (or nobody's yet on this street).
  const last = spot.history[spot.history.length - 1];
  if (last && last.street === street) expect(last.seat).not.toBe(spot.hero);
  expect(legalActions(spot).length).toBeGreaterThanOrEqual(2);
}

describe('concept keys', () => {
  it('preflop groups partition all 169 hands', () => {
    const seen = new Map<string, string>();
    for (const g of PREFLOP_GROUPS)
      for (const h of handsInPreflopGroup(g)) {
        expect(seen.has(h), h).toBe(false);
        seen.set(h, g);
        expect(preflopGroupOf(h)).toBe(g);
      }
    expect(seen.size).toBe(169);
    expect([...seen.keys()].sort()).toEqual([...ALL_CLASSES].sort());
    expect(preflopGroupOf('AA')).toBe('premium_pairs');
    expect(preflopGroupOf('77')).toBe('medium_pairs');
    expect(preflopGroupOf('22')).toBe('small_pairs');
    expect(preflopGroupOf('A5s')).toBe('suited_aces');
    expect(preflopGroupOf('KQs')).toBe('suited_broadway');
    expect(preflopGroupOf('87s')).toBe('suited_connectors');
    expect(preflopGroupOf('K4s')).toBe('suited_other');
    expect(preflopGroupOf('AJo')).toBe('offsuit_broadway');
    expect(preflopGroupOf('72o')).toBe('offsuit_weak');
  });

  it('formats keys as the design says and parses them back', () => {
    expect(preflopConceptKey('pf_rfi', 'BTN', 'suited_aces')).toBe('pf_rfi|BTN|suited_aces');
    expect(preflopConceptKey('pf_bb_vs_open', 'UTG', 'small_pairs')).toBe('pf_bb_vs_open|UTGvBB|small_pairs');
    expect(flopConceptKey('flop_cbet', 'BTN', 'ace_high_rainbow', 'value')).toBe('flop_cbet|BTNvBB|ace_high_rainbow|value');
    expect(turnConceptKey('turn_barrel', 'HJ', 'overcard', 'air')).toBe('turn_barrel|HJvBB|overcard|air');
    const p = parseConceptKey('flop_bb_vs_cbet|HJvBB|ace_high_rainbow|draw');
    expect(p).toMatchObject({ module: 'flop', node: 'flop_bb_vs_cbet', opener: 'HJ', hero: 'BB', boardType: 'ace_high_rainbow', group: 'draw' });
    expect(parseConceptKey('pf_rfi|UTG|offsuit_weak')).toMatchObject({ module: 'preflop', hero: 'UTG', opener: 'UTG' });
    expect(parseConceptKey('turn_barrel|HJvBB|overcard|air')).toMatchObject({ module: 'turn', turnTag: 'overcard', hero: 'HJ' });
    expect(() => parseConceptKey('flop_cbet|BTNvBB|x')).toThrow();
  });

  it('every curriculum key has a readable name', () => {
    const keys = fullCurriculum();
    expect(keys.length).toBeGreaterThan(100);
    for (const k of keys) {
      const n = conceptName(k);
      expect(n, k).not.toMatch(/undefined|_/);
      expect(n.split(' · ').length).toBeGreaterThanOrEqual(2);
    }
    expect(conceptName('flop_cbet|BTNvBB|ace_high_rainbow|value')).toMatch(/^BTN c-bet · .+ · strong value$/);
    expect(conceptName('pf_bb_vs_open|UTGvBB|small_pairs')).toBe('BB vs UTG open · small pairs (55-22)');
  });

  it('turn tags follow the precedence', () => {
    // Flush completes beats board pair: Kh on Ah7h2h... use a two-tone flop and a third heart that pairs.
    expect(turnConceptTag(parseCards('Ah7h2c'), parseCards('7h')[0])).toBe('flush_completes');
    expect(turnConceptTag(parseCards('9c8d2h'), parseCards('2s')[0])).toBe('board_pair');
    expect(turnConceptTag(parseCards('9c8d2h'), parseCards('Ks')[0])).toBe('overcard');
    expect(turnConceptTag(parseCards('Kc8d2h'), parseCards('As')[0])).toBe('overcard');
  });

  it('filters by module, hero seat and board type', () => {
    const f = { modules: ['flop' as const], positions: ['BB' as const], boardTypes: ['ace_high_rainbow'] };
    expect(matchesFilter('flop_bb_vs_cbet|BTNvBB|ace_high_rainbow|air', f)).toBe(true);
    expect(matchesFilter('flop_cbet|BTNvBB|ace_high_rainbow|air', f)).toBe(false);
    expect(matchesFilter('flop_bb_vs_cbet|BTNvBB|king_high_dry_rainbow|air', f)).toBe(false);
    expect(matchesFilter('pf_bb_vs_open|BTNvBB|suited_aces', f)).toBe(false);
    const cur = curriculum(f);
    expect(cur.length).toBeGreaterThan(0);
    for (const k of cur) expect(parseConceptKey(k)).toMatchObject({ hero: 'BB', boardType: 'ace_high_rainbow' });
  });
});

describe('curriculum', () => {
  it('starts with BTN preflop, then BTN c-bets, BB vs BTN c-bets, then UTG/HJ', () => {
    const keys = fullCurriculum();
    const firstIdx = (pred: (k: string) => boolean) => keys.findIndex(pred);
    const btnPre = firstIdx((k) => k.startsWith('pf_rfi|BTN|'));
    const btnCbet = firstIdx((k) => k.startsWith('flop_cbet|BTNvBB|'));
    const bbVsBtn = firstIdx((k) => k.startsWith('flop_bb_vs_cbet|BTNvBB|'));
    const utgPre = firstIdx((k) => k.startsWith('pf_rfi|UTG|'));
    const xr = firstIdx((k) => k.startsWith('flop_ip_vs_xr|'));
    expect(btnPre).toBe(0);
    expect(btnPre).toBeLessThan(btnCbet);
    expect(btnCbet).toBeLessThan(bbVsBtn);
    expect(bbVsBtn).toBeLessThan(utgPre);
    expect(utgPre).toBeLessThan(xr);
    expect(new Set(keys).size).toBe(keys.length);
    // Only the trained matchups.
    for (const k of keys) expect(['UTG', 'HJ', 'BTN']).toContain(parseConceptKey(k).opener);
    // Every board type is taught somewhere.
    const types = new Set(keys.map((k) => parseConceptKey(k).boardType).filter(Boolean));
    expect(types.size).toBe(BOARD_TYPE_IDS.length);
    expect(curriculumIndex('nope|x|y')).toBe(Infinity);
  });
});

describe('preflop generation', () => {
  it('is deterministic for a seed and deals legal spots', async () => {
    for (const concept of ['pf_rfi|UTG|suited_aces', 'pf_bb_vs_open|BTNvBB|offsuit_weak', 'pf_rfi|BTN|small_pairs']) {
      const a = await generateSpot(concept, rngFromString(`x|${concept}`), source());
      const b = await generateSpot(concept, rngFromString(`x|${concept}`), source());
      expect(a.spot).toEqual(b.spot);
      checkSpot(a.spot);
      const p = parseConceptKey(concept);
      expect(a.spot.node).toBe(p.node);
      expect(preflopGroupOf(handClassOf(a.spot.heroCards[0], a.spot.heroCards[1]))).toBe(p.group);
    }
  });

  it('sets up the price correctly', () => {
    const bb = buildPreflopSpot('pf_bb_vs_open', 'HJ', parseCards('AsKd') as [number, number]);
    expect(bb.pot).toBe(4.7);
    expect(bb.toCall).toBe(1.2);
    expect(bb.stacks.BB).toBe(28);
    expect(bb.stacks.HJ).toBe(27.8);
    const rfi = buildPreflopSpot('pf_rfi', 'UTG', parseCards('AsKd') as [number, number]);
    expect(rfi.pot).toBe(2.5);
    expect(rfi.history).toEqual([]);
    const btn = buildPreflopSpot('pf_rfi', 'BTN', parseCards('AsKd') as [number, number]);
    expect(btn.history.map((h) => h.seat)).toEqual(['UTG', 'UTG+1', 'LJ', 'HJ', 'CO']);
  });

  it('favours hands near the range edge; trivial hands come up rarely', () => {
    // Per hand, AA and 72o are among the least instructive; borderline hands are the most.
    const iw = (h: string) => preflopInstructiveWeight('pf_rfi', 'UTG', h);
    expect(iw('AA')).toBeLessThan(iw('A2s') / 5);
    expect(preflopInstructiveWeight('pf_rfi', 'BTN', '72o')).toBeLessThan(preflopInstructiveWeight('pf_rfi', 'BTN', 'K9o'));
    // In the suited aces, the UTG edge hands (A2s-A5s region) get more weight than AKs.
    const sa = preflopHandWeights('pf_rfi', 'UTG', 'suited_aces');
    const w = (h: string) => sa.weights[sa.hands.indexOf(h)];
    expect(w('AKs')).toBeLessThan(Math.max(w('A2s'), w('A3s'), w('A4s'), w('A5s'), w('A6s'), w('A7s'), w('A8s')));
    // 72o from UTG: tiny share of the weak offsuit group.
    const ow = preflopHandWeights('pf_rfi', 'BTN', 'offsuit_weak');
    const total = ow.weights.reduce((a, b) => a + b, 0);
    const avg = total / ow.hands.length;
    expect(ow.weights[ow.hands.indexOf('72o')]).toBeLessThan(avg);
  });
});

describe('postflop generation', () => {
  const solver = source();
  /** Every allowed action equally often, the others never. */
  const even = (legal: ActionId[], allowed: (id: ActionId) => boolean): Record<ActionId, number> => {
    const played = legal.filter(allowed);
    return Object.fromEntries(legal.map((id) => [id, played.includes(id) ? 1 / played.length : 0]));
  };
  const concepts = [
    'flop_cbet|BTNvBB|ace_high_rainbow|value',
    'flop_bb_vs_cbet|UTGvBB|ace_high_rainbow|air',
    'flop_ip_vs_xr|HJvBB|ace_high_rainbow|value',
    'flop_cbet|HJvBB|paired_high|medium',
  ];

  it('deals boards of the concept type, hero hands of the concept group, legal histories', async () => {
    for (const concept of concepts) {
      for (let i = 0; i < 4; i++) {
        const g = await generateSpot(concept, rngFromString(`${concept}|${i}`), solver);
        const p = parseConceptKey(concept);
        checkSpot(g.spot);
        expect(g.spot.node).toBe(p.node);
        expect(g.spot.board.length).toBe(3);
        expect(classifyFlop(g.spot.board)).toBe(p.boardType);
        expect(g.handGroup).toBe(p.group);
        const ctx = await solver.nodeContext({ depth: 30, opener: p.opener, board: g.spot.board, node: p.node, postflopHistory: g.spot.history.filter((h) => h.street !== 'preflop') });
        const ci = comboIndex(g.spot.heroCards[0], g.spot.heroCards[1]);
        expect(ctx.heroGroups[ci]).toBe(p.group);
        expect(ctx.heroRange[ci]).toBeGreaterThan(0);
        if (p.node === 'flop_cbet') {
          expect(g.spot.toCall).toBe(0);
          expect(g.spot.pot).toBe(5.9);
          expect(g.spot.history[g.spot.history.length - 1]).toMatchObject({ street: 'flop', seat: 'BB', action: { kind: 'check' } });
        }
        if (p.node === 'flop_bb_vs_cbet') {
          const bet = g.spot.history[g.spot.history.length - 1];
          expect(bet.action.kind === 'bet' || bet.action.kind === 'allin').toBe(true);
          expect(g.spot.toCall).toBe(bet.action.to);
        }
        if (p.node === 'flop_ip_vs_xr') {
          const kinds = g.spot.history.filter((h) => h.street === 'flop').map((h) => h.action.kind);
          expect(kinds[0]).toBe('check');
          expect(kinds[1]).toBe('bet');
          expect(['raise', 'allin']).toContain(kinds[2]);
          expect(g.spot.toCall).toBeGreaterThan(0);
        }
      }
    }
  });

  it('is deterministic for a seed', async () => {
    for (const concept of concepts) {
      const a = await generateSpot(concept, rngFromString(`det|${concept}`), solver);
      const b = await generateSpot(concept, rngFromString(`det|${concept}`), solver);
      expect(a.spot).toEqual(b.spot);
    }
  });

  it('bet sizes follow the frequencies of the range', async () => {
    const onlyLarge = source((req, legal) => even(legal, (id) => req.node !== 'flop_cbet' || id === 'bet:large'));
    for (let i = 0; i < 5; i++) {
      const g = await generateSpot('flop_bb_vs_cbet|BTNvBB|ace_high_rainbow|medium', rngFromString(`L${i}`), onlyLarge);
      const bet = g.spot.history[g.spot.history.length - 1];
      expect(bet.action.size).toBe('large');
      expect(bet.action.to).toBe(round2(0.75 * 5.9));
    }
  });

  it('never builds a line that is not played', async () => {
    const neverBets = source((req, legal) => even(legal, (id) => req.node !== 'flop_cbet' || id === 'check'));
    await expect(generateSpot('flop_bb_vs_cbet|BTNvBB|ace_high_rainbow|air', rngFromString('nb'), neverBets)).rejects.toThrow(/Could not deal/);
    const neverRaises = source((req, legal) => even(legal, (id) => req.node !== 'flop_bb_vs_cbet' || !/^(raise|allin)/.test(id)));
    await expect(generateSpot('flop_ip_vs_xr|BTNvBB|ace_high_rainbow|value', rngFromString('nr'), neverRaises)).rejects.toThrow(/Could not deal/);
  });

  it('turn nodes chain flop and turn actions', async () => {
    for (const concept of ['turn_barrel|BTNvBB|blank|value', 'turn_bb_vs_barrel|UTGvBB|overcard|weak', 'turn_ip_vs_probe|HJvBB|board_pair|value', 'turn_delay|BTNvBB|flush_draw_appears|air']) {
      const g = await generateSpot(concept, rngFromString(concept), solver);
      checkSpot(g.spot);
      expect(g.spot.board.length).toBe(4);
      expect(turnConceptTag(g.spot.board.slice(0, 3), g.spot.board[3])).toBe(parseConceptKey(concept).turnTag);
    }
  });

  it('has nothing to deal without a solved board', async () => {
    await expect(generateSpot(concepts[0], rngFromString('m'), { ...solver, deck: async () => null })).rejects.toThrow(UnsolvedSpotError);
  });
});
