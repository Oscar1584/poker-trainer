/**
 * "Copy for AI Review": a self-contained text describing one spot, the trainer's answer and the
 * player's choice, to paste into a chat for a second opinion. Also the spot-in-words helpers
 * the Markdown export and problem reports share.
 */
import { cardsText } from '../core/cards';
import { historyText } from '../session/historyText';
import { legalActions } from '../strategy/actions';
import { amount, configFor, villainOf } from '../strategy/game';
import { confidenceForChoice } from '../strategy/grade';
import type { ActionId, Confidence, Grade, NodeId, Spot, StrategyResult } from '../strategy/types';
import type { Feedback } from '../session/types';

/** Prompt length cap (characters). */
export const PROMPT_MAX_CHARS = 3500;
/** Longest text passed in a link; longer texts rely on the clipboard. */
export const URL_PREFILL_MAX_CHARS = 12_000;

export const NODE_NAMES: Record<NodeId, string> = {
  pf_rfi: 'preflop open or fold',
  pf_bb_vs_open: 'BB facing an open',
  flop_cbet: 'flop c-bet (checked to the raiser)',
  flop_bb_vs_cbet: 'BB facing a flop c-bet',
  flop_ip_vs_xr: 'raiser facing a flop check-raise',
  turn_barrel: 'turn barrel (after a flop bet and call)',
  turn_bb_vs_barrel: 'BB facing a turn barrel',
  turn_delay: 'turn delayed c-bet (flop checked through)',
  turn_bb_probe: 'BB turn probe (flop checked through)',
  turn_ip_vs_probe: 'raiser facing a turn probe',
  turn_ip_vs_xr: 'raiser facing a turn check-raise',
};

export const CONFIDENCE_TEXT: Record<Confidence, string> = {
  clear: 'clear-cut',
  standard: 'standard',
  close: 'close (either option is fine)',
  uncertain: 'rare spot (the line hardly ever happens with good play)',
};

const signed = (x: number): string => {
  const r = Math.round(x * 100) / 100;
  return (r > 0 ? '+' : r < 0 ? '−' : '') + Math.abs(r).toFixed(2);
};

/** Label of an action id in a spot, from the spot's own option list. */
export function actionLabelFor(spot: Spot, id: ActionId, result?: StrategyResult): string {
  const fromResult = result?.actions.find((a) => a.id === id)?.label;
  if (fromResult) return fromResult;
  try {
    const legal = legalActions(spot).find((a) => a.id === id);
    if (legal) return legal.label;
  } catch {
    // Unknown depth or malformed spot: fall back to the id.
  }
  return id;
}

/** One-line spot description: "BTN vs BB, flop c-bet. BTN holds A♠ K♦ on A♥ 7♣ 2♦." */
export function spotSummary(spot: Spot): string {
  const villain = villainOf(spot);
  const board = spot.board.length ? ` on ${cardsText(spot.board)}` : '';
  return `${spot.opener} vs ${spot.defender}, ${NODE_NAMES[spot.node] ?? spot.node}. ${spot.hero} (vs ${villain}) holds ${cardsText(spot.heroCards)}${board}.`;
}

const gradeText = (grade: Grade, evLoss: number): string =>
  grade === 'best' ? 'the best play' : `${grade === 'acceptable' ? 'acceptable' : 'a mistake'} (${evLoss.toFixed(2)}bb worse than the best play)`;

const pct = (x: number): string => `${Math.round(x * 100)}%`;

function factsLine(result: StrategyResult): string | null {
  const f = result.facts;
  const bits: string[] = [];
  if (typeof f.heroHandClass === 'string') bits.push(`my hand: ${f.heroHandClass}`);
  if (typeof f.heroEquity === 'number') bits.push(`my equity vs villain's range ${pct(f.heroEquity)}`);
  if (f.rangeEquity) bits.push(`range equity me ${pct(f.rangeEquity.hero)} / villain ${pct(f.rangeEquity.villain)}`);
  if (f.nutShare) bits.push(`share of the strongest hands me ${pct(f.nutShare.hero)} / villain ${pct(f.nutShare.villain)}`);
  if (typeof f.potOdds === 'number') bits.push(`pot odds ${pct(f.potOdds)}`);
  return bits.length ? `Trainer's facts: ${bits.join('; ')}.` : null;
}

