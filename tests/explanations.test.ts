import { beforeAll, describe, expect, it } from 'vitest';
import lessons from '../content/explanations/lessons.json';
import { type Card, parseCards } from '../src/core/cards';
import { evaluate } from '../src/core/eval';
import { classifyHand } from '../src/core/handclass';
import { ALL_CLASSES, CLASS_COMBOS, COMBO_CARDS } from '../src/core/hands';
import { RFI_SEATS } from '../src/core/rangedata';
import { buildPreflopSpot } from '../src/spots/generate';
import type { Explanation } from '../src/strategy/explanation';
import { gradeAction } from '../src/strategy/grade';
import { preflopStrategy } from '../src/strategy/preflop';
import { explainPreflop } from '../src/strategy/preflop-coach';
import { solverNodeContext, solverStrategy } from '../src/strategy/solver/answer';
import { explainPostflop, jobOf } from '../src/strategy/solver/coach';
import type { CoachFacts } from '../src/strategy/solver/coachfacts';
import type { Spot, StrategyResult } from '../src/strategy/types';
import { useFixture } from './helpers/solver-data';
import { flopSpot, turnSpot } from './helpers/spots';

/*
 * What every explanation must keep to, checked on all preflop hands and on every hand of the solver
 * fixture: complete, short, about the hand that was dealt, and in line with the answer.
 */

const MAX_WORDS = 110;
const spoken = (e: Explanation): string => [e.why.text, e.other?.title, e.other?.text, e.takeaway].filter(Boolean).join(' ');

function checkText(e: Explanation, where: string): void {
  const all = [e.headline, e.why.title, spoken(e), ...e.detail, ...e.caveats, e.comparison?.question, e.comparison?.answer].filter(Boolean).join(' ');
  expect(all, where).not.toMatch(/\{|\}|NaN|undefined|null|Infinity| {2}|\.\.| ,|—/);
  expect(all, where).not.toMatch(/\bmodel\b|equilibrium|GTO/i);
  expect(spoken(e).split(/\s+/).length, `${where}: ${spoken(e)}`).toBeLessThanOrEqual(MAX_WORDS);
  // Every sum adds up: the total is the price plus the pot named next to it, and the percentage is right.
  for (const [sum, risk, total, pct] of all.matchAll(/([\d.]+) ÷ ([\d.]+) = (\d+)%/g)) expect(Math.abs((100 * +risk) / +total - +pct), `${where}: ${sum}`).toBeLessThan(1.1);
  for (const [text, risk, pot, , total] of all.matchAll(/([\d.]+)bb to win ([\d.]+)bb[^÷]*?([\d.]+) ÷ ([\d.]+)/g)) expect(+risk + +pot, `${where}: ${text}`).toBeCloseTo(+total, 5);
  // At most one calculation: a price or a bluff, worked out next to what the hand has.
  expect((e.why.text.match(/%/g) ?? []).length, `${where}: ${e.why.text}`).toBeLessThanOrEqual(3);
  expect(e.other!.title, where).toMatch(/^(Why not .+\?|(Fold|Check|Call|Bett|Rais|Open|3-bett|Go)ing.* is fine too)$/);
  for (const text of [e.why.text, e.other!.text, e.takeaway]) expect(text, where).toMatch(/^[A-Z0-9].*[.?!]$/);
  expect(new Set([e.why.text, e.other!.text, e.takeaway]).size, where).toBe(3);
}

