import { classifyTurn, flopFeatures, popcount13, rankMaskOf, STRAIGHT_WINDOWS } from '../../core/board';
import { type Card, RANKS, SUIT_NAMES, SUIT_SYMBOLS, rankOf, suitOf } from '../../core/cards';
import { classifyHand, type HandClass } from '../../core/handclass';
import rules from '../../../content/explanations/coach.json';
import { actionKind, gradeAction, GRADE_RULES, kindFreq } from '../grade';
import type { Explanation } from '../explanation';
import type { Bucket, CoachAction, CoachFacts } from '../solver/coachfacts';
import type { ActionEval, GradeResult, Spot, StrategyResult } from '../types';

type Lesson = { why: string; rule: keyof typeof rules };
const pct = (x: number) => Math.round(x * 100);
const bb = (x: number) => x.toFixed(2);
const size = (a: ActionEval) => a.label.match(/\d+%/)?.[0] ?? a.label;
const cards = (hand: readonly Card[]) => [...hand].sort((a, b) => b - a)
  .map(c => RANKS[rankOf(c)] + SUIT_SYMBOLS[suitOf(c)]).join('');
const rankWords = 'two three four five six seven eight nine ten jack queen king ace'.split(' ');
const rank = (r: number) => (r === 6 || r === 12 ? 'an ' : 'a ') + rankWords[r];
function group(name: string) {
  if (name === 'hands with nothing') return 'unpaired hands without a straight or flush draw';
  if (/^[2-9TJQKA]x$/.test(name)) return 'hands with ' + rank(RANKS.indexOf(name[0]));
  return name;
}

function boardLesson(spot: Spot, hand: HandClass): string {
  const { board } = spot;
  const flop = board.slice(0, 3);
  const f = flopFeatures(flop);
  const top = rank(f.highCard);
  const flushSuit = SUIT_NAMES.findIndex((_, i) => flop.filter(c => suitOf(c) === i).length === 2);
  const straight = (on: Card[], newRank?: number) => {
    const mask = rankMaskOf(on);
    const run = STRAIGHT_WINDOWS.find(w => popcount13(mask & w) === 3 && (newRank === undefined || (w & (1 << newRank))));
    return run ? [...RANKS].filter((_, i) => (run & ~mask) & (1 << i)).reverse().join('') : '';
  };
  const pair = f.ranks[1];
  if (board.length === 3) {
    if (f.trips) return 'There is only one card left of this rank. Every pocket pair already has a full house.';
    if (f.suitPattern === 'monotone') return 'Two cards of this suit make a flush. One gives a draw, so the rank of that card matters.';
    if (f.paired) return `Only two cards can match the paired rank. A hand with ${rank(pair)} has at least trips.`;
    if (f.straightsPossible) return `${straight(flop)} already makes a straight. A lone pair faces both made hands and draws.`;
    if (flushSuit >= 0) return `Two ${SUIT_NAMES[flushSuit]} in hand give a flush draw. A third on the board could change who wants to put money in.`;
    if (f.texture === 'dynamic') return 'A rainbow flop rules out a direct flush draw, but the connected ranks give straight draws a reason to stay.';
    return f.highCard >= 11
      ? `With ${top} on top and no flush draw, many missed hands need two good cards to catch up.`
      : 'There is no flush draw or made straight yet. Overcards can still knock top pair down to second pair.';
  }

  const turn = board[3];
  const t = rankOf(turn);
  const card = cards([turn]);
  const { tags } = classifyTurn(flop, turn);
  if (tags.includes('four_flush')) return `The ${card} puts four ${SUIT_NAMES[suitOf(turn)]} on board. One more in either hand makes a flush, so even a straight can lose.`;
  if (tags.includes('flush_completes')) return `The ${card} completes flushes for hands with two ${SUIT_NAMES[suitOf(turn)]}. A single one still needs help on the river.`;
  if (tags.includes('board_pair')) return `The ${card} pairs the board. Check for trips, full houses and quads before building a bigger pot.`;
  const miss = flushSuit >= 0 ? `The ${card} misses the ${SUIT_NAMES[flushSuit].slice(0,-1)} draw. ` : '';
  if (f.paired) {
    const boat = [pair, t].sort((a, b) => b - a).map(r => RANKS[r]).join('');
    const trips = hand.made === 'trips';
    return miss + `${miss ? 'It' : 'The ' + card} gives ${boat} a full house.` +
      (trips ? ` A lone ${rankWords[t]} still loses to your trips.` : ` Hands with ${rank(t)} can also pick up two pair.`);
  }
  if (tags.includes('four_straight')) return `The ${card} puts four ranks in a straight sequence. One hole card can now make a straight.`;
  if (tags.includes('straight_completes')) return `The ${card} gives ${straight(board, t)} a straight. Reconsider how much a single pair can win.`;
  if (tags.includes('overcard')) return `The ${card} knocks the old top pair down to second pair. Hands with ${rank(t)} can now bet for value.`;
  if (flop.filter(c => suitOf(c) === suitOf(turn)).length === 1)
    return `The ${card} brings a second card in ${SUIT_NAMES[suitOf(turn)]}. Two of that suit in hand now give a river flush draw.`;
  if (f.trips) return `The ${card} gives anyone holding ${rank(t)} a full house.`;
  return miss + `${miss ? 'It' : 'The ' + card} sits below the top card and completes no new straight. Watch for two pair or a set with ${rank(t)}.`;
}

