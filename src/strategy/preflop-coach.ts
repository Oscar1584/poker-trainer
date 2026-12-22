import lessons from '../../content/explanations/lessons.json';
import { type RfiSeat, rfiChart } from '../core/rangedata';
import { type Explanation, capital, compareChances, doing, often, percent, sentences } from './explanation';
import { amount } from './game';
import { type EdgeInfo, type HandShape, actionWord, handShape, openWidth, playersBehind } from './preflop';
import type { ActionEval, ActionId, GradeResult, Seat, Spot, StrategyResult } from './types';

/*
 * Explanations for preflop chart answers, in the same shape as the postflop ones: why the chart
 * play works, what the other option gets wrong, and what to remember.
 */

const RANK_WORDS = ['two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'jack', 'queen', 'king', 'ace'];
const TEN = 8;
const JACK = 9;

interface Scene {
  hand: string;
  shape: HandShape;
  /** The seat that opens: the hero when opening, the opponent when defending. */
  opener: Seat;
  model: Record<string, number>;
  edge: EdgeInfo;
  accepted: ActionId[];
  best: ActionEval;
}

const isLate = (seat: Seat): boolean => seat === 'CO' || seat === 'BTN';
const nameOf = (seat: Seat): string => (seat === 'BTN' ? 'the button' : seat);

function verb(id: ActionId): string {
  return id === 'allin' ? 'go all-in' : actionWord(id);
}

/** What the hand can become after the flop. */
function strength({ hand, shape }: Scene): string {
  const { hi, lo, pair, suited, gap } = shape;
  if (pair) return hi >= TEN ? `${hand} is ahead of almost everything before the flop, and worse hands will pay you.` : `${hand} already beats every hand without a pair, and it can turn into a hidden three of a kind.`;
  if (suited && gap <= 1) return `${hand} can make straights and flushes, so it plays well when someone calls.`;
  if (suited) return `${hand} can make a flush as well as a pair, so it has more than one way to win.`;
  if (lo >= TEN) return `${hand} often makes top pair with a good kicker.`;
  return `Your ${RANK_WORDS[hi]} makes a very strong hand less likely for them, and it can win small pots as top pair.`;
}

/** Why the hand struggles when it gets played. */
function weakness({ hand, shape }: Scene): string {
  const { hi, lo, pair, suited } = shape;
  if (pair) return `${hand} usually needs three of a kind, which comes on about one flop in 8. With 30bb you can't win enough when it does.`;
  if (suited) return `Being suited helps less than it looks: even if you see all five cards, ${hand} makes a flush only about once in 16 hands.`;
  if (hi >= JACK && lo < TEN) return `When ${hand} makes a pair, the hands that play against you often have the same pair with a better kicker.`;
  return `${hand} rarely makes more than a weak pair.`;
}

// ---------------------------------------------------------------------------------------------
// Opening

function whyOpening(s: Scene): string {
  const behind = playersBehind(s.opener);
  if (s.best.id === 'fold')
    return sentences(
      isLate(s.opener) ? `Even with only ${behind} players left, someone fights back often enough that you need some help from your cards.` : `${behind} players still act after you, and any of them can wake up with a strong hand.`,
      weakness(s),
    );
  return sentences(
    isLate(s.opener) ? `Only ${behind} players are left, so everyone folds often and you win the blinds and ante straight away.` : `${behind} players still act after you, but this hand is strong enough for that.`,
    strength(s),
  );
}

/** Where the hand sits in the opening range: the part of the chart worth remembering. */
function rangeEdge({ hand, opener, edge }: Scene): string {
  if (!edge.lowest) return `${capital(nameOf(opener))} opens none of the ${edge.family}.`;
  if (edge.lowest === hand) return `${hand} is the weakest of the ${edge.family} that ${nameOf(opener)} opens${edge.below ? `. ${edge.below} is already a fold` : ''}.`;
  return `${capital(nameOf(opener))} opens ${edge.family} down to ${edge.lowest}.`;
}

function whyNotOpening(s: Scene, id: ActionId, cost: string): string {
  return `${rangeEdge(s)} ${id === 'fold' ? `Folding gives up about ${cost}bb.` : `Opening ${s.hand} loses about ${cost}bb.`}`;
}

function openingLesson(s: Scene): string {
  const { preflop } = lessons;
  if (s.accepted.length > 1) return preflop.edge;
  if (s.best.id !== 'fold') return isLate(s.opener) ? preflop.openLate : preflop.openEarly;
  if (rfiChart('BTN').get(s.hand)?.action === 'raise') return preflop.openEarly;
  return !s.shape.pair && !s.shape.suited && s.shape.hi >= JACK ? preflop.foldKicker : preflop.foldWeak;
}

// ---------------------------------------------------------------------------------------------
// Defending the big blind

function whyDefending(s: Scene): string {
  const { hand, model: m } = s;
  const opener = nameOf(s.opener);
  const { have, need } = compareChances(m.eq, m.potOdds);
  switch (s.best.id) {
    case 'call':
      return `You pay only ${amount(m.toCall)}bb more to play for ${amount(m.potAfterCall)}bb. You need to win ${need}, and ${hand} wins ${have} against the hands ${opener} opens. ${strength(s)}`;
    case 'fold':
      return sentences(
        m.eq >= m.potOdds
          ? `The price looks good: you win ${have} and need ${need}. But you act first after the flop, so you often have to fold before the end.`
          : `Even at this price you don't win often enough: ${have}, when you need ${need}.`,
        weakness(s),
      );
    case 'allin':
      return `${capital(opener)} folds ${often(m.jamFold)}, and then you win ${amount(m.pot)}bb straight away. When they call, you still win ${often(m.eqVsJamCall)}, and nobody can push you out after the flop.`;
    default:
      return m.eqVs3betCont >= 0.5
        ? `${hand} is ahead of most hands ${opener} opens. A raise to ${amount(m.threeBetTo)}bb builds the pot and still lets worse hands call or fight back.`
        : `${capital(opener)} folds to a raise ${often(m.threeBetFold)}. When they don't, you still win ${often(m.eqVs3betCont)}.`;
  }
}

function whyNotDefending(s: Scene, id: ActionId, cost: string): string {
  const { model: m } = s;
  const opener = nameOf(s.opener);
  const best = s.best.id;
  switch (id) {
    case 'fold':
      return best === 'call'
        ? `At this price you can lose most of the time and still come out ahead. Folding gives up about ${cost}bb.`
        : `This hand is too good to give up. Folding costs you about ${cost}bb.`;
    case 'call':
      if (best === 'fold') return `It is cheap, but you would mostly miss the flop and fold to a bet. Over time that loses about ${cost}bb per hand.`;
      return best === 'allin'
        ? `Calling lets ${opener} see a flop, and act last, with hands that would have folded to an all-in.`
        : `Calling keeps the pot small with a hand that wants a big one, and you have to act first after the flop.`;
    case 'allin':
      if (best === 'raise:3bet') return `An all-in makes most of the hands you beat fold. The smaller raise keeps them in, and the rest of the chips can still go in later.`;
      return `You risk ${amount(m.jamRisk)}bb to win ${amount(m.pot)}bb. Most hands worse than yours fold, and when you do get called you win ${often(m.eqVsJamCall)}.`;
    default:
      if (best === 'allin') return `A raise to ${amount(m.threeBetTo)}bb puts in a big part of your stack, but ${opener} can still see a flop or go all-in against you. An all-in now gets more folds.`;
      return `It builds a big pot when you act first after the flop. Only strong hands continue, and you win ${often(m.eqVs3betCont)} against those.`;
  }
}

const defendingLesson = (best: ActionId): string => {
  const { preflop } = lessons;
  return best === 'call' ? preflop.bbCall : best === 'fold' ? preflop.bbFold : best === 'allin' ? preflop.bbJam : preflop.bb3bet;
};

// ---------------------------------------------------------------------------------------------

function numbers(s: Scene, result: StrategyResult, opening: boolean): string[] {
  const { hand, model: m } = s;
  const width = percent(openWidth(s.opener as RfiSeat));
  if (opening)
    return [
      `${capital(nameOf(s.opener))} opens about ${width}% of hands at 30bb.`,
      `Against the hands that fight back, ${hand} wins about ${percent(m.eqVsDefend)}% if all the chips go in.`,
    ];
  const mix = result.actions.filter((a) => a.freq >= 0.05).sort((a, b) => b.freq - a.freq);
  return [
    `Calling costs ${amount(m.toCall)}bb for a final pot of ${amount(m.potAfterCall)}bb, so you need ${percent(m.potOdds)}% equity. ${hand} has ${percent(m.eq)}% against the ${width}% of hands that ${nameOf(s.opener)} opens.`,
    `All-in: ${percent(m.jamFold)}% of those hands fold, and you have ${percent(m.eqVsJamCall)}% equity against the rest.`,
    `3-bet to ${amount(m.threeBetTo)}bb: ${percent(m.threeBetFold)}% fold, and you have ${percent(m.eqVs3betCont)}% against the rest.`,
    ...(mix.length > 1 ? [`The chart mixes: ${mix.map((a) => `${actionWord(a.id)} ${percent(a.freq)}%`).join(', ')}. Plays used at least 35% of the time count as correct.`] : []),
  ];
}

/** Explanation for a graded preflop answer. */
export function explainPreflop(result: StrategyResult, grade: GradeResult, spot: Spot): Explanation {
  const opening = result.node === 'pf_rfi';
  const facts = result.facts;
  const s: Scene = {
    hand: facts.hand as string,
    shape: handShape(facts.hand as string),
    opener: spot.opener,
    model: facts.model as Record<string, number>,
    edge: facts.edge as EdgeInfo,
    accepted: facts.accepted as ActionId[],
    best: result.actions.find((a) => a.id === result.bestId)!,
  };
  // Compare with the player's choice, or with the closest option when they found the best play.
  const rival = result.actions.find((a) => (grade.grade === 'best' ? a.id !== result.bestId : a.id === grade.chosen))!;
  const cost = Math.max(0.01, s.best.ev - rival.ev).toFixed(2);
  const caveats = ['Chart answer; bb loss is a rough estimate.'];
  if (!opening && !facts.verified) caveats.push('BB defence ranges are unverified.');
  return {
    headline: `${capital(verb(s.best.id))} with ${s.hand} ${opening ? 'from' : 'against'} ${nameOf(s.opener)}`,
    why: { title: `Why ${verb(s.best.id)}?`, text: opening ? whyOpening(s) : whyDefending(s) },
    other: s.accepted.includes(rival.id)
      ? {
          title: `${capital(doing(verb(rival.id)))} is fine too`,
          text: opening ? `${s.hand} sits right at the edge of the range, so opening and folding earn almost the same.` : 'The chart uses both plays with this hand, and they earn almost the same.',
        }
      : { title: `Why not ${verb(rival.id)}?`, text: opening ? whyNotOpening(s, rival.id, cost) : whyNotDefending(s, rival.id, cost) },
    takeaway: opening ? openingLesson(s) : defendingLesson(s.best.id),
    detail: numbers(s, result, opening),
    caveats,
  };
}
