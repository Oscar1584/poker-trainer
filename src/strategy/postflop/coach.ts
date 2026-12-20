import { classifyTurn, flopFeatures } from '../../core/board';
import type { Explanation } from '../explanation';
import { hashString } from '../../core/rng';
import phrases from '../../../content/explanations/coach.json';
import { RANKS, SUIT_SYMBOLS, rankOf, suitOf } from '../../core/cards';
import { actionKind, GRADE_RULES, kindFreq } from '../grade';
import type { Bucket, CoachAction, CoachFacts } from '../solver/coachfacts';
import type { ActionEval, GradeResult, Spot, StrategyResult } from '../types';

/*
 * Solver-backed explanations written like a coach: why the best play works for this hand on this
 * board (who folds, who calls, and what the hand has against each), why it beats the close
 * alternative, and one rule to take to the table. Every sentence is picked from the solver's
 * numbers for the spot; a sentence whose numbers are missing is skipped. Wording lives in
 * content/explanations/coach.json; the variant is chosen from the spot id, so the same spot always
 * reads the same.
 */

type Group = Record<string, string[]>;
const P = phrases as unknown as { open: Group; why: Group; alt: Group; rare: Group; rule: Group };

export interface Coaching {
  headline: string;
  /** The main card: a few sentences. */
  main: string[];
  comparison?: Explanation['comparison'];
  /** One rule to reuse at the table. */
  rule: string;
  /** Extra detail for "More detail". */
  more: string[];
}

type Vars = Record<string, string | number>;

type Story =
  | 'value'
  | 'value_thin'
  | 'strong_draw'
  | 'semibluff'
  | 'deny'
  | 'bluff'
  | 'pot_control'
  | 'showdown_air'
  | 'check_value'
  | 'trap'
  | 'free_card'
  | 'give_up'
  | 'call_ahead'
  | 'bluff_catch'
  | 'equity_call'
  | 'draw_call'
  | 'fold'
  | 'fold_realise'
  | 'fold_even'
  | 'raise_deny'
  | 'raise_value'
  | 'raise_bluff';

/** Clean outs for a real draw. */
const DRAW_OUTS = 8;
/** A group must be at least this share of a set of hands to be named. */
const NAME_MIN = 0.08;
const UNPAIRED = new Set(['ace-high', 'king-high', 'hands with nothing', 'lower unpaired hands', 'higher unpaired hands', 'other unpaired hands']);


/** Fill {name} placeholders; null when a value is missing or empty (the sentence is then skipped). */
function fillStrict(t: string, vars: Vars): string | null {
  let ok = true;
  const out = t.replace(/\{(\w+)\}/g, (_, k: string) => {
    const v = vars[k];
    if (v === undefined || v === '') ok = false;
    return String(v ?? '');
  });
  return ok ? out : null;
}

const pct = (x: number): number => Math.round(x * 100);
const bb = (x: number): string => (Math.round(x * 100) / 100).toFixed(2);
const upper = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
const sizeOf = (label: string): string => label.match(/(\d+)%/)?.[1].concat('%') ?? '';
const sizeNum = (label: string): number => parseFloat(label.match(/(\d+)%/)?.[1] ?? 'NaN');
const madeHand = (made: string): boolean => !['ace_high', 'king_high', 'no_pair', 'board_plays'].includes(made);
const beats = (b: Bucket): boolean => (b.eq ?? 0) >= 0.5;
const losesTo = (b: Bucket): boolean => b.eq !== undefined && b.eq < 0.5;

/** "checking", "betting 33%", "calling", ... */
function gerund(a: ActionEval): string {
  if (a.id === 'check') return 'checking';
  if (a.id === 'call') return 'calling';
  if (a.id === 'fold') return 'folding';
  if (a.id === 'allin') return 'going all-in';
  if (a.id.startsWith('raise')) return 'raising';
  return `betting ${sizeOf(a.label)}`;
}

/** "a check", "the 33% bet", "a call", ... */
function noun(a: ActionEval): string {
  if (a.id === 'check') return 'a check';
  if (a.id === 'call') return 'a call';
  if (a.id === 'fold') return 'folding';
  if (a.id === 'allin') return 'the all-in bet';
  if (a.id.startsWith('raise')) return 'a raise';
  return `the ${sizeOf(a.label)} bet`;
}