function lineLesson(spot: Spot): string {
  const turn = spot.board.length === 4;
  const flop = spot.history.filter(h => h.street === 'flop');
  const current = turn ? spot.history.filter(h => h.street === 'turn') : flop;
  const [first, bet, response, shove] = current;
  if (shove?.action.kind === 'allin')
    return `${shove.seat} shoved over your check-raise. The chips you already put in belong to the pot. Only count what you still have to call.`;
  if (first?.action.kind === 'check' && bet?.action.kind === 'bet' &&
      (response?.action.kind === 'raise' || response?.action.kind === 'allin'))
    return `${response.seat} check-raised your ${bb(bet.action.to!)}bb bet to ${bb(response.action.to!)}bb. Which strong hands and draws would take that risk?`;
  if (!turn) return '';
  if (flop.length === 2 && flop.every(h => h.action.kind === 'check'))
    return 'The flop checked through. Even hands that missed got here for free. A check can also hide a strong hand.';
  const wager = flop[1]?.action;
  if (wager?.kind !== 'bet' || flop[2]?.action.kind !== 'call') return '';
  if (spot.hero === 'BB')
    return `You called ${spot.opener}'s ${bb(wager.to!)}bb flop bet.` + (bet?.action.kind === 'bet' ? ' Now they are betting again.' : '');
  const clue = wager.size === 'small' ? 'At that price even weak pairs can stay in.' : 'That price makes it harder for weak draws to continue.';
  return `BB called your ${bb(wager.to!)}bb flop bet. ${clue}`;
}

// Compare actual compositions after the identical line. A bet size alone cannot identify a hand.
function facingSize(spot: Spot, c: CoachFacts | undefined, villain: string, more: string[]): string {
  const last = spot.history[spot.history.length - 1]?.action;
  if (last?.kind !== 'bet') return '';
  const fraction = spot.toCall / (spot.pot - spot.toCall);
  if (c) {
    const defend = pct(1 / (1 + fraction));
    more.push(`Imagine a bluff that loses whenever you continue. If you fold more than about ${100 - defend}% of your range, that bluff earns chips immediately. The other ${defend}% is the minimum defence frequency (MDF) benchmark. Draws, future bets and how often this opponent bluffs can all change which hands you defend.`);
  }
  const other = c?.otherBet;
  if (other && c) {
    const share = (range: Bucket[], name: string) => range.find(b => b.name === name)?.share ?? 0;
    const bigger = fraction > other.potFraction;
    const [large, small] = bigger ? [c.villainRange, other.range] : [other.range, c.villainRange];
    const changed = large.find(b => b.share - share(small, b.name) >= 0.08);
    if (changed) {
      const name = group(changed.name);
      more.push(`Against your exact cards, ${name} make up ${pct(changed.share)}% of the ${pct(Math.max(fraction, other.potFraction))}% bet and ${pct(share(small, changed.name))}% of the ${pct(Math.min(fraction, other.potFraction))}% bet.`);
    }
  }
  if (fraction <= 0.4) return `A small bet lets ${villain} bluff cheaply, so include missed hands when you consider what they could hold.`;
  return 'Big bets can be polarised. Strong hands want a big call and bluffs want a fold. Middling hands often prefer a cheaper showdown.';
}

