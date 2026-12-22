import { describe, expect, it } from 'vitest';
import type { DecisionDims } from '../src/data/events';
import type { DecisionRecord } from '../src/learn/derive';
import { type SharedPart, similarSpots } from '../src/learn/leaks';
import { HALF_LIFE, MIN_SPOTS, weakness } from '../src/learn/weakness';
import { rngFromString } from '../src/core/rng';
import { parseCards } from '../src/core/cards';
import { classifyFlop } from '../src/core/board';
import { matchesFilter, parseConceptKey } from '../src/spots/concepts';
import { curriculum, fullCurriculum } from '../src/spots/curriculum';
import { dealtId, generateSpot } from '../src/spots/generate';
import { withoutLatest } from '../src/spots/solved';
import { FocusPicker, focusCandidates, RELEARN_MAX_GAP, RELEARN_MIN_GAP } from '../src/spots/select';
import { deriveState } from '../src/learn/derive';
import { heroMatchup } from '../src/ui/names';
import { fakeSolver } from './helpers/fake-solver';

const dimsOf = (key: string): DecisionDims => {
  const p = parseConceptKey(key);
  return { module: p.module, node: p.node, position: p.hero, matchup: p.matchup, boardType: p.boardType, handGroup: p.group };
};

const answer = (conceptKey: string, evLoss: number): DecisionRecord => ({
  id: '',
  t: 0,
  sessionId: 's',
  conceptKey,
  dims: dimsOf(conceptKey),
  chosen: 'fold',
  grade: evLoss ? 'mistake' : 'best',
  evLoss,
  bestId: 'fold',
  mode: 'practice',
  variant: 'review',
  weight: 0.5,
  counted: true,
});
const answers = (n: number, key: string, evLoss: number) => Array.from({ length: n }, () => answer(key, evLoss));

const PAIRED = 'flop_bb_vs_cbet|BTNvBB|paired_low|medium';
const DRY = 'flop_cbet|UTGvBB|ace_high_rainbow|value';

describe('weakness scores', () => {
  it('gives every spot the average while nothing is known', () => {
    const w = weakness([]);
    expect(w).toMatchObject({ spots: 0, average: 0 });
    expect(w.score(PAIRED)).toBe(0);
    expect(w.weakest('board')).toBeNull();
  });

  it('scores a spot never played before from the parts it shares with others', () => {
    const w = weakness([...answers(30, PAIRED, 1), ...answers(30, DRY, 0)]);
    const sameBoard = w.score('flop_cbet|HJvBB|paired_low|air');
    const sameDecision = w.score('flop_bb_vs_cbet|HJvBB|monotone_low|air');
    expect(sameBoard).toBeGreaterThan(w.average);
    expect(sameDecision).toBeGreaterThan(w.average);
    expect(w.score(PAIRED)).toBeGreaterThan(Math.max(sameBoard, sameDecision));
    expect(w.score(DRY)).toBeLessThan(w.average);
    expect(parseConceptKey(w.weakest('board')!.example).boardType).toBe('paired_low');
  });

  it('trusts many spots more than a few with the same loss', () => {
    const rest = answers(60, DRY, 0.1);
    const few = weakness([...answers(2, PAIRED, 1), ...rest]);
    const many = weakness([...answers(20, PAIRED, 1), ...rest]);
    expect(few.score(PAIRED) - few.average).toBeLessThan(0.5 * (many.score(PAIRED) - many.average));
  });

  it('blames the part that costs EV, not the ones that go with it', () => {
    // Paired boards lose from every seat; the BB loses nothing anywhere else.
    const w = weakness([
      ...answers(20, 'flop_bb_vs_cbet|BTNvBB|paired_low|medium', 1),
      ...answers(20, 'flop_cbet|BTNvBB|paired_low|medium', 1),
      ...answers(20, 'flop_bb_vs_cbet|BTNvBB|ace_high_rainbow|medium', 0),
      ...answers(20, 'flop_cbet|BTNvBB|ace_high_rainbow|medium', 0),
    ]);
    expect(w.weakest('board')!.extra).toBeGreaterThan(0.2);
    expect(w.weakest('position')?.extra ?? 0).toBeLessThan(0.05);
  });

  it('forgets a leak that has been fixed', () => {
    const before = weakness([...answers(40, DRY, 0.3), ...answers(40, PAIRED, 1)]);
    const after = weakness([...answers(40, DRY, 0.3), ...answers(40, PAIRED, 1), ...answers(HALF_LIFE, DRY, 0.3), ...answers(40, PAIRED, 0)]);
    expect(before.score(PAIRED)).toBeGreaterThan(before.average);
    expect(after.score(PAIRED)).toBeLessThan(after.average * 1.2);
  });
});