/** Keeps a line within `max` characters. */
const clip = (s: string, max: number): string => (s.length <= max ? s : s.slice(0, max - 1).trimEnd() + '…');

/**
 * A self-contained prompt (at most PROMPT_MAX_CHARS characters) about one answered spot: the game
 * setting, positions, stacks, pot, board, hand, action so far, the trainer's options with EVs and
 * frequencies, its best answer, the grade, the player's choice and the explanation.
 */
export function spotReviewPrompt(feedback: Feedback): string {
  const { presented, result, grade, explanation } = feedback;
  const spot = presented.spot;
  const ctx = presented.context;
  const villain = villainOf(spot);
  const cfg = configFor(spot.depth);
  const effective = Math.min(...[spot.stacks[spot.hero], spot.stacks[villain]].filter((x): x is number => typeof x === 'number'));
  const spr = presented.table?.spr ?? (spot.board.length && Number.isFinite(effective) && spot.pot > 0 ? effective / spot.pot : undefined);

  const setting =
    `Game: 8-max MTT, everyone starts with ${spot.depth}bb. Blinds ${cfg.blinds.sb}/${cfg.blinds.bb} ` +
    `with a ${cfg.ante.amount}bb big-blind ante paid by the BB. Opens are ${amount((cfg.openSize as Record<string, number>)[spot.opener])}bb. ` +
    (spot.node.startsWith('pf_') ? '' : `Single-raised pot: ${spot.opener} opened and the BB called, so ${spot.opener} is in position.`);

  const roleWord = spot.hero === spot.opener ? 'the preflop raiser' : 'the big blind';
  const boardName = [ctx.boardTypeName, ctx.turnTagName ? `turn: ${ctx.turnTagName}` : ''].filter(Boolean).join(', ');
  const head: string[] = [
    "I'm studying 30bb MTT poker with a trainer app and want a second opinion on one spot.",
    '',
    setting.trim(),
    `Spot: ${ctx.matchup}, ${NODE_NAMES[spot.node] ?? spot.node}.${ctx.conceptName ? ` Trainer's concept: ${ctx.conceptName}.` : ''}`,
    `Me: ${spot.hero} (${roleWord}) with ${cardsText(spot.heroCards)}. Villain: ${villain}.`,
  ];
  if (spot.board.length) head.push(`Board: ${cardsText(spot.board)}${boardName ? ` (${boardName})` : ''}.`);
  const history = historyText(spot);
  head.push('Action so far:', ...history.map((l) => `- ${l}`));
  const stacks = [spot.hero, villain]
    .filter((s) => typeof spot.stacks[s] === 'number')
    .map((s) => `${s} ${amount(spot.stacks[s]!)}bb`)
    .join(', ');
  head.push(
    `Now: pot ${amount(spot.pot)}bb, ${spot.toCall > 0 ? `${amount(spot.toCall)}bb to call` : 'nothing to call'}. Stacks behind: ${stacks}.` +
      (spr !== undefined ? ` SPR ${spr.toFixed(1)}.` : ''),
  );

  const label =
    result.source === 'solver' ? 'from solver output' : "the answer comes from the trainer's preflop chart; EVs are rough estimates, not solver output";
  const options: string[] = ['', `Trainer's options (EV in bb vs folding now, frequency; ${label}):`];
  for (const a of result.actions) {
    options.push(`- ${a.label}: EV ${signed(a.ev)}, ${pct(a.freq)}${a.id === result.bestId ? ' (best)' : ''}`);
  }
  const bestLabel = actionLabelFor(spot, result.bestId, result);
  const chosenLabel = actionLabelFor(spot, grade.chosen, result);
  options.push(`Trainer's best answer: ${bestLabel}. Confidence: ${CONFIDENCE_TEXT[confidenceForChoice(result, grade)]}.`);
  options.push(`My choice: ${chosenLabel}, graded ${gradeText(grade.grade, grade.evLoss)}.`);
  const facts = factsLine(result);

  const ask = [
    '',
    'Explain why the best play is right, whether you agree with the trainer, and what concept I should learn; be concrete.',
  ];

  const points = [explanation.why, ...(explanation.other ? [explanation.other] : []), { title: 'Takeaway', text: explanation.takeaway }];
  const explain = points.map((p) => `- ${p.title}${p.title.endsWith('?') ? '' : ':'} ${clip(p.text, 640)}`);
  const build = (factsOn: boolean, bullets: string[]): string =>
    [
      ...head,
      ...options,
      ...(factsOn && facts ? [facts] : []),
      ...(bullets.length ? ["Trainer's explanation:", ...bullets] : []),
      ...ask,
    ].join('\n');

  // Shorten in steps until the text fits: drop facts, then explanation bullets from the end.
  let bullets = explain;
  let text = build(true, bullets);
  if (text.length > PROMPT_MAX_CHARS) text = build(false, bullets);
  while (text.length > PROMPT_MAX_CHARS && bullets.length > 0) {
    bullets = bullets.slice(0, -1);
    text = build(false, bullets);
  }
  if (text.length > PROMPT_MAX_CHARS) {
    // Only a pathological spot gets here; keep the ask at the end.
    const tail = ask.join('\n');
    text = text.slice(0, PROMPT_MAX_CHARS - tail.length - 2).trimEnd() + '…\n' + tail;
  }
  return text;
}

