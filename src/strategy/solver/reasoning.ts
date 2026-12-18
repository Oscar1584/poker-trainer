import { actionKind, kindFreq } from '../grade';
import type { ActionEval, ActionId, HandGroup, Reason } from '../types';

/*
 * Plain-language reasoning for solver answers: what job the hand is doing (value, protection,
 * bluff, pot control, ...) and why the other kinds of play are worse. Every sentence is chosen from
 * the solver's own numbers for this spot (who folds, who calls, the hand's equity against each part
 * of the other range), so the words can't argue with the answer. Where the solver mixes, the text
 * says so instead of inventing a reason for one side.
 */

/** What happens after one of the hero's bets or raises, against the hero's exact cards. */
export interface ResponseSignal {
  /** Share of the opponent's range that folds. */
  fold: number;
  /** Hero equity against the hands that continue (call or raise). */
  eqCont?: number;
  /** Hero equity against the hands that fold. */
  eqFold?: number;
}

export interface ReasoningInput {
  hero: string;
  villain: string;
  /** The opponent's last aggressive action, in words ("betting", "raising", "all-in"), when facing one. */
  villainAction: string;
  /** When facing a bet or raise: the share of the opponent's range that took this exact bet or raise. */
  villainAggrShare: number;
  heroIsRaiser: boolean;
  /** Facing a bet or raise (fold / call / raise) rather than check or bet. */
  facing: boolean;
  /** The hero acts last on this street, so a check ends it (free card). */
  checkEndsStreet: boolean;
  street: 'flop' | 'turn';
  boardType: string;
  hand: string;
  /** The hand has a pair or better (not just high cards or draws). */
  made: boolean;
  group: HandGroup;
  /** Equity against the opponent's whole range at this node. */
  heroEq: number;
  /** Clean outs to a straight or flush (0 = no real draw). */
  outs: number;
  rangeEq: number;
  heroNut: number;
  villainNut: number;
  /** Share of the hero's range that bets or raises here, and the most-used size label. */
  rangeAggr: number;
  rangeMainSize: string;
  potOdds?: number;
  /** All-in already, or facing one: no later betting. */
  noMoreBetting: boolean;
  actions: readonly ActionEval[];
  bestId: ActionId;
  signals: Record<string, ResponseSignal>;
  noise: number;
}

export interface WhyNot {
  key: string;
  vars: Record<string, string | number>;
  /** For a kind of play the solver makes only now and then: why it still makes it sometimes. */
  rare?: { key: string; vars: Record<string, string | number> };
}

/** A kind of play the solver uses at least this often (but less than 25%) is "now and then". */
const RARE_MIN = 0.02;

export interface Reasoning {
  reasons: Reason[];
  /** For every option other than the best: why it does worse, in words. */
  whyNot: Record<string, WhyNot>;
  /** The hand's job in one word (facts.handRole). */
  role: string;
}

/** Below this share for the best kind of play, the solver is mixing: no single reason is claimed. */
const MIXED = 0.7;

const pct = (x: number): number => Math.round(x * 100);
const isDraw = (i: ReasoningInput): boolean => i.outs >= 8 || i.group === 'draw';
const sizeOf = (label: string): number => parseFloat(label.match(/(\d+)%/)?.[1] ?? 'NaN');
const KIND_WORD: Record<string, string> = { fold: 'folds', passive: 'calls', aggressive: 'raises' };

/** "1 time in 4" for a price of 25%. */
export function oneIn(p: number): string {
  if (!(p > 0)) return 'a tiny share';
  const n = 1 / p;
  return n >= 1.9 ? `1 time in ${Math.round(n)}` : `${pct(p)}% of the time`;
}

const LOW_BOARDS = /^(low|middle|paired_low|monotone_low)/;

function boardReason(i: ReasoningInput): Reason {
  const sizeText = i.rangeAggr >= 0.1 && i.rangeMainSize ? `, mostly ${i.rangeMainSize}` : '';
  const vars = { hero: i.hero, villain: i.villain, aggr: pct(i.rangeAggr), sizeText, vAct: i.villainAction, vShare: pct(i.villainAggrShare) };
  const nutsBehind = i.villainNut > i.heroNut + 0.02;
  const key = (k: string): Reason => ({ key: k, level: 'short', vars });
  if (i.facing) {
    if (i.villainAggrShare >= 0.7) return key('range_why_facing_range_bet');
    if (i.rangeEq >= 0.5) return key('range_why_facing_weak_bettor');
    return key(nutsBehind ? 'range_why_facing_strong_bettor_nuts' : 'range_why_facing_strong_bettor');
  }
  if (!i.heroIsRaiser) return key(i.rangeEq >= 0.5 ? 'range_why_bb_first_ahead' : 'range_why_bb_first_behind');
  if (i.street === 'turn') return key(i.rangeEq >= 0.55 ? 'range_why_turn_ahead' : 'range_why_turn_behind');
  const low = LOW_BOARDS.test(i.boardType);
  if (i.rangeEq >= 0.55 && !low) return key(nutsBehind ? 'range_why_raiser_ahead_no_nuts' : 'range_why_raiser_ahead');
  if (i.rangeEq < 0.5 || (low && i.rangeAggr < 0.5)) return key('range_why_raiser_behind');
  if (low) return key('range_why_raiser_ahead_low');
  return key('range_why_even');
}