/** Count improvements separately from the chance of winning against an opponent. */
function drawPlan(spot: Spot, hand: HandClass): string {
  const unseen = 50 - spot.board.length;
  const flush = hand.draws.includes('flush_draw') || hand.draws.includes('nut_flush_draw');
  const target = hand.draws.includes('combo_draw') ? 'a straight or flush' : flush ? 'a flush' : 'a straight';
  const chance = pct(hand.outs / unseen);
  const hit = `Of ${unseen} unseen cards, ${hand.outs} give you ${target}. Those are your outs. You have about ${chance}% on the next card.`;
  if (flush && !hand.draws.includes('combo_draw') && spot.board.length === 3)
    return hit + ' The chance rises to about 35% if you see both cards. A turn bet could make the river expensive.';
  return hit + (hand.weakStraightDraw || (flush && hand.flushGrade === 'low')
    ? ' You can improve and still pay off a higher hand. That extra cost is called reverse implied odds.'
    : '');
}

function callPrice(s: Spot, allIn = false) {
  const pot = s.pot + s.toCall;
  return `Divide the ${bb(s.toCall)}bb call by the ${bb(pot)}bb pot after calling. You need about ${pct(s.toCall / pot)}% equity to break even${allIn ? '.' : ' if betting stops here.'}`;
}