export interface PlatformEnv {
  userAgent: string;
  platform?: string;
  maxTouchPoints?: number;
}

export type ClientPlatform = 'windows' | 'mac' | 'ios' | 'android' | 'other';

export function detectPlatform(env: PlatformEnv): ClientPlatform {
  const ua = env.userAgent || '';
  const platform = env.platform || '';
  if (/iPhone|iPad|iPod/i.test(ua) || /iPhone|iPad|iPod/i.test(platform)) return 'ios';
  if (/Android/i.test(ua)) return 'android';
  // iPadOS reports a Mac user agent; only touch support tells it apart.
  if (/Macintosh|Mac OS X/i.test(ua) || /^Mac/i.test(platform)) return (env.maxTouchPoints ?? 0) > 1 ? 'ios' : 'mac';
  if (/Windows/i.test(ua) || /^Win/i.test(platform)) return 'windows';
  return 'other';
}

function defaultEnv(): PlatformEnv | null {
  if (typeof navigator === 'undefined' || typeof navigator.userAgent !== 'string') return null;
  return { userAgent: navigator.userAgent, platform: navigator.platform, maxTouchPoints: navigator.maxTouchPoints };
}

/**
 * Links that open a new chat to review the text in. It is on the clipboard too, for the ones that
 * open empty.
 * - Claude: the desktop app with the text filled in on Windows and macOS (long texts open an empty
 *   chat), the web app elsewhere.
 * - ChatGPT: the web app with the text filled in.
 * - Gemini: an empty chat, because its links can't carry text.
 */
export function reviewChats(text: string, env: PlatformEnv | null = defaultEnv()): { label: string; url: string }[] {
  const query = text.length <= URL_PREFILL_MAX_CHARS ? '?q=' + encodeURIComponent(text) : '';
  const platform = env && detectPlatform(env);
  const desktop = platform === 'windows' || platform === 'mac';
  return [
    { label: 'Claude', url: desktop ? `claude://claude.ai/new${query}` : 'https://claude.ai/new' },
    { label: 'ChatGPT', url: `https://chatgpt.com/${query}` },
    { label: 'Gemini', url: 'https://gemini.google.com/app' },
  ];
}