describe('focused picks', () => {
  const pool = curriculum({ nodes: ['flop_cbet', 'flop_bb_vs_cbet'] });
  const history = [...answers(40, PAIRED, 1), ...answers(100, DRY, 0.05), ...answers(100, 'flop_bb_vs_cbet|UTGvBB|ace_high_rainbow|value', 0.05)];

  it('deals the weakest spots up to 3 times as often as the strongest, and nothing never', () => {
    const weight = new FocusPicker(pool, history, 'weak', rngFromString('a')).weights();
    const same = pool.filter((k) => parseConceptKey(k).node === 'flop_bb_vs_cbet').map(weight);
    expect(weight(PAIRED)).toBe(Math.max(...same));
    expect(Math.max(...same) / Math.min(...same)).toBeGreaterThan(1.5);
    expect(Math.max(...same) / Math.min(...same)).toBeLessThanOrEqual(3 + 1e-9);
  });

  it('is even with too little history, and always for a single kind of spot', () => {
    const cbets = pool.filter((k) => parseConceptKey(k).node === 'flop_cbet');
    const flat = (picker: FocusPicker) => new Set(cbets.map(picker.weights())).size === 1;
    expect(flat(new FocusPicker(pool, history.slice(0, MIN_SPOTS - 1), 'weak', rngFromString('a')))).toBe(true);
    expect(flat(new FocusPicker(pool, history, 'even', rngFromString('a')))).toBe(true);
  });

  it('gives each kind of decision the same share before weakness counts', () => {
    const everything = fullCurriculum();
    const weight = new FocusPicker(everything, [], 'weak', rngFromString('a')).weights();
    for (const node of new Set(everything.map((k) => parseConceptKey(k).node)))
      expect(everything.filter((k) => parseConceptKey(k).node === node).reduce((s, k) => s + weight(k), 0)).toBeCloseTo(1, 9);
  });

  it('follows new answers', () => {
    const live = [...history];
    const picker = new FocusPicker(pool, live, 'weak', rngFromString('a'));
    const before = picker.weights()(DRY);
    live.push(...answers(100, DRY, 3));
    expect(picker.weights()(DRY)).toBeGreaterThan(before);
  });

  it('brings a missed concept back 5-10 spots later', () => {
    const picker = new FocusPicker(pool, history, 'even', rngFromString('b'));
    picker.record(PAIRED);
    picker.missed(PAIRED);
    let gap = 0;
    for (let key = ''; key !== PAIRED && gap < 50; gap++) picker.record((key = picker.next(0)!));
    expect(gap).toBeGreaterThanOrEqual(RELEARN_MIN_GAP);
    expect(gap).toBeLessThanOrEqual(RELEARN_MAX_GAP);
  });

  it('leaves out concepts that cannot be dealt, and stops when none is left', () => {
    const two = [PAIRED, DRY];
    const picker = new FocusPicker(two, [], 'even', rngFromString('c'));
    for (let i = 0; i < 20; i++) expect(picker.next(0, new Set([PAIRED]))).toBe(DRY);
    expect(picker.next(0, new Set(two))).toBeNull();
  });

  it('keeps weak spots to the streets that were practised', () => {
    const derived = { ...deriveState([]), decisions: history };
    expect(new Set(focusCandidates(derived, {}, 'weak').map((k) => parseConceptKey(k).module))).toEqual(new Set(['flop']));
    expect(focusCandidates(deriveState([]), {}, 'weak')).toEqual(fullCurriculum());
    expect(focusCandidates(derived, {}, 'even')).toEqual(fullCurriculum());
  });
});