function defend(spot: Spot, r: StrategyResult, best: ActionEval, chosen: ActionEval, hand: HandClass, c?: CoachFacts): Lesson {
  const eq = r.facts.heroEquity;
  const price = spot.toCall / (spot.pot + spot.toCall);
  const raising = actionKind(best.id) === 'aggressive';
  const raise = raising ? best : actionKind(chosen.id) === 'aggressive' ? chosen : r.actions.find(a => actionKind(a.id) === 'aggressive');
  if (!raise) {
    const share = eq === undefined ? '' : ` Your share of the pot on average is about ${pct(eq)}%. No further bet can force you out.`;
    const ev = r.actions.find(a => a.id === 'call')!.ev;
    const result = ev === 0 ? 'Calling breaks even at the precision shown.'
      : `Over many repeats, that call would ${ev > 0 ? 'earn' : 'lose'} about ${bb(Math.abs(ev))}bb per hand compared with folding. That average is its expected value.`;
    return { why: callPrice(spot, true) + share + ' ' + result, rule: 'allin' };
  }

  const draw = hand.outs >= 4;
  const signal = c?.actions[raise.id];
  const risk = raise.id === 'allin' ? 'a shove' : 'a raise';
  const villain = spot.hero === 'BB' ? spot.opener : 'BB';
  if (best.id === 'fold') {
    const share = eq === undefined ? '' : `Your average share at showdown is about ${pct(eq)}%. `;
    const problem = eq !== undefined && eq >= price
      ? 'That looks enough, but a later bet can make you fold before seeing the river. That is how you miss out on some of your equity.'
      : draw ? 'To make up the shortfall, you need to win more when you hit. An obvious draw can scare away that extra call.'
      : 'You need a way to win more later. Even pairing a card can leave you paying off a better hand.';
    const bluff = chosen === raise && signal?.betterContinue
      ? ` Even after ${risk}, better hands such as ${cards(signal.betterContinue)} can stay in.` : '';
    return { why: callPrice(spot) + ' ' + share + problem + bluff, rule: draw || (eq ?? 0) >= price ? 'price' : 'fold' };
  }
  if (raising) {
    if ((signal?.eqCont ?? r.facts.heroEquityVsContinue ?? 0) >= 0.55 && (!draw || (c?.beatNow ?? eq ?? 0) >= 0.5)) {
      const customer = signal?.worseCall ? `${villain} can call with ${cards(signal.worseCall)}, which you already beat.` : 'Your hand holds up well even against the stronger hands that continue.';
      return { why: customer + ' A raise collects value while those hands are willing to pay. A scare card could cost you that call.', rule: 'raiseValue' };
    }
    const target = signal?.betterFold ? `${cards(signal.betterFold)} beats you now but can fold to ${risk}.` : 'A raise puts pressure on marginal hands.';
    if (draw && (c?.beatNow ?? eq ?? 0) < 0.5) {
      const backup = signal?.eqCont !== undefined
        ? ` You have ${pct(signal.eqCont)}% equity against hands that continue. That is your average share at showdown counting every way to win, even when you miss the draw.` : '';
      return { why: target + ' You gain fold equity by forcing out better hands. This is a semi-bluff because you can still improve if called.' + backup, rule: 'raiseBluff' };
    }
    if (signal?.worseFold && (c?.beatNow ?? 0) >= 0.5)
      return { why: `Calling lets ${cards(signal.worseFold)} see another card. Raising can take away its chance to overtake you. That is the value of protection.`, rule: 'raiseProtect' };
    if (signal?.betterFold) return { why: target + ' If you call instead, that hand gets to keep its lead unless you improve or bluff later.', rule: 'raiseBluff' };
    return { why: target + ' Calling gives draws a chance to improve without paying more.', rule: 'raiseProtect' };
  }

  if (draw && (hand.defaultGroup === 'draw' || hand.defaultGroup === 'air')) return {
    why: callPrice(spot) + ' That price applies to every way you can win, including pairing a card or beating a bluff.' + (hand.weakStraightDraw || hand.flushGrade === 'low'
      ? ' A raise builds a bigger pot against hands that could be drawing to a higher hand.'
      : ' If a worse hand pays you after you improve, those extra chips are your implied odds.'),
    rule: 'price',
  };
  if (signal?.worseFold && (c?.beatNow ?? 0) > 0.35) {
    const weaker = cards(signal.worseFold);
    const stronger = signal.betterContinue ? ` but continue with ${cards(signal.betterContinue)}, which beats you` : '';
    const saved = signal.eqFold !== undefined && signal.eqFold >= 0.85
      ? ` You already have ${pct(signal.eqFold)}% equity against the hands that fold. They rarely catch up, so ${risk} buys little protection.` : '';
    const temptation = hand.made === 'trips' && chosen === raise ? 'Trips look strong enough to raise for value. Who would pay you? ' : '';
    return { why: temptation + `${villain} can fold ${weaker} to ${risk}${stronger}. Calling lets weaker hands bet again.` + saved, rule: 'call' };
  }
  if (spot.board.length === 3 && hand.draws.includes('backdoor_flush_draw') && (c?.beatNow ?? eq ?? 1) < 0.3) {
    const all = [...spot.board, ...spot.heroCards];
    const suit = SUIT_NAMES.findIndex((_, i) => all.filter(c => suitOf(c) === i).length === 3);
    if (suit >= 0) return { why: `Another ${SUIT_NAMES[suit].slice(0, -1)} on the turn gives you a flush draw. You can then consider a semi-bluff. On a blank, be ready to let go.`, rule: 'price' };
  }
  if ((eq ?? 1) < price || (c?.beatNow ?? eq ?? 1) < 0.3)
    return { why: callPrice(spot) + ' Look for cards that let you earn another bet when you improve or bluff when your opponent checks.', rule: 'price' };
  return { why: callPrice(spot) + ' Calling keeps bluffs in the pot. Raising can chase away the very hands you want to bet again.', rule: 'catch' };
}

