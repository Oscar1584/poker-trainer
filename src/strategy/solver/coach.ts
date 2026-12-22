import lessons from '../../../content/explanations/lessons.json';
import { classifyTurn } from '../../core/board';
import { type Card, RANK_WORDS, cardText, cardsText, rankOf } from '../../core/cards';
import { classifyHand, type HandClass, type MadeKind } from '../../core/handclass';
import { type Explanation, type Point, breakEven, capital, doing, often, percent, sentences } from '../explanation';
import { amount, villainOf } from '../game';
import { acceptableLoss, actionKind, gradeAction } from '../grade';
import type { ActionEval, GradeResult, Spot, StrategyResult } from '../types';
import type { CoachAction, CoachFacts, Example } from './coachfacts';

/*
 * Explanations for solver answers, written for someone learning the game. Each one answers three
 * questions: why the best play works, what the other option gets wrong, and what to remember.
 *
 * jobOf() decides what the best play is trying to do. The text, the "Remember" line and the guided
 * questions all follow from that one decision, so they always tell the same story.
 */

/** What the best play is trying to do with the hand. */
export type Job = keyof typeof lessons.postflop;

const NO_PAIR: ReadonlySet<MadeKind> = new Set(['ace_high', 'king_high', 'no_pair', 'board_plays']);

/** Everything the sentences are built from. */
interface Scene {
  spot: Spot;
  result: StrategyResult;
  facts: CoachFacts;
  hand: HandClass;
  best: ActionEval;
  /** The hero's equity, and the share of the opponent's hands behind right now. */
  equity: number;
  beatNow: number;
  /** The equity that makes a call break even if the betting stops. */
  price: number;
  /** A straight or flush draw is the main thing the hand has. */
  drawing: boolean;
  /** Nothing is left to bet after a call. */
  callIsAllIn: boolean;
  /** The card still to come: "the turn" or "the river". */
  nextCard: string;
  villain: string;
}

function sceneOf(result: StrategyResult, spot: Spot): Scene {
  const facts = result.facts.coach as CoachFacts;
  const hand = classifyHand(spot.heroCards, spot.board);
  const opponent = villainOf(spot);
  const noPair = NO_PAIR.has(hand.made);
  return {
    spot,
    result,
    facts,
    hand,
    best: result.actions.find((a) => a.id === result.bestId)!,
    equity: result.facts.heroEquity ?? 0,
    beatNow: facts.beatNow,
    price: spot.toCall / (spot.pot + spot.toCall),
    drawing: hand.outs >= (noPair ? 4 : 8) && (facts.beatNow < 0.5 || (noPair && hand.outs >= 8)),
    callIsAllIn: spot.toCall > 0 && Math.min((spot.stacks[spot.hero] ?? 0) - spot.toCall, spot.stacks[opponent] ?? 0) < 0.05,
    nextCard: spot.board.length === 3 ? 'the turn' : 'the river',
    villain: opponent === 'BB' ? 'the big blind' : opponent === 'BTN' ? 'the button' : opponent,
  };
}

function jobIn(s: Scene): Job {
  const kind = actionKind(s.best.id);
  const facing = s.spot.toCall > 0;
  if (kind === 'fold') return 'fold';
  if (kind === 'passive' && facing) {
    if (s.callIsAllIn) return 'allin';
    if (s.drawing) return 'drawCall';
    if (s.beatNow >= 0.7) return 'callAhead';
    return s.beatNow >= 0.3 ? 'bluffCatch' : 'float';
  }
  if (kind === 'passive') {
    if (s.drawing) return 'freeCard';
    if (s.beatNow >= 0.85 && s.equity >= 0.8) return 'trap';
    return s.beatNow < 0.35 && s.equity < 0.4 ? 'giveUp' : 'showdown';
  }
  const reply = replyTo(s, s.best);
  const called = reply.eqCont ?? s.equity;
  if (called >= 0.5 && !s.drawing) return facing ? 'raiseValue' : called >= 0.6 ? 'value' : 'thin';
  if (s.drawing) return facing ? 'raiseDraw' : 'semiBluff';
  if (reply.worseFold && s.beatNow >= 0.4) return facing ? 'raiseProtect' : 'protection';
  return facing ? 'raiseBluff' : 'bluff';
}