/** The hand's job, from the best kind of play and what the opponent does against it. */
function roleOf(i: ReasoningInput): string {
  const kind = actionKind(i.bestId);
  const sig = i.signals[i.bestId];
  if (kind === 'aggressive') {
    if ((sig?.eqCont ?? i.heroEq) >= 0.55) return 'value';
    if (isDraw(i)) return 'semibluff';
    if (sig?.eqFold !== undefined && sig.eqFold < 0.5) return 'bluff';
    return i.made && i.heroEq >= 0.5 ? 'protection' : 'deny';
  }
  if (kind === 'fold') return 'fold';
  if (i.bestId === 'call') {
    if (i.noMoreBetting) return 'call_allin';
    if (isDraw(i) && i.heroEq < 0.5) return 'draw_call';
    const canRaise = i.actions.some((a) => actionKind(a.id) === 'aggressive');
    if (i.heroEq >= 0.7 && canRaise) return 'slowplay';
    if (i.heroEq >= 0.5 && canRaise) return 'call_ahead';
    return 'bluff_catch';
  }
  // check
  if (i.heroEq >= 0.75) return 'trap';
  if (i.made && i.heroEq >= 0.4) return 'pot_control';
  return isDraw(i) ? 'free_card_draw' : 'give_up';
}

function bestOfOtherKinds(i: ReasoningInput): ActionEval[] {
  const bestKind = actionKind(i.bestId);
  const byKind = new Map<string, ActionEval>();
  for (const a of i.actions) {
    const k = actionKind(a.id);
    if (k === bestKind) continue;
    const cur = byKind.get(k);
    if (!cur || a.ev > cur.ev) byKind.set(k, a);
  }
  return [...byKind.values()].sort((a, b) => b.ev - a.ev);
}

function whyNotFor(i: ReasoningInput, role: string, alt: ActionEval, best: ActionEval): WhyNot {
  const w = whyNotCore(i, role, alt, best);
  const altKind = actionKind(alt.id);
  const kf = kindFreq(i.actions, alt.id);
  if (altKind === actionKind(best.id) || w.key === 'whynot_mixed' || kf < RARE_MIN || kf >= 0.25) return w;
  // Why the solver still makes this kind of play now and then: the balance it keeps.
  const key =
    alt.id === 'check'
      ? 'whyrare_check'
      : alt.id === 'fold'
        ? 'whyrare_fold'
        : alt.id === 'call'
          ? best.id === 'fold'
            ? 'whyrare_call_not_fold'
            : 'whyrare_call_not_raise'
          : i.facing
            ? 'whyrare_raise'
            : 'whyrare_bet';
  return { ...w, rare: { key, vars: { ...w.vars, kf: Math.max(1, pct(kf)) } } };
}

function whyNotCore(i: ReasoningInput, role: string, alt: ActionEval, best: ActionEval): WhyNot {
  const sig = i.signals[alt.id];
  const vars: Record<string, string | number> = {
    alt: alt.label,
    best: best.label,
    villain: i.villain,
    fold: pct(sig?.fold ?? 0),
    eqC: pct(sig?.eqCont ?? i.heroEq),
    eqF: pct(sig?.eqFold ?? 0),
    eq: pct(i.heroEq),
    need: i.potOdds !== undefined ? oneIn(i.potOdds) : '',
    f: pct(alt.freq),
  };
  const altKind = actionKind(alt.id);
  if (altKind === actionKind(best.id)) {
    // Another size of the same play.
    if (best.ev - alt.ev <= i.noise || alt.freq >= 0.25) return { key: 'whynot_size_tie', vars };
    const smaller = sizeOf(alt.label) < sizeOf(best.label) || (best.id === 'allin' && alt.id !== 'allin');
    if (role === 'value') return { key: smaller ? 'whynot_size_smaller_value' : 'whynot_size_bigger_value', vars };
    if (role === 'bluff' || role === 'semibluff' || role === 'deny') return { key: smaller ? 'whynot_size_smaller_bluff' : 'whynot_size_bigger_bluff', vars };
    return { key: 'whynot_size_other', vars };
  }
  // The solver plays this kind too, often enough: say so rather than argue against it.
  if (kindFreq(i.actions, alt.id) >= 0.25 && alt.freq >= 0.1) return { key: 'whynot_mixed', vars };
  if (alt.id === 'check') {
    if (role === 'value') return { key: i.checkEndsStreet ? 'whynot_check_value' : 'whynot_check_value_oop', vars };
    if (role === 'protection' || role === 'deny') return { key: i.checkEndsStreet ? 'whynot_check_protection' : 'whynot_check_protection_oop', vars };
    if (role === 'semibluff') return { key: 'whynot_check_semibluff', vars };
    if (role === 'bluff') return { key: 'whynot_check_bluff', vars };
    return { key: 'whynot_check_generic', vars };
  }
  if (altKind === 'aggressive' && !i.facing) {
    // Betting when checking is better.
    if (role === 'trap') return { key: 'whynot_bet_trap', vars };
    if (sig?.eqFold !== undefined && sig.eqCont !== undefined && sig.eqFold >= 0.6 && sig.eqCont < 0.5) return { key: 'whynot_bet_folds_worse', vars };
    if (sig?.eqCont !== undefined && sig.eqCont < 0.4 && (sig.eqFold === undefined || sig.eqFold >= 0.5)) return { key: 'whynot_bet_called_by_better', vars };
    return { key: 'whynot_bet_generic', vars };
  }
  if (alt.id === 'fold') return { key: 'whynot_fold', vars };
  if (alt.id === 'call') {
    if (best.id === 'fold') return { key: i.noMoreBetting ? 'whynot_call_should_fold_allin' : 'whynot_call_should_fold', vars };
    return { key: role === 'value' ? 'whynot_call_should_raise_value' : 'whynot_call_should_raise', vars };
  }
  // A raise when calling or folding is better.
  if (best.id === 'call' && sig?.eqFold !== undefined && sig.eqFold >= 0.6 && (sig.eqCont ?? 1) < 0.55) return { key: 'whynot_raise_folds_worse', vars };
  if (best.id === 'call' && role === 'slowplay') return { key: 'whynot_raise_slowplay', vars };
  return { key: best.id === 'fold' ? 'whynot_raise_should_fold' : 'whynot_raise_generic', vars };
}