function unopened(spot: Spot, r: StrategyResult, best: ActionEval, ref: ActionEval | undefined, hand: HandClass, c?: CoachFacts): Lesson {
  const signal = ref && c?.actions[ref.id];
  const eqC = signal?.eqCont ?? (r.facts.eqVsCont as Record<string, number> | undefined)?.[ref?.id ?? ''] ?? r.facts.heroEquityVsContinue;
  const inPosition = spot.hero === spot.opener;
  const draw = hand.outs >= 4 && (hand.defaultGroup === 'draw' || hand.defaultGroup === 'air');
  if (best.id === 'check') {
    const bet = ref?.id === 'allin' ? 'an all-in bet' : ref ? `${size(ref).startsWith('8') ? 'an' : 'a'} ${size(ref)} bet` : 'a bet';
    if (ref?.id === 'allin' && draw) return { why: 'An all-in bet commits your whole stack before you hit. Checking leaves room to improve at a lower price.', rule: 'free' };
    if (draw) return { why: inPosition ? `You can take a free card. With ${bet}, you risk getting raised off a draw that could still win.`
      : `Check first and see what price the opener sets. Leading with ${bet} can invite a raise before you improve.`, rule: 'free' };
    if (signal?.worseCall && signal.betterContinue && (eqC ?? 0) >= 0.5 && ref?.id !== 'allin') {
      const benefit = inPosition && hand.outs >= 4 ? 'Checking lets you draw for free.'
        : 'Checking keeps the pot smaller against those stronger hands.';
      return { why: `A weaker hand like ${cards(signal.worseCall)} can call ${bet}. A stronger hand like ${cards(signal.betterContinue)} can stay in too. ${benefit}`, rule: 'thin' };
    }
    if (signal?.worseFold && signal.betterContinue && (r.facts.heroEquity ?? 0) > 0.35)
      return { why: `You beat ${cards(signal.worseFold)}, but it can fold to ${bet}. A stronger hand like ${cards(signal.betterContinue)} can stay. Checking limits what you risk against it.`, rule: 'check' };
    if ((eqC ?? r.facts.heroEquity ?? 0) >= 0.55)
      return { why: `You can afford to give weaker hands a chance to catch up. Checking can induce a bluff from hands that would fold to ${bet}.`, rule: 'check' };
    if (hand.defaultGroup === 'air' || (r.facts.heroEquity ?? 1) < 0.25) {
      const target = signal?.betterContinue ? `A better hand like ${cards(signal.betterContinue)} can continue against ${bet}.` : `You need enough better hands to fold to justify ${bet}.`;
      return { why: target + ' When called, you have few ways to win without bluffing again.', rule: 'giveUp' };
    }
    return { why: `You can still win at showdown. With ${bet} you risk thinning the field down to stronger hands, while checking leaves weaker ones a chance to bluff.`, rule: 'check' };
  }

  const value = eqC !== undefined ? eqC >= 0.5 : r.facts.handPlan === 'value';
  const customer = signal?.worseCall ? `${cards(signal.worseCall)} can call while behind.` : 'Look for weaker hands willing to call now.';
  if (value && (!draw || (c?.beatNow ?? 0) >= 0.5)) return { why: customer + ' Checking can cost you that call if the next card scares your opponent.', rule: (eqC ?? 1) >= 0.6 ? 'value' : 'thin' };
  const target = signal?.betterFold ? `Even ${cards(signal.betterFold)}, which beats you now, can fold.` : 'A bet puts pressure on hands that missed the board.';
  if (draw && (signal?.eqFold ?? 0) < 0.5) return { why: target + ' Betting your draw is a semi-bluff. You can still improve when called.', rule: 'draw' };
  if ((signal?.eqFold ?? 0) >= 0.5 || r.facts.handPlan === 'protection' && !signal) {
    const risk = signal?.worseFold ? `${cards(signal.worseFold)} is behind but can improve.` : 'Weaker hands can still improve.';
    return { why: risk + ' A bet makes your opponent pay to chase or give up that chance.', rule: 'protection' };
  }
  if (signal?.betterFold && (hand.made === 'bottom_pair' || hand.made === 'underpair'))
    return { why: 'It feels natural to check a pair. But a bet can make a better hand like ' + cards(signal.betterFold) + ' fold. That is how a pair can work as a bluff.', rule: 'bluff' };
  return { why: target + ' Checking leaves you relying on a lucky card or a later bluff.', rule: 'bluff' };
}

