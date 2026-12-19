import phrases from '../../../content/explanations/coach.json';
import { RANKS, SUIT_SYMBOLS, rankOf, suitOf } from '../../core/cards';
import { actionKind, kindFreq } from '../grade';
import type { Bucket, CoachAction, CoachFacts } from '../solver/coachfacts';
import type { ActionEval, ActionId, GradeResult, Spot, StrategyResult } from '../types';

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
  /** The main card: a few sentences. */
  main: string[];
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
/** Words on the main card, rule included. */
const WORD_BUDGET = 110;
const UNPAIRED = new Set(['ace-high', 'king-high', 'hands with nothing', 'lower unpaired hands', 'higher unpaired hands', 'other unpaired hands']);

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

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
  if (a.id === 'allin') return 'all-in';
  if (a.id.startsWith('raise')) return 'a raise';
  return `the ${sizeOf(a.label)} bet`;
}

/** How often, in words: "about two times in three". */
export function freqWords(x: number): string {
  if (x >= 0.9) return 'nearly every time';
  if (x >= 0.78) return 'about four times in five';
  if (x >= 0.7) return 'about three times in four';
  if (x >= 0.6) return 'about two times in three';
  if (x >= 0.55) return 'a bit more than half the time';
  if (x >= 0.45) return 'about half the time';
  if (x >= 0.37) return 'about two times in five';
  if (x >= 0.29) return 'about one time in three';
  if (x >= 0.22) return 'about one time in four';
  if (x >= 0.15) return 'about one time in five';
  if (x >= 0.07) return 'about one time in ten';
  return 'almost never';
}