describe('preflop explanations', () => {
  it('are complete and short for every hand, seat and choice', () => {
    let n = 0;
    for (const node of ['pf_rfi', 'pf_bb_vs_open'] as const)
      for (const seat of RFI_SEATS)
        for (const hand of ALL_CLASSES) {
          const [a, b] = COMBO_CARDS[CLASS_COMBOS.get(hand)![0]];
          const spot = buildPreflopSpot(node, seat, [a, b]);
          const result = preflopStrategy(spot);
          for (const { id } of result.actions) {
            const grade = gradeAction(result, id, spot.pot);
            const e = explainPreflop(result, grade, spot);
            const where = `${node} ${seat} ${hand} ${id}`;
            checkText(e, where);
            expect(e.headline, where).toContain(hand);
            // The other point is about the player's choice, and says it is wrong exactly when it is.
            expect(e.other!.title.startsWith('Why not'), where).toBe(grade.grade === 'mistake' || (grade.grade === 'best' && !(result.facts.accepted as string[]).some((x) => x !== id)));
            expect(e.caveats.includes('BB defence ranges are unverified.'), where).toBe(node === 'pf_bb_vs_open');
            n++;
          }
        }
    expect(n).toBe(RFI_SEATS.length * 169 * (2 + 4));
  });

  it('names the edge of the range next to a hand outside it', () => {
    const spot = buildPreflopSpot('pf_rfi', 'UTG', parseCards('Kh7h') as [Card, Card]);
    const result = preflopStrategy(spot);
    const e = explainPreflop(result, gradeAction(result, 'raise:open', spot.pot), spot);
    expect(e.other!.text).toMatch(/^UTG opens suited kings down to K8s\. Opening K7s loses about 0\.\d\dbb\.$/);
  });
});