function sizingLesson(s: CoachAction, b: CoachAction, lesson: Lesson, larger: boolean, both: boolean): string {
  const extra = b.extraFolds;
  const value = lesson.rule === 'value' || lesson.rule === 'thin';
  if (extra && (extra.eq ?? 0) >= 0.65) {
    const weaker = group(extra.name);
    if (!value) return larger
      ? `A bigger bet pushes out more ${weaker}. You are favoured against them, but a fold removes their chance to improve.`
      : `A bigger bet chases out more ${weaker}. You already have an edge against those hands, so those extra folds are worth less than they look.`;
    const keep = `A smaller bet can keep more ${weaker} in the pot while you have an edge against them.`;
    return keep + (both || larger ? ' Betting bigger earns more from the hands that stay.' : ' If you price them out, you lose potential calls.');
  }
  if (extra && (extra.eq ?? 1) <= 0.35) {
    const trade = larger || both ? 'Folding out better hands is where the extra pressure pays off.' : 'Those extra folds help, but you pay more every time a better hand stays.';
    return `The bigger bet pushes out more ${group(extra.name)}. ${trade}`;
  }
  if (extra) return `A bigger bet puts more pressure on ${group(extra.name)}. A smaller one risks less if they play back at you.`;
  if (value) return 'A small bet invites lighter calls. Size up when weaker hands are willing to pay either price.';
  return b.fold - s.fold < 0.05 ? 'The larger size gets few extra folds. The smaller bet applies similar pressure for less risk.'
    : 'A bigger bet earns extra folds but risks more chips. Start by deciding which hand you want to push out.';
}

function comparison(swap: CoachFacts['comparison'], r: StrategyResult, spot: Spot, more: string[]): Explanation['comparison'] {
  if (!swap) return;
  const play = r.actions.find(a => a.id === swap.action)!;
  const hand = cards(swap.cards);
  const original = cards(spot.heroCards);
  const example = swap.opponent && (swap.equity > (r.facts.heroEquity ?? 0)) === swap.ahead
    ? `Against ${cards(swap.opponent)} right now, ${swap.ahead ? hand : original} is ahead and ${swap.ahead ? original : hand} is behind.`
    : 'What changed about your chances if the next card misses you?';
  more.push(`With ${hand}, the solver chooses ${play.label} ${pct(swap.frequency)}% of the time, compared with ${pct(play.freq)}% for ${original}.`);
  return { question: `Same board, ${hand} instead. Your play?`, answer: `${play.label} with ${hand} (${swap.hand}). ${example}` };
}

/** Keep the evidence available without asking the player to memorise frequencies. */
function evidence(c: CoachFacts, r: StrategyResult, spot: Spot, chosen: ActionEval, bets: ActionEval[], villain: string): string[] {
  const more: string[] = [];
  if (chosen.id !== r.bestId) {
    const f = pct(chosen.freq);
    if (f > 0) more.push(`The solver chooses ${chosen.label} ${f}% of the time in this same situation with your exact cards. Your chance of winning is a separate number.`);
    const kf = kindFreq(r.actions, chosen.id);
    if (kf >= 0.02 && kf < 0.25 && actionKind(chosen.id) !== actionKind(r.bestId) && chosen.freq < 0.25) {
      const verb = actionKind(chosen.id) === 'aggressive' ? spot.toCall ? 'raises' : 'bets' : chosen.id + 's';
      more.push(`The solver still ${verb} this hand ${pct(kf)}% of the time across all sizes.`);
    }
  }
  const call = r.actions.find(a => a.id === 'call');
  if (call && r.facts.potOdds !== undefined)
    more.push(`You have ${pct(r.facts.heroEquity!)}% equity. Calling needs ${pct(r.facts.potOdds)}% if betting ends here. With future play included, the call is worth ${bb(call.ev)}bb compared with folding.`);
  if (bets.length === 2) {
    const [lo, hi] = bets;
    const small = c.actions[lo.id], big = c.actions[hi.id];
    if (small && big) {
      const x = big.extraFolds;
      more.push(`${villain} folds ${pct(small.fold)}% against ${size(lo)} and ${pct(big.fold)}% against ${size(hi)}. The bigger bet risks an extra ${bb(hi.action.to! - lo.action.to!)}bb.` +
        (x?.eq !== undefined ? ` Among the extra folds, you have ${pct(x.eq)}% equity against ${group(x.name)}.` : ''));
    }
    const prices = bets.map(a => `${size(a)} needs ${pct(a.action.to! / (spot.pot + a.action.to!))}% folds`);
    more.push(`For a pure bluff that loses whenever called or raised, ${prices.join(' and ')} to break even. Checking can have value too.`);
  }
  more.push(`${villain}'s range includes ` + c.villainRange.filter(b => b.share >= 0.03).map(b => `${b.name} (${pct(b.share)}%)`).join(', ') + '.');
  for (const a of r.actions) {
    const s = c.actions[a.id];
    if (s?.eqCont === undefined) continue;
    const cont = s.conts.filter(b => b.share >= 0.08).map(b => b.name).join(', ');
    more.push(`${a.label} gets ${pct(s.fold)}% folds. You have ${pct(s.eqCont)}% equity against hands that ${a.id === 'allin' ? 'call' : 'call or raise'}${cont ? ', including ' + cont : ''}.`);
  }
  return more;
}