function list(items: string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** The main groups of a set of hands that pass `keep`, largest first. */
function names(bs: Bucket[] | undefined, keep: (b: Bucket) => boolean = () => true, max = 3): string {
  return list((bs ?? []).filter((b) => b.share >= NAME_MIN && keep(b)).slice(0, max).map((b) => b.name));
}

const shareOf = (bs: Bucket[] | undefined, keep: (b: Bucket) => boolean): number => (bs ?? []).filter(keep).reduce((s, b) => s + b.share, 0);

/** Hero equity over the reported groups that pass `keep`, weighted by share. */
function eqOver(bs: Bucket[] | undefined, keep: (b: Bucket) => boolean): number | undefined {
  let w = 0;
  let e = 0;
  for (const b of bs ?? []) {
    if (b.eq === undefined || !keep(b)) continue;
    w += b.share;
    e += b.share * b.eq;
  }
  return w > 0 ? e / w : undefined;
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

function storyOf(r: StrategyResult, c: CoachFacts, spot: Spot): Story {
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
  // A check, judged by what the best bet would have done.
  const bet = bestBet(r);
  const s = bet ? c.actions[bet.id] : undefined;
  if (s?.eqFold !== undefined && s.eqCont !== undefined) {
    if (s.eqCont >= 0.55) return names(s.conts, losesTo) && shareOf(s.conts, losesTo) >= 0.15 ? 'check_value' : 'trap';
    if (s.eqFold >= 0.6) return madeHand(c.made) ? 'pot_control' : 'showdown_air';
  }
  return c.outs >= DRAW_OUTS ? 'free_card' : 'give_up';
}

/** The strongest play of another kind than the best (or another size when there is none). */
function closestOther(r: StrategyResult): ActionEval | undefined {
  const bestKind = actionKind(r.bestId);
  const others = r.actions.filter((a) => a.id !== r.bestId && a.id !== 'allin');
  return others.filter((a) => actionKind(a.id) !== bestKind).sort((a, b) => b.ev - a.ev)[0] ?? others.sort((a, b) => b.ev - a.ev)[0];
}

/** Stories whose "why" already says what the alternative does: no second sentence about it. */
function whyCoversAlt(story: Story, alt: ActionId): boolean {
  const ak = actionKind(alt);
  if (ak === 'aggressive' && ['pot_control', 'showdown_air', 'check_value', 'trap'].includes(story)) return true;
  return alt === 'call' && story === 'fold_realise';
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
  const story = storyOf(r, c, spot);
  const eq = (r.facts.heroEquity as number) ?? 0;
  const facing = spot.toCall > 0;

  // The bet whose folds and calls the explanation talks about.
  const refBet = actionKind(best.id) === 'aggressive' ? best : bestBet(r);
  const ref: CoachAction | undefined = refBet ? c.actions[refBet.id] : undefined;
  const missed = shareOf(c.villainRange, (b) => UNPAIRED.has(b.name));
  const behind = g.evLoss < 0.005 ? `level with ${noun(best)}` : `only ${bb(g.evLoss)}bb behind ${noun(best)}`;
  const lastVillain = [...spot.history].reverse().find((h) => h.street !== 'preflop' && h.seat !== spot.hero && h.action.kind !== 'check' && h.action.kind !== 'call');
  const facedRaise = facing && lastVillain?.action.kind === 'raise';
  const betPct = facing && spot.pot > spot.toCall ? Math.round((spot.toCall / (spot.pot - spot.toCall)) * 100) : 0;
  const vars: Vars = {
    hand: cardsText(spot.heroCards),
    cls: String(r.facts.heroHandClass ?? ''),
    villain,
    bestNoun: noun(best),
    Best: upper(noun(best)),
    gapBest: `${bb(Math.max(0, best.ev - Math.max(...r.actions.filter((a) => a.id !== best.id).map((a) => a.ev), -Infinity)))}bb`,
    chosen: gerund(chosen),
    Chosen: upper(gerund(chosen)),
    behind,
    bet: refBet ? `a ${sizeOf(refBet.label)} bet` : '',
    betAmt: refBet?.label.match(/\(([\d.]+bb)\)/)?.[1] ?? '',
    loss: bb(g.evLoss),
    f: pct(chosen.freq),
    eq: pct(eq),
    beat: pct(c.beatNow),
    needPct: r.facts.potOdds !== undefined ? pct(r.facts.potOdds as number) : '',
    vbetSize: betPct ? `${betPct}%` : '',
    vbets: facedRaise ? 'check-raises' : betPct ? `bets ${betPct}%` : '',
    vverb: facedRaise ? 'check-raises' : 'bets',
    vbetN: facedRaise ? 'check-raise' : betPct ? `${betPct}% bet` : '',
    hero: spot.hero,
    vrange: names(c.villainRange),
    missed: pct(missed),
    evCall: byId.get('call') ? bb(byId.get('call')!.ev) : '',
  };
  if (ref) {
    const eqFo = ref.eqFold !== undefined ? 100 - pct(ref.eqFold) : '';
    const beatFold = eqOver(ref.folds, beats);
    Object.assign(vars, {
      callers: names(ref.conts),
      callersBeat: names(ref.conts, beats),
      callersBehind: names(ref.conts, losesTo),
      behindShare: pct(shareOf(ref.conts, losesTo)),
      folders: names(ref.folds),
      folders2: names(ref.folds, undefined, 2),
      foldersBeat: names(ref.folds, beats),
      eqFoBeat: beatFold !== undefined ? 100 - pct(beatFold) : '',
      foldW: freqWords(ref.fold),
      fold: pct(ref.fold),
      eqC: ref.eqCont !== undefined ? pct(ref.eqCont) : '',
      eqF: ref.eqFold !== undefined ? pct(ref.eqFold) : '',
      eqFo,
    });
    // Value bets name the callers you beat; checks name the callers that beat you.
    if (story === 'value' || story === 'value_thin') {
      vars.callers = names(ref.conts, beats);
      const e = eqOver(ref.conts, beats);
      if (e !== undefined) vars.eqC = pct(e);
    }
    if (['pot_control', 'showdown_air', 'give_up', 'free_card'].includes(story)) {
      vars.callers = names(ref.conts, losesTo) || String(vars.callers);
      const e = eqOver(ref.conts, losesTo);
      if (e !== undefined) vars.eqC = pct(e);
    }
  }

  const pick = (group: Group, key: string, extra: Vars = {}): string => {
    // The opening line already gave the cost of the player's choice: don't repeat it.
    const variants = (group[key] ?? []).map((t) => (extra.noGap ? t.replace(/ \(\{gapWord\}\)/g, '') : t));
    const start = variants.length ? hash(`${seed}|${key}`) % variants.length : 0;
    for (let k = 0; k < variants.length; k++) {
      const t = fillStrict(variants[(start + k) % variants.length], { ...vars, ...extra });
      if (t) return t;
    }
    return '';
  };

  const main: string[] = [];
  // Sentences that can go when the card runs long, in the order they are dropped.
  const optional: { text: string; drop: number }[] = [];
  const opt = (text: string, drop: number): void => {
    if (!text) return;
    main.push(text);
    optional.push({ text, drop });
  };
  // 1. For a play that wasn't the best: what it cost, or that it's fine.
  const chosenKf = kindFreq(r.actions, chosen.id);
  if (g.grade === 'mistake') main.push(pick(P.open, g.evLoss < 0.1 && chosenKf < 0.05 ? 'mistake_small' : 'mistake'));
  else if (g.grade === 'acceptable') main.push(pick(P.open, chosen.freq >= 0.1 ? 'acceptable_mix' : 'acceptable_close'));

  // 2. Why the best play works with this hand on this board.
  const whyKey = story === 'fold_realise' ? (spot.hero === spot.opener ? 'fold_realise_ip' : madeHand(c.made) ? 'fold_realise_made' : 'fold_realise') : story;
  main.push(pick(P.why, whyKey) || pick(P.why, 'plain'));

  // 3. The alternative: the player's choice when it wasn't the best, else the closest other play.
  const alt = g.grade !== 'best' ? chosen : closestOther(r);
  // A deny bet that gets called by better hands: why it is small.
  const bets0 = r.actions.filter((a) => actionKind(a.id) === 'aggressive' && a.id !== 'allin');
  const smallest0 = [...bets0].sort((a, b) => sizeNum(a.label) - sizeNum(b.label))[0];
  if (story === 'deny' && ref?.eqCont !== undefined && ref.eqCont < 0.45 && !(g.grade !== 'best' && actionKind(chosen.id) === 'aggressive')) {
    // Only say the small size is better when the numbers say so: it beats every bigger size by
    // more than noise, and the solver rarely uses the bigger ones with this hand.
    const bigger = bets0.filter((a) => a.id !== best.id);
    const smallWins = best.id === smallest0?.id && bigger.length > 0 && bigger.every((a) => best.ev - a.ev > 0.02 && a.freq < 0.1);
    opt(pick(P.alt, smallWins ? 'deny_called_small' : 'deny_called'), 2);
  }
  if (alt && !whyCoversAlt(story, alt.id)) {
    const t = altSentence(r, c, story, best, alt, pick, facing, spot, g.grade !== 'best');
    if (g.grade === 'best') opt(t, 3);
    else main.push(t);
  }
  // Everything within a few cents: say so, and name the habit when the whole range plays one way.
  const evs = r.actions.filter((a) => a.id !== 'allin').map((a) => a.ev);
  const spread = Math.max(...evs) - Math.min(...evs);
  if (g.grade === 'best' && evs.length > 2 && spread <= 0.05) {
    const rangeBets = actionKind(best.id) === 'aggressive' && !facing && c.rangeAggr >= 0.9 && missed >= 0.6;
    opt(pick(P.alt, rangeBets ? 'close_range' : 'close', { spread: bb(spread), rangeWord: c.rangeAggr >= 0.98 ? 'every hand' : 'almost every hand' }), rangeBets ? 4 : 1);
  }

  // 4. The rule.
  const bets = r.actions.filter((a) => actionKind(a.id) === 'aggressive' && a.id !== 'allin');
  const smallest = [...bets].sort((a, b) => sizeNum(a.label) - sizeNum(b.label))[0];
  let ruleKey: string = whyKey;
  if (story === 'value') ruleKey = bets.length > 1 && best.id === smallest?.id && sizeNum(best.label) < 50 ? 'value_small' : bets.length > 1 && best.id !== smallest?.id ? 'value_big' : 'value';
  const flushCallers = ref?.conts.find((b) => b.name === 'flushes');
  if (story === 'value' && kindFreq(r.actions, 'check') >= 0.25 && flushCallers && flushCallers.share >= NAME_MIN) ruleKey = 'value_flush_mixed';
  if (actionKind(best.id) === 'aggressive' && !facing && c.rangeAggr >= 0.9 && missed >= 0.75 && sizeNum(best.label) < 50) ruleKey = 'range_bet';
  const rule = pick(P.rule, ruleKey) || pick(P.rule, story);

  // More detail: the other range by kind of hand, what each bet does, and the rare-play note.
  const more: string[] = [];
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
  // Capitalise every sentence (group names such as "hands with nothing" can start one).
  // Keep the card short: the paragraph and the rule together stay near 100 words.
  const words = (t: string): number => (t ? t.split(/\s+/).length : 0);
  const total = (): number => main.reduce((n, t) => n + words(t), 0) + words(rule);
  for (const o of [...optional].sort((a, b) => a.drop - b.drop)) {
    if (total() <= WORD_BUDGET) break;
    const idx = main.indexOf(o.text);
    if (idx >= 0) main.splice(idx, 1);
  }
  const caps = (t: string): string => upper(t).replace(/([.!?:;] )([a-z])/g, (_, p: string, ch: string) => (p.startsWith(':') || p.startsWith(';') ? p + ch : p + ch.toUpperCase()));
  return { main: main.filter(Boolean).map(caps), rule: caps(rule), more: more.map(caps) };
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
  const extra: Vars = { alt: noun(alt), Alt: upper(noun(alt)), AltG: upper(gerund(alt)), gapWord, ...(isChoice ? { noGap: 1 } : {}) };

  if (bk === 'aggressive' && ak === 'aggressive' && !facing) {
    // Another bet size.
    const sb = c.actions[best.id];
    const sa = c.actions[alt.id];
    if (!sb || !sa) return '';
    Object.assign(extra, { altFoldW: `${pct(sa.fold)}%`, bestFoldW: `${pct(sb.fold)}%` });
    if (gap <= 0.02 || mixedAlt) return pick(P.alt, 'size_tie', extra);
    const bigger = sizeNum(alt.label) > sizeNum(best.label);
    if (story === 'value' || story === 'value_thin') return pick(P.alt, bigger ? 'size_bigger_value' : 'size_smaller_value', extra);
    return pick(P.alt, bigger ? 'size_bigger' : 'size_smaller', extra);
  }
  if (mixedAlt) {
    // Part of the solver's mix: the case for it, not against it.
    if (ak === 'passive' && !facing) {
      const bet = bestBet(r);
      const fl = bet ? c.actions[bet.id]?.conts.find((b) => b.name === 'flushes') : undefined;
      if (fl && fl.share >= NAME_MIN) return pick(P.alt, 'mixed_check_flushes', { ...extra, flushShare: pct(fl.share) });
      return pick(P.alt, 'mixed_check', extra);
    }
    if (ak === 'aggressive' && !facing) {
      const s = c.actions[alt.id];
      if (s) return pick(P.alt, 'mixed_bet', { ...extra, altFoldW: freqWords(s.fold), altFolders: names(s.folds, undefined, 2) });
    }
    return pick(P.alt, 'mixed_other', extra);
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
    if (ak === 'aggressive') return pick(P.alt, story === 'trap' ? 'bet_vs_trap' : story === 'give_up' || story === 'free_card' ? 'bet_vs_giveup' : 'bet_vs_check', extra);
    return '';
  }
  // Facing a bet.
  if (alt.id === 'call' && story === 'fold_realise') return pick(P.alt, 'call_vs_fold_realise', extra);
  if (alt.id === 'fold' && story === 'call_ahead') return pick(P.alt, 'fold_vs_call_ahead', extra);
  if (alt.id === 'call' && (story === 'raise_bluff' || story === 'raise_deny')) return pick(P.alt, 'call_vs_raise_draw', extra);
  if (alt.id === 'fold' && story === 'draw_call') return pick(P.alt, 'fold_vs_call_draw', extra);
  const pair = `${ak}_vs_${bk === 'passive' ? 'call' : bk === 'fold' ? 'fold' : 'raise'}`;
  const key = (
    {
      fold_vs_call: 'fold_vs_call',
      passive_vs_fold: 'call_vs_fold',
      aggressive_vs_call: 'raise_vs_call',
      passive_vs_raise: 'call_vs_raise',
      fold_vs_raise: 'fold_vs_raise',
      aggressive_vs_fold: 'raise_vs_fold',
    } as Record<string, string>
  )[pair];
  return key ? pick(P.alt, key, extra) : '';
}
