import { rngFromString, shuffle } from '../core/rng';
import { handClassOf } from '../core/hands';
import type { RfiSeat } from '../core/rangedata';
import { villainOf } from '../strategy/game';
import { actionWord, openWidth } from '../strategy/preflop';
import type { ActionId, HandGroup, Spot, StrategyResult } from '../strategy/types';
import type { GuidedQuestion } from './types';

/*
 * Guided mode: 2-3 quick reasoning questions before acting, answered from the same StrategyResult
 * that grades the decision, so the hints can never disagree with the answer.
 */

/** What the hero's hand wants at the node. The postflop model may set facts.handPlan directly. */
export type HandPlan = 'value' | 'protection' | 'bluff' | 'bluff_catch' | 'draw' | 'give_up';
export const HAND_PLAN_LABELS: Record<HandPlan, string> = {
  value: 'Value: get called by worse',
  protection: 'Protection: deny equity to overcards and draws',
  bluff: 'Bluff: make better hands fold',
  bluff_catch: 'Bluff-catch: get to showdown cheaply',
  draw: 'Draw: see the next card at a good price',
  give_up: 'Give up: no profitable way to continue',
};

const pct = (x: number): number => Math.round(x * 100);
const RANGE_EVEN = 0.04; // range equity difference below this is "about even"
const NUT_EVEN_RATIO = 1.25; // nut share ratio below this is "about even"

export function guidedQuestions(result: StrategyResult, spot: Spot): GuidedQuestion[] {
  return result.node === 'pf_rfi' || result.node === 'pf_bb_vs_open' ? preflopQuestions(result, spot) : postflopQuestions(result, spot);
}

// ---------------------------------------------------------------------------------------------
// Preflop

function preflopQuestions(result: StrategyResult, spot: Spot): GuidedQuestion[] {
  const hand = (result.facts.hand as string) ?? handClassOf(spot.heroCards[0], spot.heroCards[1]);
  const accepted = (result.facts.accepted as ActionId[]) ?? [result.bestId];
  const out: GuidedQuestion[] = [];
  if (result.node === 'pf_rfi') {
    const seat = spot.hero;
    const width = openWidth(seat as RfiSeat);
    const correct = accepted.length > 1 ? 'edge' : result.bestId === 'raise:open' ? 'yes' : 'no';
    const edge = result.facts.edge as { family: string; lowest: string } | undefined;
    const familyLine = edge ? (edge.lowest ? ` ${seat} opens ${edge.family} down to ${edge.lowest}.` : ` ${seat} opens none of the ${edge.family}.`) : '';
    out.push({
      id: 'in_range',
      prompt: `Is ${hand} in your opening range from ${seat}?`,
      options: [
        { id: 'yes', label: 'Yes, a clear open' },
        { id: 'edge', label: 'On the edge: either is fine' },
        { id: 'no', label: 'No, fold it' },
      ],
      correctId: correct,
      explain:
        (correct === 'yes' ? `Yes: ${hand} is inside the range.` : correct === 'no' ? `No: ${hand} is outside the range.` : `${hand} is right on the edge of the range.`) +
        familyLine,
    });
    const w = pct(width);
    const rng = rngFromString(spot.id);
    // Vary the numerical rank as well as the screen position of the right answer.
    const alternatives = shuffle(rng, [0.4, 0.65, 1.4, 1.8].map(f => Math.min(95, Math.round(w * f))));
    const choices = [alternatives[0], w, alternatives[1]];
    out.push({
      id: 'range_width',
      prompt: `Roughly how wide is the ${seat} opening range at ${spot.depth}bb?`,
      options: shuffle(rng, choices.map((c, i) => ({ id: ['alternative1', 'right', 'alternative2'][i], label: `About ${c}% of hands` }))),
      correctId: 'right',
      explain: `${seat} opens about ${w}% of hands. Every seat further back opens wider, because fewer players are left to wake up with a strong hand.`,
    });
    return out;
  }
  const total = Math.round((spot.pot + spot.toCall) * 100) / 100;
  const potOdds = result.facts.potOdds ?? spot.toCall / total;
  const po = Math.round(potOdds * 1000) / 10;
  const opts = [20, 30, 40];
  const nearest = opts.reduce((a, b) => (Math.abs(b - po) < Math.abs(a - po) ? b : a));
  out.push({
    id: 'price',
    prompt: 'What price is the BB getting?',
    options: opts.map((o) => ({ id: `p${o}`, label: `Needs about ${o}% equity` })),
    correctId: `p${nearest}`,
    explain: `You call ${spot.toCall}bb to win a ${total}bb pot: ${spot.toCall} / ${total} = ${po}%. The ante and the blind you already posted make the price very good.`,
  });
  const kind = (id: ActionId) => (id === 'fold' ? 'fold' : id === 'call' ? 'call' : 'reraise');
  const correct = kind(result.bestId);
  const alsoOk = accepted.filter((a) => kind(a) !== correct).map((a) => actionWord(a));
  const heroEq = pct((result.facts.heroEquity as number) ?? 0);
  out.push({
    id: 'call_or_reraise',
    prompt: `Is ${hand} better as a call or a 3-bet/jam against ${spot.opener}?`,
    options: [
      { id: 'fold', label: 'Neither: fold' },
      { id: 'call', label: 'Call' },
      { id: 'reraise', label: '3-bet or jam' },
    ],
    correctId: correct,
    explain:
      (correct === 'fold'
        ? `Fold: with ${heroEq}% equity out of position, ${hand} doesn't realise enough to call.`
        : correct === 'call'
          ? `Call: ${hand} has ${heroEq}% equity against the ${spot.opener} range, enough to defend, but it doesn't want all the chips in now.`
          : `${actionWord(result.bestId) === 'jam' ? 'Jam' : '3-bet'}: at ${spot.depth}bb a re-raise commits you, and ${hand} is strong enough (or blocks enough) to want that.`) +
      (alsoOk.length ? ` (${alsoOk.join(' or ')} is also accepted.)` : ''),
  });
  return out;
}