function planAhead(spot: Spot, r: StrategyResult, best: ActionEval, chosen: ActionEval, lesson: Lesson, bets: ActionEval[], c?: CoachFacts): string {
  const other = spot.hero === 'BB' ? spot.opener : 'BB';
  const pot = spot.pot + spot.toCall;
  const left = Math.min((spot.stacks[spot.hero] ?? 0) - spot.toCall, spot.stacks[other] ?? 0);
  if (best.id === 'call' && spot.board.length === 4 && left > 0 && left <= pot && lesson.rule === 'call') {
    return `Calling leaves ${bb(left)}bb behind in a ${bb(pot)}bb pot. Divide stack by pot to get a stack-to-pot ratio (SPR) of ${bb(left / pot)}. You can still get all the chips in with a single river bet.`;
  }
  if (chosen !== best && chosen.id === 'allin' && (best.action.kind === 'raise' || best.action.kind === 'bet')) {
    const cost = `Compare putting in ${bb(best.action.to!)}bb with risking ${bb(chosen.action.to!)}bb.`;
    const regular = c?.actions[best.id], jam = c?.actions.allin;
    if (regular && jam?.eqCont !== undefined && regular.eqCont !== undefined && pct(jam.eqCont) < pct(regular.eqCont)) {
      const extra = pct(jam.fold - regular.fold);
      const folds = extra > 1 ? `about ${extra} extra folds per 100 attempts` : 'little or no extra fold equity';
      return `${cost} Shoving gets ${folds}. Against the hands that stay, your average share drops from ${pct(regular.eqCont)}% to ${pct(jam.eqCont)}%. You risk more against a stronger group.`;
    }
    return cost + ' A shove needs to earn enough extra folds or bigger calls from worse hands to justify that risk.';
  }
  if (lesson.rule === 'bluff' && bets.length === 2) {
    const [a, b] = bets.map(x => x.action.to!);
    return `For a pure bluff, divide your risk by the pot plus your bet. Risking ${bb(a)}bb needs ${pct(a / (spot.pot + a))}% folds to break even. Risking ${bb(b)}bb needs ${pct(b / (spot.pot + b))}%. That assumes you lose whenever they stay.`;
  }
  if (best.action.kind === 'bet' && lesson.rule === 'value' && left > best.action.to!) {
    const bet = best.action.to!;
    const ratio = (left - bet) / (pot + 2 * bet);
    if (spot.board.length === 4 && ratio <= 1)
      return `If the ${size(best)} bet gets called, ${bb(left - bet)}bb will remain in a ${bb(pot + 2 * bet)}bb pot. A river shove would be ${pct(ratio)}% of the pot. Plan your turn size backwards from the river.`;
  }
  const nuts = r.facts.nutShare;
  if (!spot.toCall && nuts && nuts.hero - nuts.villain >= 0.08 && best === bets[1] && lesson.rule === 'value')
    return 'You have more of the strongest hands in your range. This nut advantage lets you threaten a big pot with both strong hands and bluffs.';
  if (!spot.toCall && nuts && nuts.villain - nuts.hero >= 0.08 && best.id === 'check')
    return `${other} has a higher share of the strongest hands. Ask how often you could continue if they put you all-in.`;
  if (best === bets[0] && (r.facts.rangeEquity?.hero ?? 0) >= 0.56 && lesson.rule === 'protection')
    return 'Your range is ahead overall. A small bet can put pressure on many of their weakest hands without risking much against the strongest ones.';
  return '';
}