/** The job of the best play (used by the guided questions too). */
export const jobOf = (result: StrategyResult, spot: Spot): Job => jobIn(sceneOf(result, spot));

const replyTo = (s: Scene, a: ActionEval): CoachAction => s.facts.actions[a.id] ?? { fold: 0 };

// ---------------------------------------------------------------------------------------------
// Words

const handText = (hand: readonly Card[]): string => cardsText([...hand].sort((a, b) => b - a), '');

/** Each made hand as a name and with its article ("a set", "top pair"). */
const MADE_WORDS: Record<MadeKind, [name: string, phrase: string]> = {
  straight_flush: ['straight flush', 'a straight flush'],
  quads: ['four of a kind', 'four of a kind'],
  full_house: ['full house', 'a full house'],
  flush: ['flush', 'a flush'],
  straight: ['straight', 'a straight'],
  set: ['set', 'a set'],
  trips: ['three of a kind', 'three of a kind'],
  two_pair: ['two pair', 'two pair'],
  overpair: ['overpair', 'an overpair'],
  top_pair: ['top pair', 'top pair'],
  pocket_pair_below_top: ['pocket pair', 'a pocket pair'],
  second_pair: ['second pair', 'second pair'],
  bottom_pair: ['low pair', 'a low pair'],
  underpair: ['small pocket pair', 'a small pocket pair'],
  ace_high: ['ace high', 'ace high'],
  king_high: ['king high', 'king high'],
  no_pair: ['hand', 'no pair'],
  board_plays: ['hand', 'only the board'],
};

/** What a straight or flush draw is drawing to. */
function drawTarget({ draws }: HandClass): 'straight or flush' | 'flush' | 'straight' {
  const flush = draws.includes('flush_draw') || draws.includes('nut_flush_draw');
  const straight = draws.includes('oesd') || draws.includes('double_gutshot') || draws.includes('gutshot');
  return flush && straight ? 'straight or flush' : flush ? 'flush' : 'straight';
}

/** "9 cards make your flush" */
const outsText = (s: Scene): string => `${s.hand.outs} cards make your ${drawTarget(s.hand)}`;

/** The hero's equity, for a sentence. */
const equityText = (s: Scene): string => `about ${percent(s.equity)}%`;

/** The pot odds, worked out. */
const priceSum = ({ spot }: Scene): string => breakEven(spot.toCall, spot.pot);

/** The hero's hand in a sentence: "your top pair", "your flush draw". */
const heroHand = (s: Scene): string =>
  NO_PAIR.has(s.hand.made) && s.drawing ? `your ${drawTarget(s.hand)} draw` : `your ${MADE_WORDS[s.hand.made][0]}`;

/** An opponent hand and what it is: "K♥T♥ (top pair)". `side` settles hands of the hero's own kind. */
function example(s: Scene, cards: Example | undefined, side: 'better' | 'worse'): string | undefined {
  if (!cards) return;
  const hand = classifyHand(cards, s.spot.board);
  const [name, phrase] = MADE_WORDS[hand.made];
  let what = phrase;
  if (NO_PAIR.has(hand.made)) {
    if (hand.outs >= 4) what = `a ${drawTarget(hand)} draw`;
    else if (hand.made === 'no_pair') what = `${RANK_WORDS[Math.max(...cards.map(rankOf))]} high`;
  } else if (hand.made === s.hand.made) {
    what = hand.made === 'top_pair' ? `top pair, ${side} kicker` : hand.made === 'two_pair' || hand.made === 'trips' ? `${side} ${name}` : `a ${side} ${name}`;
  }
  return `${handText(cards)} (${what})`;
}

const sizeOf = (a: ActionEval): string => a.label.match(/\d+%/)?.[0] ?? a.label;

/** An option as a verb: "bet 33%", "go all-in". */
function verb(a: ActionEval): string {
  if (a.id === 'allin') return 'go all-in';
  return a.action.kind === 'bet' ? `bet ${sizeOf(a)}` : a.action.kind;
}

/** The option as a thing: "an all-in", "a raise", "a bet". */
const move = (s: Scene, a: ActionEval): string => (a.id === 'allin' ? 'an all-in' : s.spot.toCall > 0 ? 'a raise' : 'a bet');

