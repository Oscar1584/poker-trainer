import templates from '../../../content/explanations/postflop.json';
import type { Explanation } from '../../session/types';
import { checkBackUndervalued, confidenceForChoice } from '../grade';
import { coachPostflop } from './coach';
import type { ActionEval, ActionId, GradeResult, Spot, StrategyResult } from '../types';

/*
 * Explanations for graded flop and turn decisions. Everything is rendered from the StrategyResult that
 * produced the grade (reasons, facts, EVs), so the text can never disagree with the grade.
 * Light module: templates only, no model code (it runs on the main thread).
 */

interface Templates {
  headline: Record<string, string>;
  reasons: Record<string, string>;
  yourChoice: Record<string, string>;
  caveats: Record<string, string>;
}
const T = templates as unknown as Templates;
/** Detail reasons of a solver answer kept under "More detail" next to the coach's text (the numbers). */
const SOLVER_NUMBERS = new Set(['solver_all_close_pure', 'range_solver', 'nut_solver', 'solver_hand_mix', 'solver_hand_pure', 'solver_range_mix', 'solver_evs']);

/** Replace {name} placeholders. Unknown names are left visible so missing data is easy to spot. */
export function fill(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));
}

const pct = (x: number): number => Math.round(x * 100);
const bb2 = (x: number): string => (Math.round(x * 100) / 100).toFixed(2);
const sizeWord = (label: string): string => label.match(/(\d+)%/)?.[1].concat('%') ?? label.toLowerCase();
const isBet = (id: ActionId): boolean => id.startsWith('bet:');
const isAggr = (id: ActionId): boolean => id.startsWith('bet:') || id.startsWith('raise:') || id === 'allin';

/** Explanation for a graded flop or turn decision. */
export function explainPostflop(result: StrategyResult, grade: GradeResult, spot: Spot): Explanation {
  const byId = new Map(result.actions.map((a) => [a.id, a]));
  const best = byId.get(grade.bestId)!;
  const chosen = byId.get(grade.chosen)!;
  const headline = fill(T.headline[grade.grade], { best: best.label, chosen: chosen.label, loss: bb2(grade.evLoss) });

  // Solver answers: a coach's explanation, with the numbers behind "More detail".
  const coach = coachPostflop(result, grade, spot);
  if (coach) {
    const numbers = result.reasons
      .filter((r) => r.level === 'detail' && SOLVER_NUMBERS.has(r.key) && T.reasons[r.key])
      .map((r) => fill(T.reasons[r.key], r.vars ?? {}));
    return { headline, short: [coach.main.join(' ')], rule: coach.rule || undefined, prose: true, detail: [...coach.more, ...numbers], yourChoice: '', caveats: solverCaveats(result, grade, spot) };
  }

  // Short bullets: range + nut advantage as one bullet, then the hand, the action and the villain.
  const shortParts: string[] = [];
  const detail: string[] = [];
  let advantage = '';
  for (const r of result.reasons) {
    const t = T.reasons[r.key];
    if (!t) continue;
    const text = fill(t, r.vars ?? {});
    if (r.level === 'short' && (r.key.startsWith('range_') || r.key.startsWith('nut_'))) {
      advantage = advantage ? `${advantage} ${text}` : text;
      continue;
    }
    (r.level === 'short' ? shortParts : detail).push(text);
  }
  const short = advantage ? [advantage, ...shortParts] : shortParts;

  const yourChoice = yourChoiceText(result, grade, spot, best, chosen);
  const caveats = result.source === 'solver' ? solverCaveats(result, grade, spot) : [
    T.caveats.model,
    checkBackUndervalued(result, grade) ? T.caveats.check_back_undervalued : T.caveats[`conf_${confidenceForChoice(result, grade, spot.pot)}`],
    spot.board.length === 4 ? T.caveats.river : '',
    T.caveats.unverified,
    T.caveats.buckets,
  ].filter(Boolean);
  return { headline, short: short.slice(0, 4), detail: [...short.slice(4), ...detail], yourChoice, caveats };
}

function solverCaveats(result: StrategyResult, grade: GradeResult, spot: Spot): string[] {
  const conf = confidenceForChoice(result, grade, spot.pot);
  const expl = (result.facts.solverExploitability as number | undefined) ?? 0;
  return [
    fill(T.caveats.solver, { expl: (Math.round(expl * 100) / 100).toString() }),
    conf === 'uncertain' ? T.caveats.conf_uncertain_solver : T.caveats[grade.grade === 'mistake' ? `conf_mistake_${conf}_solver` : `conf_${conf}_solver`],
    spot.board.length === 4 ? T.caveats.river_solver : '',
    T.caveats.unverified,
  ].filter(Boolean);
}