export function coachPostflop(r: StrategyResult, g: GradeResult, spot: Spot) {
  const c = r.source === 'solver' ? r.facts.coach as CoachFacts | undefined : undefined;
  const best = r.actions.find(a => a.id === r.bestId)!;
  const chosen = r.actions.find(a => a.id === g.chosen)!;
  const villain = spot.hero === 'BB' ? spot.opener : 'BB';
  const bets = r.actions.filter(a => a.action.kind === 'bet').sort((a, b) => a.action.to! - b.action.to!);
  const [small, big] = bets;
  const both = !!c && best.action.kind === 'bet' && bets.length === 2 && bets.every(a => a.freq >= GRADE_RULES.acceptableFreq);
  const play = both ? `Bet ${size(small)} or ${size(big)}` : best.label;
  const headline = `${play} with ${cards(spot.heroCards)}` + (r.facts.heroHandClass ? ' · ' + r.facts.heroHandClass : '');
  const more = c ? evidence(c, r, spot, chosen, bets, villain) : [];
  const ref = best.id !== 'check' ? best : chosen.id !== 'check' ? chosen : r.actions.find(a => a.id !== 'check');
  const facing = spot.toCall > 0;
  const hand = classifyHand(spot.heroCards, spot.board);
  const lesson = facing ? defend(spot, r, best, chosen, hand, c)
    : unopened(spot, r, best, ref, hand, c);
  const context = boardLesson(spot, hand);
  const price = facing && lesson.rule !== 'allin' ? facingSize(spot, c, villain, more) : '';
  const drawing = hand.outs >= 4 && ['draw', 'raiseBluff', 'price', 'free', 'thin'].includes(lesson.rule);
  const setup = [lineLesson(spot), drawing && spot.board.length === 3 ? '' : context,
    drawing ? drawPlan(spot, hand) : price].filter(Boolean).join(' ');
  let compare = '';
  if (best.action.kind === 'bet' && bets.length === 2) {
    if (c?.actions[small.id] && c.actions[big.id]) compare = sizingLesson(c.actions[small.id], c.actions[big.id], lesson, best === big, both);
    else if (!c) compare = best === small
      ? 'A smaller bet puts less at risk and gives weaker hands a cheaper call.'
      : 'The larger bet asks draws to pay more and makes a marginal pair harder to defend.';
  }
  const choice = chosen.id === 'allin' ? 'Shoving' : chosen.action.kind === 'bet' ? 'Betting ' + size(chosen)
    : chosen.action.kind === 'raise' ? 'Raising' : chosen.id === 'check' ? 'Checking' : chosen.id === 'call' ? 'Calling' : 'Folding';
  let trade = '';
  const call = r.actions.find(a => a.id === 'call');
  if (best.action.kind === 'raise' && call && gradeAction(r, 'call', spot.pot).grade === 'acceptable') {
    trade = hand.outs ? `Calling is also good. You pay ${bb(spot.toCall)}bb for a ${bb(spot.pot + spot.toCall)}bb pot and see the next card without risking a re-raise.`
      : 'Calling is also reasonable. It keeps weaker hands in and limits what you risk against stronger ones.';
  } else if (g.grade === 'acceptable' && !(both && chosen.action.kind === 'bet')) {
    trade = `${choice} is reasonable too.`;
  } else if (g.grade === 'mistake' && chosen.id === 'fold' && lesson.rule === 'call') {
    trade = callPrice(spot);
  }
  const main = [setup, [trade, lesson.why].filter(Boolean).join(' '), compare, planAhead(spot, r, best, chosen, lesson, bets, c)].filter(Boolean);
  const rule = rules[c && r.confidence === 'uncertain' ? 'rare' : lesson.rule];
  return { headline, main, comparison: comparison(c?.comparison, r, spot, more), rule, more };
}