function list(items: string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

const rankNames = 'two three four five six seven eight nine ten jack queen king ace'.split(' ');
function groupName(name: string): string {
  if (name === 'hands with nothing') return 'unpaired hands';
  if (name === 'gutshots') return 'inside straight draws';
  if (!/^[2-9TJQKA]x$/.test(name)) return name;
  const rank = rankNames[RANKS.indexOf(name[0])];
  return 'hands with ' + (rank === 'ace' || rank === 'eight' ? 'an ' : 'a ') + rank;
}

/** The main groups of a set of hands that pass `keep`, largest first. */
function names(bs: Bucket[] | undefined, keep: (b: Bucket) => boolean = () => true, max = 3): string {
  const groups = (bs ?? []).filter((b) => b.share >= NAME_MIN && keep(b)).slice(0, max).map((b) => groupName(b.name));
  const ranks = groups.filter((g) => g.startsWith('hands with ')).map((g) => g.slice(11));
  if (ranks.length < 2) return list(groups);
  return list(['hands with ' + list(ranks).replace(' and ', ' or '), ...groups.filter((g) => !g.startsWith('hands with '))]);
}

const shareOf = (bs: Bucket[] | undefined, keep: (b: Bucket) => boolean): number => (bs ?? []).filter(keep).reduce((s, b) => s + b.share, 0);

/** Describe the actual ranges after this line, including the turn card when present. */
function boardCue(spot: Spot, c: CoachFacts, r: StrategyResult): string {
  const flop = spot.board.slice(0, 3);
  const turn = spot.board[3];
  let texture: string;
  if (turn !== undefined) {
    const { tags } = classifyTurn(flop, turn);
    const change = tags.includes('four_flush') ? 'puts four of one suit on board'
      : tags.includes('flush_completes') ? 'makes a flush possible'
      : tags.includes('four_straight') ? 'puts four to a straight on board'
      : tags.includes('board_pair') ? 'pairs the board'
      : tags.includes('straight_completes') ? 'opens up new straights'
      : tags.includes('overcard') ? 'is an overcard'
      : tags.includes('flush_draw_appears') ? 'brings a flush draw' : 'leaves the board largely unchanged';
    texture = `The ${cardsText([turn])} ${change}.`;
  } else {
    const { highCard, paired, trips, suitPattern, straightsPossible } = flopFeatures(flop);
    const high = rankNames[highCard];
    const kind = trips ? 'three of a kind' : paired ? 'paired' : suitPattern === 'monotone' ? 'single-suit'
      : straightsPossible ? 'connected' : high + '-high ' + (suitPattern === 'rainbow' ? 'rainbow' : 'two-tone');
    texture = 'On this ' + kind + ' flop,';
  }
  if (spot.toCall > 0) {
    const villain = spot.hero === 'BB' ? spot.opener : 'BB';
    const top = c.villainRange[0];
    if (top && top.share >= 0.2) return texture + ' ' + villain + ' holds ' + groupName(top.name).replace(/^hands with /, '') + ' ' + pct(top.share) + '% of the time.';
    return r.facts.rangeEquity ? texture + ' your range has ' + pct(r.facts.rangeEquity.hero) + '% equity.' : '';
  }
  const how = c.rangeAggr > 0.97 ? 'almost every hand' : pct(c.rangeAggr) + '% of its range';
  const misses = spot.board.length === 3 && shareOf(c.villainRange, (b) => UNPAIRED.has(b.name)) > 0.5;
  return texture + (misses ? ' over half of the big blind\'s range misses. ' : ' ') + spot.hero + ' bets ' + how + '.';
}

function cardsText(cards: readonly number[]): string {
  return [...cards]
    .sort((a, b) => rankOf(b) - rankOf(a))
    .map((c) => RANKS[rankOf(c)] + SUIT_SYMBOLS[suitOf(c)])
    .join('');
}

function bestBet(r: StrategyResult): ActionEval | undefined {
  return r.actions.filter((a) => actionKind(a.id) === 'aggressive' && a.id !== 'allin').sort((a, b) => b.ev - a.ev)[0];
}

function competitiveSize(best: ActionEval, other: ActionEval): boolean {
  return other.ev >= best.ev - GRADE_RULES.solverNoiseBB || other.freq >= 0.1;
}

function storyOf(r: StrategyResult, c: CoachFacts, spot: Spot, ref?: CoachAction): Story {
  const best = r.bestId;
  const kind = actionKind(best);
  const eq = (r.facts.heroEquity as number) ?? 0;
  const draw = c.outs >= DRAW_OUTS && !madeHand(c.made);
  const sig = c.actions[best];
  if (spot.toCall > 0) {
    const odds = r.facts.potOdds as number | undefined;
    if (kind === 'fold') {
      if (odds === undefined) return 'fold';
      if (Math.abs(pct(eq) - pct(odds)) <= 1) return 'fold_even';
      const evCall = r.actions.find((a) => a.id === 'call')?.ev;
      return eq > odds && evCall !== undefined && evCall < -0.005 ? 'fold_realise' : eq > odds ? 'fold_even' : 'fold';
    }
    if (kind === 'aggressive') return (sig?.eqCont ?? eq) >= 0.55 ? 'raise_value' : sig?.eqFold !== undefined && sig.eqFold >= 0.5 ? 'raise_deny' : 'raise_bluff';
    if (draw) return 'draw_call';
    return c.beatNow >= 0.55 ? 'call_ahead' : c.beatNow >= 0.3 ? 'bluff_catch' : 'equity_call';
  }
  if (kind === 'aggressive') {
    const eqC = sig?.eqCont ?? eq;
    if (draw) return eqC >= 0.5 ? 'strong_draw' : 'semibluff';
    if (eqC >= 0.6) return 'value';
    if (eqC >= 0.5) return 'value_thin';
    if (sig?.eqFold !== undefined && sig.eqFold < 0.5) return 'bluff';
    return 'deny';
  }
  if (ref?.eqFold !== undefined && ref.eqCont !== undefined) {
    if (ref.eqCont >= 0.55) return names(ref.conts, losesTo) && shareOf(ref.conts, losesTo) >= 0.15 ? 'check_value' : 'trap';
    if (ref.eqFold >= 0.6) return madeHand(c.made) ? 'pot_control' : 'showdown_air';
  }
  return c.outs >= DRAW_OUTS ? 'free_card' : 'give_up';
}

/** The strongest play of another kind than the best (or another size when there is none). */
function closestOther(r: StrategyResult): ActionEval | undefined {
  const bestKind = actionKind(r.bestId);
  const others = r.actions.filter((a) => a.id !== r.bestId && a.id !== 'allin');
  return others.filter((a) => actionKind(a.id) !== bestKind).sort((a, b) => b.ev - a.ev)[0] ?? others.sort((a, b) => b.ev - a.ev)[0];
}

/**
 * When the hero's hand is itself in the "hands with nothing" group, that name reads oddly
 * ("Q8 is ahead of hands with nothing"), so split it into lower and higher unpaired hands.
 */
function renameOwnGroup(c: CoachFacts): CoachFacts {
  if (c.heroBucket !== 'hands with nothing') return c;
  const fix = (bs: Bucket[]): Bucket[] =>
    bs.map((b) => (b.name !== 'hands with nothing' ? b : { ...b, name: b.eq === undefined ? 'other unpaired hands' : b.eq >= 0.5 ? 'lower unpaired hands' : 'higher unpaired hands' }));
  const actions: CoachFacts['actions'] = {};
  for (const [id, a] of Object.entries(c.actions)) actions[id] = { ...a, folds: fix(a.folds), conts: fix(a.conts) };
  return { ...c, villainRange: fix(c.villainRange), actions };
}

export function coachPostflop(r: StrategyResult, g: GradeResult, spot: Spot): Coaching | null {
  const raw = r.facts.coach as CoachFacts | undefined;
  if (!raw || r.source !== 'solver') return null;
  const c = renameOwnGroup(raw);
  const byId = new Map(r.actions.map((a) => [a.id, a]));
  const best = byId.get(r.bestId)!;
  const chosen = byId.get(g.chosen)!;
  const villain = spot.hero === spot.opener ? 'BB' : spot.opener;
  const seed = spot.id || `${spot.node}:${spot.board.join(',')}:${spot.heroCards.join(',')}`;
  const eq = r.facts.heroEquity ?? 0;
  const facing = spot.toCall > 0;
  // Explain the player's actual bet against a recommended check.
  const refBet = best.id !== 'check' ? best : chosen === best ? bestBet(r) : chosen;
  const ref = refBet && c.actions[refBet.id];
  const story = storyOf(r, c, spot, ref);
  const missed = shareOf(c.villainRange, (b) => UNPAIRED.has(b.name));
  const behind = g.evLoss < 0.005 ? `level with ${noun(best)}` : `only ${bb(g.evLoss)}bb behind ${noun(best)}`;
  const lastVillain = [...spot.history].reverse().find((h) => h.street !== 'preflop' && h.seat !== spot.hero && h.action.kind !== 'check' && h.action.kind !== 'call');
  const facedRaise = facing && lastVillain?.action.kind === 'raise';
  const betPct = facing && spot.pot > spot.toCall ? Math.round((spot.toCall / (spot.pot - spot.toCall)) * 100) : 0;
  const vars: Vars = {
    hand: cardsText(spot.heroCards),
    villain,
    bestNoun: noun(best),
    chosen: gerund(chosen),
    Chosen: upper(gerund(chosen)),
    behind,
    bet: refBet ? noun(refBet) : '',
    response: refBet?.id === 'allin' ? 'call' : 'call or raise',
    loss: bb(g.evLoss),
    f: pct(chosen.freq),
    eq: pct(eq),
    beat: pct(c.beatNow),
    needPct: r.facts.potOdds !== undefined ? pct(r.facts.potOdds as number) : '',
    vbets: facedRaise ? 'check-raises' : betPct ? `bets ${betPct}%` : '',
    vbetN: facedRaise ? 'check-raise' : betPct ? `${betPct}% bet` : '',
    vrange: names(c.villainRange),
    callLoss: byId.has('call') ? bb(-byId.get('call')!.ev) : '',
    evCall: byId.get('call') ? bb(byId.get('call')!.ev) : '',
  };
  if (ref) {
    const eqFo = ref.eqFold !== undefined ? 100 - pct(ref.eqFold) : '';
    Object.assign(vars, {
      callers: names(ref.conts),
      callersBeat: names(ref.conts, beats),
      callersBehind: names(ref.conts, losesTo),
      folders2: names(ref.folds, undefined, 2),
      fold: pct(ref.fold),
      eqC: ref.eqCont !== undefined ? pct(ref.eqCont) : '',
      eqF: ref.eqFold !== undefined ? pct(ref.eqFold) : '',
      eqFo,
    });
  }

  const pick = (group: Group, key: string, extra: Vars = {}): string => {
    // The opening line already gave the cost of the player's choice: don't repeat it.
    const variants = (group[key] ?? []).map((t) => (extra.noGap ? t.replace(/ \(\{gapWord\}\)/g, '') : t));
    const start = variants.length ? hashString(`${seed}|${key}`) % variants.length : 0;
    for (let k = 0; k < variants.length; k++) {
      const t = fillStrict(variants[(start + k) % variants.length], { ...vars, ...extra });
      if (t) return t;
    }
    return '';
  };

  const main: string[] = [];
  // 1. For a play that wasn't the best: what it cost, or that it's fine.
  const chosenKf = kindFreq(r.actions, chosen.id);
  if (g.grade === 'mistake') main.push(pick(P.open, g.evLoss < 0.1 && chosenKf < 0.05 ? 'mistake_small' : 'mistake'));
  else if (g.grade === 'acceptable') main.push(pick(P.open, chosen.freq >= 0.1 ? 'acceptable_mix' : 'acceptable_close'));

  // 2. Why the best play works with this hand on this board.
  const whyKey = story === 'fold_realise' ? (spot.hero === spot.opener ? 'fold_realise_ip' : madeHand(c.made) ? 'fold_realise_made' : 'fold_realise') : story;
  main.push(boardCue(spot, c, r), pick(P.why, story) || pick(P.why, 'plain'));

  // 3. The alternative: the player's choice when it wasn't the best, else the closest other play.
  const alt = g.grade !== 'best' ? chosen : closestOther(r);
  // Teach a specific size only when the alternatives are both rare and outside solver noise.
  const bets = r.actions.filter((a) => a.action.kind === 'bet' && a.action.to !== undefined);
  const multipleSizes = best.action.kind === 'bet' && bets.length > 1;
  const clearSize = multipleSizes && !bets.some((a) => a !== best && competitiveSize(best, a));
  const [smallest, larger] = bets.sort((a, b) => a.action.to! - b.action.to!);
  const both = multipleSizes && bets.length === 2 && bets.every((a) => a.freq >= GRADE_RULES.acceptableFreq);
  const playLabel = both ? `Bet ${sizeOf(smallest.label)} or ${sizeOf(larger.label)}` : best.label;
  const headline = `${playLabel} with ${vars.hand}` + (r.facts.heroHandClass ? ' · ' + r.facts.heroHandClass : '');
  let sizing = '';
  if (multipleSizes && chosen.id !== 'allin' && bets.length === 2) {
    const small = raw.actions[smallest.id];
    const big = raw.actions[larger.id];
    if (small && big) {
      const group = big.extraFolds;
      sizing = pick(P.alt, 'size_compare', {
        small: noun(smallest), large: noun(larger), smallFold: pct(small.fold), largeFold: pct(big.fold),
      });
      const extra = bb(larger.action.to! - smallest.action.to!);
      const message = !group ? 'size_risk' : (group.eq ?? 0.5) >= 0.65 ? 'size_ahead' : (group.eq ?? 0.5) <= 0.35 ? 'size_behind' : 'size_target';
      sizing += ' ' + pick(P.alt, message, { target: group ? groupName(group.name) : '', targetEq: group?.eq === undefined ? '' : pct(group.eq), extra });
      if (!both && bets.every((a) => a.freq >= 0.1)) sizing = pick(P.alt, 'sizing_mix') + ' ' + sizing;
    }
  }
  // A check already explains what betting would do. Avoid a second, generic verdict.
  if (alt && !sizing && best.id !== 'check' && !(alt.id === 'call' && best.id === 'fold')) {
    main.push(altSentence(r, c, story, best, alt, pick, facing, spot, g.grade !== 'best'));
  }

  // 4. The rule.
  let ruleKey: string = whyKey;
  if (story === 'value' && multipleSizes) {
    if (!clearSize) ruleKey = 'value_sizes';
    else if (best !== smallest) ruleKey = 'value_big';
    else if (sizeNum(best.label) < 50) ruleKey = 'value_small';
  }
  const flushCallers = ref?.conts.find((b) => b.name === 'flushes');
  if (story === 'value' && kindFreq(r.actions, 'check') >= 0.25 && flushCallers && flushCallers.share >= NAME_MIN) ruleKey = 'value_flush_mixed';
  if (actionKind(best.id) === 'aggressive' && !facing && c.rangeAggr >= 0.9 && missed >= 0.75 && sizeNum(best.label) < 50) ruleKey = 'range_bet';
  const rule = pick(P.rule, ruleKey) || pick(P.rule, story);

  // More detail: the other range by kind of hand, what each bet does, and the rare-play note.
  const more: string[] = [];
  if (bets.length === 2 && spot.pot > 0 && (story === 'bluff' || story === 'semibluff' || story === 'give_up')) {
    const prices = bets.map((a) => `${noun(a)} needs ${pct(a.action.to! / (spot.pot + a.action.to!))}% folds`);
    more.push(`For a pure bluff that loses whenever the opponent continues, ${prices.join(' and ')} to break even. Your hand may also win after a call, and checking can have value too.`);
  }
  if (c.villainRange.length)
    more.push(`What ${villain} has here: ${c.villainRange.filter((b) => b.share >= 0.03).slice(0, 6).map((b) => `${b.name} ${pct(b.share)}%`).join(', ')}.`);
  more.push(`${vars.hand} beats ${pct(c.beatNow)}% of those hands right now; with the cards to come it wins about ${pct(eq)}%.`);
  for (const a of r.actions) {
    const s = c.actions[a.id];
    if (!s) continue;
    const conts = s.conts.filter((b) => b.share >= NAME_MIN).slice(0, 4).map((b) => `${b.name}${b.eq !== undefined ? ` (you have ${pct(b.eq)}%)` : ''}`);
    const folds = s.folds.filter((b) => b.share >= 0.1).slice(0, 3).map((b) => b.name);
    more.push(`${upper(gerund(a))}: ${villain} folds ${pct(s.fold)}%${folds.length ? `, mostly ${list(folds)}` : ''}, and continues with ${conts.length ? list(conts) : 'a mix of hands'}.`);
  }
  if (g.grade !== 'best' && chosenKf >= 0.02 && chosenKf < 0.25 && actionKind(chosen.id) !== actionKind(best.id)) {
    const rk = chosen.id === 'check' ? 'check' : chosen.id === 'call' ? 'call' : chosen.id === 'fold' ? 'fold' : facing ? 'raise' : 'bet';
    const t = pick(P.rare, rk, { kf: Math.max(1, pct(chosenKf)) });
    if (t) more.push(t);
  }
  const caps = (t: string): string => upper(t).replace(/([.!?] )([a-z])/g, (_, p: string, ch: string) => p + ch.toUpperCase());
  const paragraphs = [main.filter(Boolean).map(caps).join(' ')];
  if (sizing) paragraphs.push(sizing);
  const swap = c.comparison;
  let comparison: Coaching['comparison'];
  if (swap) {
    const play = byId.get(swap.action)!;
    const verb = play.id === 'allin' ? 'shoves'
      : play.action.kind === 'bet' ? 'bets ' + sizeOf(play.label) + ' of the pot'
      : play.action.kind === 'raise' ? 'raises to ' + play.action.to + 'bb' : play.action.kind + 's';
    const hand = cardsText(swap.cards);
    const example = swap.opponent && madeHand(c.made) && swap.ahead === (swap.equity > eq)
      ? `Against ${cardsText(swap.opponent)} right now, ${swap.ahead ? hand : vars.hand} is ahead and ${swap.ahead ? vars.hand : hand} is behind.`
      : pct(eq) === pct(swap.equity) ? `Both hands have about ${pct(eq)}% equity.`
      : `Your equity changes from ${pct(eq)}% to ${pct(swap.equity)}%.`;
    comparison = {
      question: `Same board, ${hand} instead. Your play?`,
      answer: `With ${hand} (${swap.hand}), the solver ${verb} ${pct(swap.frequency)}% of the time, compared with ${pct(play.freq)}% for ${vars.hand}. ${example}`,
    };
  }
  return { headline, main: paragraphs, comparison, rule: caps(rule), more: more.map(caps) };
}

function altSentence(
  r: StrategyResult,
  c: CoachFacts,
  story: Story,
  best: ActionEval,
  alt: ActionEval,
  pick: (g: Group, k: string, extra?: Vars) => string,
  facing: boolean,
  spot: Spot,
  isChoice: boolean,
): string {
  const gap = Math.max(0, best.ev - alt.ev);
  const gapWord = gap < 0.005 ? 'same EV' : `${bb(gap)}bb less`;
  const altKf = kindFreq(r.actions, alt.id);
  const mixedAlt = altKf >= 0.25 && alt.freq >= 0.1;
  const bk = actionKind(best.id);
  const ak = actionKind(alt.id);
  const extra: Vars = { alt: noun(alt), AltG: upper(gerund(alt)), gapWord, ...(isChoice ? { noGap: 1 } : {}) };

  if (bk === 'aggressive' && ak === 'aggressive' && !facing) {
    const sb = c.actions[best.id];
    const sa = c.actions[alt.id];
    if (!sb || !sa) return '';
    return pick(P.alt, 'size_other', { ...extra, altFold: pct(sa.fold), bestFold: pct(sb.fold) });
  }
  if (mixedAlt) {
    // Part of the solver's mix: the case for it, not against it.
    if (ak === 'passive' && !facing) {
      const flush = c.actions[best.id]?.conts.find((b) => b.name === 'flushes');
      if (flush && flush.share >= NAME_MIN) return pick(P.alt, 'mixed_check_flushes', { ...extra, flushShare: pct(flush.share) });
      return pick(P.alt, 'mixed_check', extra);
    }
    return isChoice ? '' : pick(P.alt, 'mixed_other', { ...extra, altFreq: pct(alt.freq) });
  }
  if (!facing) {
    if (ak === 'passive') {
      const key =
        story === 'value' || story === 'value_thin'
          ? 'check_vs_value'
          : story === 'bluff'
            ? 'check_vs_bluff'
            : story === 'strong_draw'
              ? 'check_vs_strong_draw'
              : story === 'semibluff'
              ? 'check_vs_draw'
              : spot.hero === spot.opener
                ? 'check_vs_deny'
                : 'check_vs_deny_oop';
      return pick(P.alt, key, extra);
    }
    return '';
  }
  // Use the actual response to a raise instead of assuming it only gets called by better.
  if (ak === 'aggressive' && bk !== 'aggressive') {
    const response = c.actions[alt.id];
    if (response?.eqCont === undefined) return '';
    return pick(P.alt, 'raise_instead', { ...extra, fold: pct(response.fold), eqC: pct(response.eqCont) });
  }
  if (alt.id === 'call' && bk === 'aggressive') {
    return pick(P.alt, story === 'raise_value' ? 'call_vs_raise' : 'call_vs_raise_draw', extra);
  }
  return '';
}