describe('spots like the ones in a Leaks row', () => {
  const NAMES: Record<SharedPart, (d: DecisionDims) => string | undefined> = {
    street: (d) => d.module,
    position: (d) => d.position,
    matchup: heroMatchup,
    decision: (d) => d.node,
    board: (d) => d.boardType,
    hand: (d) => d.handGroup,
  };
  const SPLITS: SharedPart[][] = [[], ['street'], ['position'], ['matchup'], ['decision'], ['board'], ['hand'], ['matchup', 'board'], ['street', 'matchup'], ['position', 'decision', 'hand'], ['matchup', 'decision', 'board', 'hand']];

  it.each(SPLITS.map((s) => [s.join(' + ') || 'everything', s] as const))('trains exactly the row: %s', (_, split) => {
    const label = (key: string): string | null => {
      const values = split.map((part) => NAMES[part](dimsOf(key)));
      return values.every(Boolean) ? values.join('|') : null;
    };
    // Turn concepts have no flop type of their own, so a row split by board can include them all.
    const boardless = (key: string) => split.includes('board') && parseConceptKey(key).module === 'turn';
    const concepts = fullCurriculum().filter((k) => !boardless(k));
    const rows = new Map(concepts.filter((k) => label(k) !== null).map((k) => [label(k), k]));
    for (const [row, example] of rows) {
      const filter = similarSpots(dimsOf(example), new Set(split));
      expect(concepts.filter((k) => matchesFilter(k, filter))).toEqual(concepts.filter((k) => label(k) === row));
    }
  });
});

describe('new hands instead of missed ones', () => {
  it('leaves out the latest misses but keeps at least half of the options', () => {
    const id = (x: string) => x;
    expect(withoutLatest(['a', 'b', 'c', 'd'], id, [])).toEqual(['a', 'b', 'c', 'd']);
    expect(withoutLatest(['a', 'b', 'c', 'd'], id, ['b'])).toEqual(['a', 'c', 'd']);
    expect(withoutLatest(['a', 'b', 'c', 'd'], id, ['a', 'b', 'c', 'x', 'c'])).toEqual(['a', 'd']);
    expect(withoutLatest(['a'], id, ['a'])).toEqual(['a']);
  });

  it.each(['pf_rfi|BTN|small_pairs', 'flop_bb_vs_cbet|BTNvBB|paired_low|medium'])('deals another hand or flop: %s', async (concept) => {
    const deal = (i: number, avoid?: string[]) => generateSpot(concept, rngFromString(`${concept}|${i}`), fakeSolver(), 30, { avoid });
    const missed = dealtId((await deal(0)).spot);
    let again = 0;
    for (let i = 0; i < 40; i++) {
      if (dealtId((await deal(i)).spot) === missed) again++;
      expect(dealtId((await deal(i, [missed])).spot)).not.toBe(missed);
    }
    expect(again).toBeGreaterThan(1);
  });

  it('knows a flop again in other suits', () => {
    const cards = parseCards('AsKd') as [number, number];
    expect(dealtId({ board: parseCards('Qh7h2c'), heroCards: cards })).toBe(dealtId({ board: parseCards('2d7sQs'), heroCards: cards }));
    expect(dealtId({ board: [], heroCards: cards })).toBe('AKo');
  });

  it('deals turn spots on the chosen flop types', async () => {
    for (let i = 0; i < 20; i++) {
      const { spot } = await generateSpot('turn_barrel|BTNvBB|overcard|value', rngFromString(`t${i}`), fakeSolver(), 30, { boardTypes: ['paired_low'] });
      expect(classifyFlop(spot.board.slice(0, 3))).toBe('paired_low');
    }
  });
});