/** A turn card that completed straights or flushes the hero loses to. */
function scareCard(s: Scene): string | undefined {
  if (s.spot.board.length !== 4 || !s.facts.ahead) return undefined;
  const { made } = classifyHand(s.facts.ahead, s.spot.board);
  const { tags } = classifyTurn(s.spot.board.slice(0, 3), s.spot.board[3]);
  if ((made === 'flush' && tags.includes('flush_completes')) || (made === 'straight' && tags.includes('straight_completes')))
    return `The ${cardText(s.spot.board[3])} made that possible, so be careful.`;
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// Why the best play works

function whyBest(s: Scene, job: Job): string {
  const { villain, facts, nextCard } = s;
  const reply = replyTo(s, s.best);
  const behind = example(s, facts.behind, 'worse');
  const ahead = example(s, facts.ahead, 'better');
  const inPosition = s.spot.hero === s.spot.opener;

  switch (job) {
    case 'fold':
      return sentences(
        s.beatNow < 0.5
          ? `${capital(villain)} is usually ahead here${ahead ? `, with hands like ${ahead}` : ''}.`
          : `${capital(heroHand(s))} beats the bluffs, but loses to too many of the hands that bet for real${ahead ? `, like ${ahead}` : ''}.`,
        scareCard(s),
        s.drawing ? `Only ${outsText(s)}, so you usually miss and have paid for nothing.` : s.equity < s.price ? 'Few cards can turn that around.' : 'You win sometimes, but you would have to pay more bets to get there.',
      );
    case 'allin': {
      return sentences(
        'This call puts all the chips in, so your equity counts in full: no later bet can push you out.',
        `You need ${priceSum(s)} and have ${equityText(s)}.`,
        s.drawing ? `${outsText(s)}.` : behind && `You beat hands like ${behind}.`,
      );
    }
    case 'callAhead':
      return `You are usually ahead${behind ? `, against hands like ${behind}` : ''}. Calling keeps those hands in and lets ${villain} keep betting them.`;
    case 'bluffCatch':
      return sentences(
        `${capital(heroHand(s))} is in the middle${behind && ahead ? `: it beats hands like ${behind} but loses to ${ahead}` : ''}.`,
        scareCard(s),
        'Calling wins against the weaker hands without building a big pot against the stronger ones.',
      );
    case 'drawCall': {
      const highCards = s.hand.outs < 8 && s.hand.draws.includes('overcards') ? ', and pairing a high card can help too' : '';
      const hit = s.hand.outs / (50 - s.spot.board.length);
      return sentences(
        `${s.beatNow < 0.5 ? 'You are probably behind now, but' : 'You have no pair yet, but'} ${outsText(s)}${highCards}.`,
        `That is about ${percent(hit)}% on ${nextCard}, and the price asks for ${priceSum(s)}.`,
        hit >= s.price ? 'The draw alone pays for the call.'
          : s.equity > 2 * hit + 0.05 ? 'The rest comes from implied odds and from the times you win without hitting.'
          : 'Implied odds make up the rest: you can still win more chips when you hit.',
      );
    }
    case 'float':
      return sentences(
        `You are usually behind for now, but the price is good enough to see ${nextCard}.`,
        s.hand.draws.includes('overcards') ? 'Pairing one of your high cards would often put you ahead.'
          : s.hand.draws.some((d) => d.startsWith('backdoor')) ? 'The right card gives you a real draw.'
          : 'You can still improve, or win the pot later if they stop betting.',
        'If nothing good comes, you can fold then.',
      );
    case 'value':
    case 'raiseValue': {
      const payer = example(s, reply.worseCall, 'worse');
      return sentences(
        payer ? `Worse hands will pay you: ${villain} can call with hands like ${payer}.` : 'You are far enough ahead to bet for value.',
        reply.eqCont !== undefined && `Against everything that stays in you have about ${percent(reply.eqCont)}% equity, so you want a bigger pot.`,
      );
    }
    case 'thin': {
      const payer = example(s, reply.worseCall, 'worse');
      const rival = example(s, reply.betterContinue, 'better');
      return sentences(
        payer ? `Enough worse hands can call, like ${payer}.` : 'You are a little ahead of the hands that call.',
        rival && `Some better hands call too, like ${rival}.`,
        reply.eqCont !== undefined && `Against all of them together you still have about ${percent(reply.eqCont)}% equity.`,
      );
    }
    case 'protection':
    case 'raiseProtect': {
      const chaser = example(s, reply.worseFold, 'worse');
      return sentences(
        s.beatNow >= 0.5 ? 'You are probably ahead, but you are easy to overtake.' : 'You are ahead of many weak hands, but only just.',
        `Hands like ${chaser} can still improve and beat you.`,
        `${capital(move(s, s.best))} makes them fold or pay for that chance.`,
      );
    }
    case 'semiBluff':
    case 'raiseDraw': {
      const target = example(s, reply.betterFold, 'better');
      return `You have fold equity and outs. ${target ? `Better hands like ${target} can fold now` : `${capital(villain)} can fold now`}, and if they don't, ${outsText(s)}.`;
    }
    case 'bluff':
    case 'raiseBluff': {
      const target = example(s, reply.betterFold, 'better');
      const called = reply.eqCont ?? 0;
      return sentences(
        `${capital(heroHand(s))} won't win often by itself.`,
        target && `${capital(move(s, s.best))} can make better hands fold, like ${target}.`,
        bluffMaths(s, s.best, true) ?? (called >= 0.1 && `When they stay in you still have about ${percent(called)}% equity, so it needs fewer folds than a pure bluff.`),
      );
    }
    case 'giveUp':
      return sentences(
        ahead ? `Hands like ${ahead} already beat you, and they won't fold often enough to make a bet pay.` : 'You have little to gain from a bet.',
        scareCard(s),
        inPosition ? `Checking costs nothing and shows you ${nextCard} for free.` : 'Checking costs nothing, and you can still fold to a bet.',
      );
    case 'showdown':
      return sentences(
        `${capital(heroHand(s))} can win without a bet${behind && ahead ? `. It beats hands like ${behind}, but doesn't want a big pot against ${ahead}` : ''}.`,
        scareCard(s),
        `Checking keeps the pot small and gives weaker hands a chance to bluff${inPosition ? ' later' : ''}.`,
      );
    case 'trap':
      return `You are so far ahead that few cards can hurt you. Checking lets weaker hands${behind ? ` like ${behind}` : ''} catch something or try a bluff, and then you win more.`;
    case 'freeCard':
      return inPosition
        ? `Checking shows you ${nextCard} for free, and ${outsText(s)}. You can put chips in when you hit.`
        : `${outsText(s)}, but you have little until one comes. Checking keeps the pot small, and you may see ${nextCard} for free.`;
  }
}

/** Chips the hero already put in on this street. */
function alreadyIn({ spot }: Scene): number {
  const street = spot.board.length === 3 ? 'flop' : 'turn';
  return spot.history.reduce((chips, h) => (h.street === street && h.seat === spot.hero ? (h.action.to ?? chips) : chips), 0);
}

/** How often a pure bluff works and has to work, when that supports the point being made. */
function bluffMaths(s: Scene, a: ActionEval, works: boolean): string | undefined {
  const risk = a.action.to! - alreadyIn(s);
  const { fold } = replyTo(s, a);
  if (works !== fold > risk / (s.spot.pot + risk)) return;
  return `Risking ${amount(risk)}bb to win ${amount(s.spot.pot)}bb has to work ${breakEven(risk, s.spot.pot)} of the time, and they fold ${works ? '' : 'only '}about ${percent(fold)}%.`;
}

// ---------------------------------------------------------------------------------------------
// What the other option gets wrong

function whyNot(s: Scene, job: Job, a: ActionEval): string {
  const kind = actionKind(a.id);
  if (kind === 'fold') return notFolding(s, job);
  if (kind === actionKind(s.best.id)) return otherSize(s, job, a);
  if (kind === 'aggressive') return notBetting(s, job, a);
  return s.spot.toCall > 0 ? notCalling(s, job) : notChecking(s, job);
}

function notFolding(s: Scene, job: Job): string {
  if (job === 'allin') return `Folding gives up a pot of ${amount(s.spot.pot)}bb that you win often enough to pay for the call.`;
  if (s.equity >= Math.max(0.6, s.price)) return `You have ${equityText(s)} equity and the price asks for only ${percent(s.price)}%. Folding gives up ${amount(s.best.ev)}bb of EV.`;
  if (job === 'drawCall' && s.equity >= s.price)
    return `Counting everything that can still help, you have ${equityText(s)} equity, more than the price asks for. Folding gives up ${amount(s.best.ev)}bb of EV.`;
  const sum = `Calling ${amount(s.spot.toCall)}bb to win ${amount(s.spot.pot)}bb needs ${priceSum(s)} equity, and you have ${equityText(s)}.`;
  if (s.equity >= s.price) return `${sum} You don't have to be ahead, only good enough for the price.`;
  return `${sum} What tips it is ${job === 'raiseDraw' || job === 'raiseBluff' ? 'the fold equity of a raise' : 'your implied odds: the extra chips you win when you improve'}.`;
}

function notCalling(s: Scene, job: Job): string {
  switch (job) {
    case 'fold': {
      if (s.equity < s.price) return `Calling ${amount(s.spot.toCall)}bb to win ${amount(s.spot.pot)}bb needs ${priceSum(s)} equity. You have only ${equityText(s)}.`;
      if (s.callIsAllIn) return `It is very close: you need ${priceSum(s)} and have ${equityText(s)}.`;
      return `The pot odds look fine: you need ${priceSum(s)} and have ${equityText(s)} equity. But you won't realise all of it. Another bet is likely, and then you usually have to fold.`;
    }
    case 'raiseValue':
      return `Calling is safe, but it wins less. ${capital(s.villain)} may stop betting, or a bad card may scare them off before you get paid.`;
    case 'raiseProtect':
      return `Calling lets those hands see ${s.nextCard} cheaply, and some of them will pass you.`;
    case 'raiseDraw':
      return 'Calling leaves you one way to win: hitting your draw. Raising adds fold equity.';
    default:
      return 'Calling keeps you in a pot that you rarely win without a bluff later.';
  }
}

function notChecking(s: Scene, job: Job): string {
  switch (job) {
    case 'value':
    case 'thin':
      return `A check lets ${s.villain} see ${s.nextCard} without paying. You miss a bet from the hands you beat, and the next card may scare them off.`;
    case 'protection':
      return `A check gives those hands ${s.nextCard} for free, and some of them will pass you.`;
    case 'semiBluff':
      return 'A check mostly wins when your draw comes in. You give up your fold equity.';
    default:
      return 'A check mostly gives up. You would need a lucky card or a later bluff to win a pot you can often take now.';
  }
}

function notBetting(s: Scene, job: Job, a: ActionEval): string {
  const reply = replyTo(s, a);
  const act = move(s, a);
  const stays = example(s, reply.betterContinue, 'better');
  const leaves = example(s, reply.worseFold, 'worse');
  const called = reply.eqCont ?? s.equity;

  if (s.drawing && job !== 'fold') {
    if (a.id === 'allin') return `An all-in risks everything before you hit, and when they call you win only ${often(called)}. The cheaper way lets you see if your card comes.`;
    return `They can answer ${act} with a bigger one. Then you either pay a lot more to chase, or fold a draw that could have won.`;
  }
  if (job === 'fold' || job === 'giveUp' || job === 'float')
    return sentences(
      `${capital(act)} here is a bluff, so better hands have to fold.`,
      bluffMaths(s, a, false),
      stays ? `Hands like ${stays} stay in.` : `When they stay, you win only ${often(called)}.`,
    );
  if (job === 'trap' || (called >= 0.5 && leaves))
    return `You would still be in good shape, but ${act} chases away hands that could pay you later${leaves ? `, like ${leaves}` : ''}.`;
  if (stays && leaves) return `The wrong hands react. Weaker ones like ${leaves} fold, and better ones like ${stays} stay. You win a small pot or lose a big one.`;
  return sentences(`${capital(act)} builds a big pot, and when they stay you win only ${often(called)}.`, stays && `They still have hands like ${stays}.`);
}

const isForValue = (job: Job): boolean => job === 'value' || job === 'thin' || job === 'raiseValue';

/** Why a bigger bluff is worse, when it needs more extra folds than it gets. */
function biggerBluff(s: Scene, a: ActionEval): string | undefined {
  const needs = (x: ActionEval): number => {
    const risk = x.action.to! - alreadyIn(s);
    return risk / (s.spot.pot + risk);
  };
  const folds = (x: ActionEval): number => replyTo(s, x).fold;
  if (needs(a) - needs(s.best) <= folds(a) - folds(s.best)) return;
  return `Right idea, but too big. It has to work ${percent(needs(a))}% of the time instead of ${percent(needs(s.best))}%, and they fold ${percent(folds(a))}% instead of ${percent(folds(s.best))}%.`;
}

/** The right idea with the wrong amount. */
function otherSize(s: Scene, job: Job, a: ActionEval): string {
  const forValue = isForValue(job);
  const mine = replyTo(s, a);
  const best = replyTo(s, s.best);
  const extraFolds = Math.abs(mine.fold - best.fold);
  if (a.action.to! > s.best.action.to!) {
    const maths = (job === 'bluff' || job === 'raiseBluff') && biggerBluff(s, a);
    if (maths) return maths;
    const more = `It risks ${amount(a.action.to! - s.best.action.to!)}bb more`;
    if (forValue) {
      const lost = extraFolds >= 0.05 && example(s, mine.worseFold, 'worse');
      return sentences('Right idea, but too big.', lost && `More of the hands you beat fold, like ${lost}.`, `When they still call, you win ${often(mine.eqCont ?? s.equity)}.`);
    }
    return `Right idea, but too big. ${more}, ${extraFolds < 0.08 ? 'and hardly any extra hands fold' : 'and that costs you every time a better hand stays'}.`;
  }
  if (forValue)
    return extraFolds < 0.15
      ? 'Right idea, but too small. Most hands that call this would call the bigger size too, so you win less from them.'
      : 'Right idea, but too small. A few more hands call, but you win less from the ones that would pay more.';
  return sentences(
    'Right idea, but too small. It is easy to call.',
    extraFolds >= 0.05 && best.fold > mine.fold && `They fold ${percent(mine.fold)}% of the time instead of ${percent(best.fold)}%.`,
  );
}

/** A choice that costs little or nothing: what it gains and what it gives up. */
function alsoFine(s: Scene, job: Job, a: ActionEval): string {
  const close = s.best.ev - a.ev <= acceptableLoss(s.spot.pot);
  const verdict = !close ? 'The solver uses both plays with this hand.' : a.freq >= 0.25 ? 'Both plays earn almost the same.' : 'It costs very little here.';
  return `${verdict} ${tradeOff(s, job, a)}`;
}

function tradeOff(s: Scene, job: Job, a: ActionEval): string {
  const kind = actionKind(a.id);
  const best = actionKind(s.best.id);
  if (kind === best) {
    const bigger = a.action.to! > s.best.action.to!;
    if (isForValue(job)) return bigger ? 'The bigger size wins more from each call, but gets fewer of them.' : 'The smaller size gets more calls, but wins less from each one.';
    return bigger ? 'The bigger size makes more hands fold, but costs more when they stay.' : 'The smaller size risks less, but is easier to call.';
  }
  if (kind === 'aggressive')
    return s.beatNow >= 0.7
      ? 'It builds the pot now, but may chase away hands that would keep paying you.'
      : 'It can win the pot at once, but makes the pot bigger when better hands stay.';
  if (kind === 'fold' || best === 'fold') {
    const odds = `A call needs ${priceSum(s)} equity and you have ${equityText(s)}`;
    return s.equity - s.price >= 0.08 && !s.callIsAllIn ? `${odds}, but later bets stop you from realising all of it.` : `${odds}, so it is close.`;
  }
  if (s.spot.toCall > 0) return s.beatNow < 0.5 ? 'Calling risks less, but you usually have to improve to win.' : 'Calling keeps weaker hands in, but lets them see another card.';
  return s.beatNow < 0.5 ? 'Checking risks nothing, but gives up the chance to win the pot now.' : 'Checking keeps the pot small, but gives a free card.';
}

/** The option worth comparing when the player already found the best play: the closest one of another kind. */
function closestRival(s: Scene): ActionEval | undefined {
  const others = s.result.actions.filter((a) => a !== s.best);
  return others.find((a) => actionKind(a.id) !== actionKind(s.best.id)) ?? others[0];
}

/** The idea to remember: about the habit behind a mistake when there is one, otherwise about the best play. */
function lessonFor(s: Scene, job: Job, chosen: ActionEval, mistake: boolean): string {
  const kind = actionKind(chosen.id);
  const { postflop, mistakes } = lessons;
  if (!mistake) return postflop[job];
  if (kind === actionKind(s.best.id)) return chosen.action.to! > s.best.action.to! ? mistakes.bigSize : mistakes.smallSize;
  // The lesson about the price is for hands that usually lose; a hand that usually wins has its own.
  if (kind === 'fold' && s.equity >= s.price && s.equity < 0.5) return mistakes.foldedWinner;
  if (kind === 'passive' && job === 'fold' && s.equity < s.price) return mistakes.calledBehind;
  if (kind === 'aggressive' && s.spot.toCall > 0 && !s.drawing) return mistakes.raisedWrong;
  return postflop[job];
}

// ---------------------------------------------------------------------------------------------
// The rest of the panel

/** Exact numbers, for players who want them. */
function numbers(s: Scene): string[] {
  const { spot, facts, result, villain } = s;
  const out = [
    spot.toCall > 0
      ? `Calling costs ${amount(spot.toCall)}bb for a final pot of ${amount(spot.pot + spot.toCall)}bb, so you need ${percent(s.price)}% equity. You have ${percent(s.equity)}%.`
      : `You have ${percent(s.equity)}% equity against all the hands ${villain} can hold.`,
  ];
  for (const a of result.actions) {
    const reply = facts.actions[a.id];
    if (reply?.eqCont !== undefined) out.push(`${a.label}: ${percent(reply.fold)}% of hands fold, and you have ${percent(reply.eqCont)}% equity against the rest.`);
  }
  const groups = facts.villainRange.filter((b) => b.share >= 0.05).slice(0, 5);
  if (groups.length) out.push(`What ${villain} has most often: ${groups.map((b) => `${b.name} (${percent(b.share)}%)`).join(', ')}.`);
  return out;
}

function oneCardChange(s: Scene): Explanation['comparison'] {
  const swap = s.facts.comparison;
  const play = swap && s.result.actions.find((a) => a.id === swap.action);
  if (!swap || !play) return;
  const change = swap.equity - s.equity;
  const bolder = actionKind(play.id) === 'aggressive' && actionKind(s.best.id) !== 'aggressive';
  let reason = `you win ${change > 0 ? 'more' : 'less'} often: ${percent(swap.equity)}% instead of ${percent(s.equity)}%`;
  if (Math.abs(change) < 0.05) reason = 'you win about as often, so this is a close decision';
  else if (change < 0 && bolder) reason += '. That makes it better as a bluff, because it gains more when they fold';
  return { question: `Same spot, but you hold ${handText(swap.cards)}. What now?`, answer: `${capital(verb(play))}. With ${swap.hand}, ${reason}.` };
}

/** Explanation for a graded solver answer. */
export function explainPostflop(result: StrategyResult, grade: GradeResult, spot: Spot): Explanation {
  const s = sceneOf(result, spot);
  const job = jobIn(s);
  const chosen = result.actions.find((a) => a.id === grade.chosen)!;
  const rival = grade.grade === 'best' ? closestRival(s) : chosen;
  let other: Point | undefined;
  if (rival) {
    other = gradeAction(result, rival.id, spot.pot).grade === 'mistake'
      ? { title: `Why not ${verb(rival)}?`, text: whyNot(s, job, rival) }
      : { title: `${capital(doing(verb(rival)))} is fine too`, text: alsoFine(s, job, rival) };
  }
  return {
    headline: `${capital(verb(s.best))} with ${handText(spot.heroCards)} · ${s.hand.label}`,
    why: { title: `Why ${verb(s.best)}?`, text: whyBest(s, job) },
    other,
    takeaway: lessonFor(s, job, chosen, grade.grade === 'mistake'),
    comparison: oneCardChange(s),
    detail: numbers(s),
    caveats: result.confidence === 'uncertain' ? ['Players rarely get here this way, so learn the idea and not the exact numbers.'] : [],
  };
}