function yourChoiceText(result: StrategyResult, grade: GradeResult, spot: Spot, best: ActionEval, chosen: ActionEval): string {
  const f = result.facts;
  const villain = spot.hero === spot.opener ? 'BB' : spot.opener;
  const vr = result.aggregates?.villainResponse ?? {};
  const eqVsCall = (f.eqVsCall as Record<string, number> | undefined) ?? {};
  const vars: Record<string, string | number> = {
    chosen: chosen.label,
    best: best.label,
    loss: bb2(grade.evLoss),
    f: pct(chosen.freq),
    evChosen: bb2(chosen.ev),
    evBest: bb2(best.ev),
    eq: pct((f.heroEquity as number) ?? 0),
    potOdds: pct((f.potOdds as number) ?? 0),
    villain,
  };
  type WhyNotText = { key: string; vars: Record<string, string | number>; rare?: { key: string; vars: Record<string, string | number> } };
  const whyNot = (f.whyNot as Record<string, WhyNotText> | undefined)?.[chosen.id];
  if (result.source === 'solver' && grade.grade !== 'best' && whyNot && T.reasons[whyNot.key]) {
    const why = fill(T.reasons[whyNot.key], whyNot.vars);
    if (chosen.freq >= 0.25) {
      // Part of the solver's mix: a reason against it would only repeat that it earns about the same.
      const extra = whyNot.key === 'whynot_mixed' || whyNot.key === 'whynot_size_tie' ? '' : ` ${why}`;
      return fill(T.yourChoice.solver_choice_freq, { ...vars, why: extra });
    }
    // A play the solver makes only now and then: also say why it is in its strategy at all.
    const rare = whyNot.rare && T.reasons[whyNot.rare.key] ? ` ${fill(T.reasons[whyNot.rare.key], whyNot.rare.vars)}` : '';
    return fill(T.yourChoice.solver_choice, { ...vars, why: why + rare });
  }
  if (grade.grade === 'best') {
    const alt = result.actions.find((a) => a.id !== best.id);
    return alt ? fill(T.yourChoice.best_alt, { alt: alt.label, altLoss: bb2(best.ev - alt.ev) }) : T.yourChoice.best_only;
  }
  if (grade.grade === 'acceptable')
    return fill(chosen.freq >= 0.25 ? T.yourChoice[result.source === 'solver' ? 'acceptable_freq_solver' : 'acceptable_freq'] : T.yourChoice.acceptable_close, vars);
  const c = chosen.id;
  const b = best.id;
  let key = 'generic';
  if (c === 'fold' && b !== 'fold') key = 'fold_should_continue';
  else if (c === 'call' && b === 'fold') {
    // All-in (either player): no later betting, so equity counts in full. Otherwise name realisation only when the raw price was met.
    const stack = spot.stacks[spot.hero];
    const villainStack = spot.stacks[spot.hero === spot.opener ? 'BB' : spot.opener];
    const allIn = (stack !== undefined && spot.toCall >= stack - 1e-6) || (villainStack !== undefined && villainStack <= 1e-6);
    const metPrice = Math.round(((f.heroEquity as number) ?? 0) * 100) > Math.round(((f.potOdds as number) ?? 1) * 100);
    key = allIn ? 'call_should_fold_allin' : metPrice ? 'call_should_fold_real' : 'call_should_fold';
  }
  else if (c === 'check' && isAggr(b)) {
    key = f.handPlan === 'bluff' ? 'check_should_bluff' : 'check_should_bet';
    vars.fold = pct(vr[b]?.fold ?? 0);
  } else if (isAggr(c) && b === 'check') {
    vars.fold = pct(vr[c]?.fold ?? 0);
    const eqVsCont = f.eqVsCont as Record<string, number> | undefined;
    if (eqVsCont && eqVsCont[c] !== undefined) {
      key = 'bet_should_check_cont';
      vars.eqC = pct(eqVsCont[c]);
    } else {
      key = 'bet_should_check';
      vars.eqC = pct(eqVsCall[c] ?? (f.heroEquity as number) ?? 0);
    }
  } else if (isBet(c) && isBet(b)) {
    key = 'wrong_size';
    vars.foldChosen = pct(vr[c]?.fold ?? 0);
    vars.foldBest = pct(vr[b]?.fold ?? 0);
    vars.chosenSize = sizeWord(chosen.label);
    vars.bestSize = sizeWord(best.label);
  } else if ((c === 'call' || c === 'check') && isAggr(b)) key = 'passive_should_raise';
  else if (isAggr(c) && (b === 'call' || b === 'fold')) key = 'raise_should_not';
  return fill(T.yourChoice[key], vars);
}