// ---------------------------------------------------------------------------------------------
// Postflop

function postflopQuestions(result: StrategyResult, spot: Spot): GuidedQuestion[] {
  const out: GuidedQuestion[] = [];
  const f = result.facts;
  const heroIsRaiser = spot.hero === spot.opener;
  const villain = villainOf(spot);
  const side = (heroAhead: boolean) => ((heroAhead ? heroIsRaiser : !heroIsRaiser) ? 'raiser' : 'bb');
  const options = [
    { id: 'raiser', label: `${spot.opener} (the raiser)` },
    { id: 'bb', label: 'BB' },
    { id: 'even', label: 'About even' },
  ];
  const name = (id: string) => (id === 'raiser' ? spot.opener : 'the BB');
  if (f.rangeEquity) {
    const { hero, villain: vil } = f.rangeEquity;
    const diff = hero - vil;
    const correct = Math.abs(diff) < RANGE_EVEN ? 'even' : side(diff > 0);
    out.push({
      id: 'range_adv',
      prompt: 'Who has the range advantage here?',
      options,
      correctId: correct,
      explain:
        `${spot.hero}'s range has ${pct(hero)}% equity against ${villain}'s ${pct(vil)}%. ` +
        (correct === 'even' ? 'That is close to even, so neither side can bet everything.' : `${capital(name(correct))} can bet (or keep betting) more often.`),
    });
  }
  if (f.nutShare) {
    const { hero, villain: vil } = f.nutShare;
    const hi = Math.max(hero, vil);
    const lo = Math.min(hero, vil);
    const even = hi - lo < 0.02 || (lo > 0 && hi / lo < NUT_EVEN_RATIO);
    const correct = even ? 'even' : side(hero > vil);
    out.push({
      id: 'nut_adv',
      prompt: 'Who has more very strong hands (the nut advantage)?',
      options,
      correctId: correct,
      explain:
        `Very strong hands make up ${pct(hero)}% of ${spot.hero}'s range and ${pct(vil)}% of ${villain}'s. ` +
        (correct === 'even' ? 'Neither side has many more, so big bets and raises are not automatic.' : `${capital(name(correct))} can use bigger bets and raises.`),
    });
  }
  const plan = handPlan(result);
  if (plan) {
    const ids: HandPlan[] = ['value', 'protection', 'bluff', 'bluff_catch', 'draw', 'give_up'];
    const cls = (f.heroHandClass as string) ?? 'your hand';
    out.push({
      id: 'hand_wants',
      prompt: 'What does your hand want here?',
      options: ids.map((id) => ({ id, label: HAND_PLAN_LABELS[id] })),
      correctId: plan,
      // Never name the best action here: the question comes before the hero acts.
      explain: `${capital(cls)}. Its job here is ${planPhrase(HAND_PLAN_LABELS[plan])}. Pick the action that does that job best.`,
    });
  }
  return out.slice(0, 3);
}

const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

const PLANS: ReadonlySet<string> = new Set(['value', 'protection', 'bluff', 'bluff_catch', 'draw', 'give_up']);

/**
 * The hand's plan: facts.handPlan when the model provides it, otherwise inferred from the best
 * action and the hand group.
 */
export function handPlan(result: StrategyResult): HandPlan | null {
  const given = result.facts.handPlan;
  if (typeof given === 'string' && PLANS.has(given)) return given as HandPlan;
  const group = result.facts.heroHandGroup as HandGroup | undefined;
  if (!group) return null;
  const best = result.bestId;
  const aggressive = best.startsWith('bet') || best.startsWith('raise') || best === 'allin';
  if (aggressive) return group === 'value' ? 'value' : group === 'medium' ? 'protection' : 'bluff';
  if (best === 'fold') return 'give_up';
  if (best === 'call') return group === 'draw' ? 'draw' : group === 'value' ? 'value' : 'bluff_catch';
  // check
  if (group === 'value') return 'value';
  if (group === 'medium' || group === 'weak') return 'bluff_catch';
  if (group === 'draw') return 'draw';
  return 'give_up';
}

/** "Value: get called by worse" -> "value (get called by worse)". */
function planPhrase(label: string): string {
  const i = label.indexOf(':');
  return i < 0 ? label.toLowerCase() : `${label.slice(0, i).toLowerCase()} (${label.slice(i + 1).trim()})`;
}