describe('postflop explanations', () => {
  beforeAll(useFixture);

  const LINES: ((hand: [Card, Card]) => Spot)[] = [
    (h) => flopSpot('BTN', 'AsJh4d', h),
    (h) => flopSpot('BTN', 'AsJh4d', h, ['bet:small']),
    (h) => flopSpot('BTN', 'AsJh4d', h, ['bet:large']),
    (h) => flopSpot('BTN', 'AsJh4d', h, ['bet:small', 'raise:3x']),
    (h) => turnSpot('BTN', 'AsJh4d', '7d', h, 'bet:small', ['check']),
    (h) => turnSpot('BTN', 'AsJh4d', '7d', h, 'bet:small', ['check', 'bet:medium']),
    (h) => turnSpot('BTN', 'AsJh4d', '7d', h, 'bet:large', ['check']),
    (h) => turnSpot('BTN', 'AsJh4d', '7d', h, 'x'),
    (h) => turnSpot('BTN', 'AsJh4d', '7d', h, 'x', ['check']),
    (h) => turnSpot('BTN', 'AsJh4d', '7d', h, 'x', ['bet:medium']),
  ];

  /** An even sample of the hands that reach each line. */
  async function* answered(): AsyncGenerator<{ spot: Spot; result: StrategyResult }> {
    for (const line of LINES) {
      const at = line(parseCards('2c2h') as [Card, Card]);
      const ctx = await solverNodeContext({ depth: 30, opener: at.opener, board: at.board, node: at.node, postflopHistory: at.history.filter((h) => h.street !== 'preflop') });
      for (let ci = 0; ci < COMBO_CARDS.length; ci += 13) {
        if (!(ctx.heroRange[ci] > 0.05)) continue;
        const spot = line([...COMBO_CARDS[ci]] as [Card, Card]);
        yield { spot, result: await solverStrategy(spot) };
      }
    }
  }

  it('are complete, short and about the hand that was dealt', async () => {
    let n = 0;
    for await (const { spot, result } of answered()) {
      const hand = classifyHand(spot.heroCards, spot.board);
      const facts = result.facts.coach as CoachFacts;
      const drawing = hand.draws.some((d) => !d.startsWith('backdoor'));
      const twoPairPlus = !['high_card', 'ace_high'].includes(hand.made) && !/pair/.test(hand.made.replace('two_pair', ''));
      for (const { id } of result.actions) {
        const grade = gradeAction(result, id, spot.pot);
        const e = explainPostflop(result, grade, spot);
        const where = `${spot.node} ${hand.label} ${id} ${spot.id}`;
        checkText(e, where);
        // Never tell two pair or better that it is only a pair.
        if (twoPairPlus) expect(spoken(e), where).not.toMatch(/single pair|only (a|one) pair|just (a|one) pair/i);
        // Draw talk only with a draw.
        if (!drawing && !hand.outs) expect(e.why.text, where).not.toMatch(/you (still )?have a draw|when you hit|your draw/i);
        // "You can lose most of the time" is no lesson for a hand that usually wins.
        if (result.facts.heroEquity! >= 0.5) expect(e.takeaway, where).not.toBe(lessons.mistakes.foldedWinner);
        // A wrong fold always says what folding gives up.
        if (id === 'fold' && grade.grade === 'mistake') expect(e.other!.text, where).toMatch(/price|win|fold/i);
        n++;
      }
      // Example hands that are "ahead" really are ahead, and the other way round.
      const now = (cards: readonly Card[]): number => evaluate([...spot.board, ...cards]);
      if (facts.ahead) expect(now(facts.ahead), spot.id).toBeGreaterThan(now(spot.heroCards));
      if (facts.behind) expect(now(facts.behind), spot.id).toBeLessThan(now(spot.heroCards));
    }
    expect(n).toBeGreaterThan(500);
  });

  it('never say that one pair beats aces', async () => {
    let seen = 0;
    for (const line of LINES)
      for (const hand of ['AhAd', 'AhAc', 'AdAc']) {
        const spot = line(parseCards(hand) as [Card, Card]);
        // The BB always re-raises aces, so some lines never hold them.
        const result = await solverStrategy(spot).catch(() => null);
        if (!result) continue;
        for (const { id } of result.actions) {
          expect(spoken(explainPostflop(result, gradeAction(result, id, spot.pot), spot))).not.toMatch(/overpair|higher pair|bigger pair|better pair/i);
          seen++;
        }
      }
    expect(seen).toBeGreaterThan(10);
  });

  it('follow the job of the hand', async () => {
    const job = async (spot: Spot) => jobOf(await solverStrategy(spot), spot);
    expect(await job(flopSpot('BTN', 'AsJh4d', 'AcKd'))).toBe('value');
    expect(['bluff', 'semiBluff']).toContain(await job(flopSpot('BTN', 'AsJh4d', '6h5h')));
    expect(await job(flopSpot('BTN', 'AsJh4d', '6s5s', ['bet:small', 'raise:3x']))).not.toMatch(/raiseValue|value/);
  });

  it('treat a strong draw as a draw, even when it is ahead of weaker hands', async () => {
    const spot = flopSpot('BTN', 'AsJh4d', 'QhTd');
    const result = await solverStrategy(spot);
    const facts = { ...(result.facts.coach as CoachFacts), beatNow: 0.6, actions: { 'bet:small': { fold: 0.4, eqCont: 0.4, worseFold: parseCards('9c8c') as [Card, Card] } } };
    const openEnded = { ...spot, board: parseCards('Js9h4d'), heroCards: parseCards('QhTd') as [Card, Card] };
    expect(jobOf({ ...result, bestId: 'bet:small', facts: { ...result.facts, coach: facts } }, openEnded)).toBe('semiBluff');
  });

  it('compare with a real one-card change in the dealt suits', async () => {
    let seen = 0;
    for await (const { spot, result } of answered()) {
      const swap = (result.facts.coach as CoachFacts).comparison;
      if (!swap) continue;
      if (seen === 40) break;
      seen++;
      expect(swap.cards.filter((c) => spot.heroCards.includes(c))).toHaveLength(1);
      expect(swap.cards.some((c) => spot.board.includes(c))).toBe(false);
      const other = await solverStrategy({ ...spot, heroCards: swap.cards });
      expect(other.bestId).toBe(swap.action);
      expect(other.bestId).not.toBe(result.bestId);
    }
    expect(seen).toBeGreaterThan(20);
  });
});
