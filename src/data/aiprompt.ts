/**
 * "Copy for AI Review": a self-contained text describing one spot, the trainer's answer and the
 * player's choice, to paste into a chat for a second opinion. Also the spot-in-words helpers the
 * Markdown export shares.
 */
import { rankOf, suitOf, RANKS, SUIT_SYMBOLS, type Card } from '../core/cards';
import { legalActions } from '../strategy/actions';
import { applyAction, configFor, initialState, villainOf, type ChipState } from '../strategy/game';
import type { ActionId, Confidence, Grade, HistoryItem, NodeId, Spot, StrategyResult, Street } from '../strategy/types';
import type { Feedback } from '../session/types';

/** Prompt length cap (characters). */
export const PROMPT_MAX_CHARS = 3500;
/** Longest text passed in a desktop-app link; longer texts rely on the clipboard. */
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
  uncertain: 'uncertain (the model is extrapolating here)',
};

/** "A♠" (ten as "T"). */
export const cardText = (c: Card): string => RANKS[rankOf(c)] + SUIT_SYMBOLS[suitOf(c)];
export const cardsText = (cs: readonly Card[], sep = ' '): string => cs.map(cardText).join(sep);

/** Number in bb with at most one decimal: 2.2, 27.8, 3. */
export const bb = (x: number): string => {
  const r = Math.round(x * 10) / 10;
  return Number.isInteger(r) ? r.toFixed(0) : r.toFixed(1);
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

const STREET_NAMES: Record<Street, string> = { preflop: 'Preflop', flop: 'Flop', turn: 'Turn', river: 'River' };

function streetBoard(spot: Spot, street: Street): Card[] {
  if (street === 'flop') return spot.board.slice(0, 3);
  if (street === 'turn') return spot.board.slice(3, 4);
  if (street === 'river') return spot.board.slice(4, 5);
  return [];
}

function describeItem(h: HistoryItem, before: ChipState, after: ChipState): string {
  const already = before.street === h.street ? (before.streetBets[h.seat] ?? 0) : 0;
  const put = (after.streetBets[h.seat] ?? 0) - already;
  const total = after.streetBets[h.seat] ?? 0;
  const potBefore = before.pot;
  switch (h.action.kind) {
    case 'fold':
      return `${h.seat} folds`;
    case 'check':
      return `${h.seat} checks`;
    case 'call':
      return `${h.seat} calls ${bb(put)}bb`;
    case 'bet':
      return `${h.seat} bets ${bb(total)}bb (${Math.round((total / potBefore) * 100)}% pot)`;
    case 'raise':
      if (h.street === 'preflop' && h.action.size === 'open') return `${h.seat} opens to ${bb(total)}bb`;
      if (h.street === 'preflop' && h.action.size === '3bet') return `${h.seat} 3-bets to ${bb(total)}bb`;
      return `${h.seat} raises to ${bb(total)}bb`;
    case 'allin':
      return `${h.seat} goes all-in (${bb(total)}bb)`;
  }
}

/**
 * The action so far in words, one line per street, e.g.
 * "Preflop: folds to BTN, BTN opens to 2.2bb, BB calls 1.2bb" and
 * "Flop A♥ 7♣ 2♦ (pot 5.9bb): BB checks". The street the hero is on gets a line even when nobody
 * has acted on it yet.
 */
export function historyLines(spot: Spot): string[] {
  let st: ChipState;
  try {
    st = initialState(configFor(spot.depth));
  } catch {
    return [];
  }
  const lines: string[] = [];
  let street: Street | null = null;
  let parts: string[] = [];
  let header = '';
  // Preflop folds are collapsed: one fold is named, a run of folds becomes "folds to X".
  let folds: string[] = [];
  const foldText = (next: string): string => (folds.length === 1 ? `${folds[0]} folds` : `folds to ${next}`);
  const flush = () => {
    if (folds.length) parts.push(foldText(spot.hero));
    folds = [];
    if (street) lines.push(`${header}: ${parts.length ? parts.join(', ') : 'no action yet'}`);
    parts = [];
  };
  for (const h of spot.history) {
    if (h.street !== street) {
      flush();
      street = h.street;
      const board = streetBoard(spot, h.street);
      // The pot at the start of a postflop street holds every earlier bet.
      header = h.street === 'preflop' ? 'Preflop' : `${STREET_NAMES[h.street]} ${cardsText(board)} (pot ${bb(st.pot)}bb)`;
    }
    const next = applyAction(st, h);
    if (h.street === 'preflop' && h.action.kind === 'fold') {
      folds.push(h.seat);
    } else {
      if (folds.length) parts.push(foldText(h.seat));
      folds = [];
      parts.push(describeItem(h, st, next));
    }
    st = next;
  }
  flush();
  const heroStreet: Street = spot.board.length === 0 ? 'preflop' : spot.board.length === 3 ? 'flop' : spot.board.length === 4 ? 'turn' : 'river';
  if (heroStreet !== street) {
    const board = streetBoard(spot, heroStreet);
    lines.push(
      heroStreet === 'preflop'
        ? `Preflop: ${spot.hero} is first to act`
        : `${STREET_NAMES[heroStreet]} ${cardsText(board)} (pot ${bb(spot.pot)}bb): ${spot.hero} to act first`,
    );
  }
  return lines;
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
 * frequencies, its best answer, the grade, the player's choice and the short explanation.
 */
export function spotReviewPrompt(feedback: Feedback): string {
  const { presented, result, grade, explanation } = feedback;
  const spot = presented.spot;
  const ctx = presented.context;
  const villain = villainOf(spot);
  let cfg: ReturnType<typeof configFor> | null = null;
  try {
    cfg = configFor(spot.depth);
  } catch {
    cfg = null;
  }
  const open = cfg ? (cfg.openSize as Record<string, number>)[spot.opener] : undefined;
  const effective = Math.min(...[spot.stacks[spot.hero], spot.stacks[villain]].filter((x): x is number => typeof x === 'number'));
  const spr = presented.table?.spr ?? (spot.board.length && Number.isFinite(effective) && spot.pot > 0 ? effective / spot.pot : undefined);
  const isChart = result.source === 'chart';
  const isSolver = result.source === 'solver';

  const setting =
    `Game: 8-max MTT, everyone starts with ${spot.depth}bb. Blinds ${cfg ? `${cfg.blinds.sb}/${cfg.blinds.bb}` : '0.5/1'} ` +
    `with a ${cfg ? cfg.ante.amount : 1}bb big-blind ante paid by the BB. Opens are ${open !== undefined ? bb(open) : '2.2'}bb. ` +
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
  const history = historyLines(spot);
  head.push('Action so far:', ...history.map((l) => `- ${l}`));
  const stacks = [spot.hero, villain]
    .filter((s) => typeof spot.stacks[s] === 'number')
    .map((s) => `${s} ${bb(spot.stacks[s]!)}bb`)
    .join(', ');
  head.push(
    `Now: pot ${bb(spot.pot)}bb, ${spot.toCall > 0 ? `${bb(spot.toCall)}bb to call` : 'nothing to call'}. Stacks behind: ${stacks}.` +
      (spr !== undefined ? ` SPR ${spr.toFixed(1)}.` : ''),
  );

  const label = isSolver
    ? 'from solver output'
    : isChart
      ? "the answer comes from the trainer's preflop chart; EVs are rough estimates from the trainer's model, not solver output"
      : "estimates from the trainer's model, not solver output";
  const options: string[] = ['', `Trainer's options (EV in bb vs folding now, frequency; ${label}):`];
  for (const a of result.actions) {
    options.push(`- ${a.label}: EV ${signed(a.ev)}, ${pct(a.freq)}${a.id === result.bestId ? ' (best)' : ''}`);
  }
  const bestLabel = actionLabelFor(spot, result.bestId, result);
  const chosenLabel = actionLabelFor(spot, grade.chosen, result);
  options.push(`Trainer's best answer: ${bestLabel}. Confidence: ${CONFIDENCE_TEXT[result.confidence]}.`);
  options.push(`My choice: ${chosenLabel}, graded ${gradeText(grade.grade, grade.evLoss)}.`);
  const facts = factsLine(result);

  const ask = [
    '',
    'Explain why the best play is right, whether you agree with the trainer, and what concept I should learn; be concrete.',
  ];

  const explain = [...explanation.short, ...(explanation.rule ? [`Rule: ${explanation.rule}`] : [])].map((s) => `- ${clip(s, 640)}`);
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
 * Link that opens a new chat:
 * - Windows / macOS desktop: the desktop app with the text prefilled (texts up to 12,000
 *   characters; longer ones open an empty chat and rely on the clipboard).
 * - iOS / Android: the web app; prefill is not reliable there, so the clipboard is the main path.
 * - Anything else (or no navigator): null.
 */
export function openClaudeUrl(text: string, env: PlatformEnv | null = defaultEnv()): string | null {
  if (!env) return null;
  switch (detectPlatform(env)) {
    case 'windows':
    case 'mac':
      return text.length <= URL_PREFILL_MAX_CHARS ? 'claude://claude.ai/new?q=' + encodeURIComponent(text) : 'claude://claude.ai/new';
    case 'ios':
    case 'android':
      return 'https://claude.ai/new';
    default:
      return null;
  }
}