export function solverReasoning(i: ReasoningInput): Reasoning {
  const best = i.actions.find((a) => a.id === i.bestId)!;
  const role = roleOf(i);
  const sig = i.signals[best.id];
  const kf = kindFreq(i.actions, best.id);
  const vars: Record<string, string | number> = {
    hand: i.hand,
    villain: i.villain,
    hero: i.hero,
    best: best.label,
    fold: pct(sig?.fold ?? 0),
    eqC: pct(sig?.eqCont ?? i.heroEq),
    eqF: pct(sig?.eqFold ?? 0),
    eq: pct(i.heroEq),
    need: i.potOdds !== undefined ? oneIn(i.potOdds) : '',
    needPct: i.potOdds !== undefined ? pct(i.potOdds) : 0,
    checkEnd: i.checkEndsStreet ? 'see the next card for free' : `see what ${i.villain} does`,
  };
  // For a check: the numbers of the best bet it was preferred to.
  let split = false;
  if (best.id === 'check') {
    const bet = i.actions.filter((a) => actionKind(a.id) === 'aggressive').sort((a, b) => b.ev - a.ev)[0];
    const s = bet ? i.signals[bet.id] : undefined;
    if (bet) Object.assign(vars, { bet: bet.label, fold: pct(s?.fold ?? 0), eqC: pct(s?.eqCont ?? i.heroEq), eqF: pct(s?.eqFold ?? 0) });
    split = s?.eqFold !== undefined && s.eqCont !== undefined && s.eqFold >= 0.6 && s.eqCont < 0.5;
  }

  let planKey: string;
  if (kf < MIXED) {
    // The solver mixes kinds of play with this hand.
    const kinds = new Map<string, number>();
    for (const a of i.actions) kinds.set(actionKind(a.id), (kinds.get(actionKind(a.id)) ?? 0) + a.freq);
    const parts = [...kinds].filter(([, f]) => f >= 0.05).sort((a, b) => b[1] - a[1]);
    vars.mix = parts
      .map(([k, f]) => `${i.facing ? KIND_WORD[k] : k === 'aggressive' ? 'bets' : 'checks'} ${pct(f)}%`)
      .join(' and ');
    planKey = i.facing ? 'why_mixed_facing' : 'why_mixed_bet';
  } else if (role === 'pot_control') planKey = split ? 'why_pot_control' : 'why_pot_control_plain';
  else if (role === 'fold') planKey = i.potOdds !== undefined && i.heroEq >= i.potOdds ? 'why_fold_realise' : 'why_fold';
  else planKey = `why_${role}`;

  const reasons: Reason[] = [boardReason(i), { key: planKey, level: 'short', vars }];
  const whyNot: Record<string, WhyNot> = {};
  for (const a of i.actions) if (a.id !== best.id) whyNot[a.id] = whyNotFor(i, role, a, best);
  // The strongest alternative of another kind gets a bullet of its own.
  const other = bestOfOtherKinds(i)[0];
  if (other) reasons.push({ key: whyNot[other.id].key, level: 'short', vars: whyNot[other.id].vars });
  return { reasons, whyNot, role: kf < MIXED ? `mixed_${role}` : role };
}
