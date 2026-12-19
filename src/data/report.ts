/**
 * "Report a problem": builds the report a player can send from the app, and the pre-filled GitHub
 * issue link used when the report can't be sent directly.
 *
 * A report holds only what the player types plus details that help reproduce the problem: the app,
 * content and solver-data versions, the screen size and the spot (cards, board, action line, the
 * answer table). No device id, account, session or progress data is included.
 */
import solverData from '../../content/solver-data.json';
import version from '../../content/version.json';
import { cardToString } from '../core/cards';
import type { Feedback } from '../session/types';
import { historyLines, spotSummary } from './aiprompt';

export const REPO = 'Oscar1584/poker-trainer';
export const ISSUES_URL = `https://github.com/${REPO}/issues`;

export type ReportCategory = 'explanation' | 'solver' | 'bug' | 'suggestion' | 'other';

export const REPORT_CATEGORIES: readonly { id: ReportCategory; label: string; template: string }[] = [
  { id: 'explanation', label: 'Explanation not good', template: '1-explanation.yml' },
  { id: 'solver', label: 'Solver output not accurate enough', template: '2-solver.yml' },
  { id: 'bug', label: 'Bug', template: '3-bug.yml' },
  { id: 'suggestion', label: 'Suggestion', template: '4-suggestion.yml' },
  { id: 'other', label: 'Other', template: '5-other.yml' },
];

/** Limits shared with firestore.rules and the issue script. */
export const REPORT_LIMITS = { text: 3000, details: 1000, spot: 4000, title: 100 } as const;

/** A GitHub username: letters, digits and single hyphens, at most 39 characters. */
export const GITHUB_USER = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

export interface Report {
  category: ReportCategory;
  title: string;
  text: string;
  /** Optional GitHub username, without the @. */
  github?: string;
  details: string;
  /** The spot the report is about, when sent from an answered spot. */
  spot?: string;
}

declare const __APP_VERSION__: string;
export const APP_VERSION: string = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : 'dev';

const clip = (s: string, max: number): string => (s.length <= max ? s : s.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + '…');

export function categoryLabel(id: ReportCategory): string {
  return REPORT_CATEGORIES.find((c) => c.id === id)?.label ?? 'Other';
}

/** Versions and screen size. */
export function appDetails(screen?: { width: number; height: number }): string {
  const lines = [
    `App version: ${APP_VERSION}`,
    `Content version: ${(version as { contentVersion: string }).contentVersion}`,
    `Solver data: ${(solverData as { release: string | null }).release ?? 'none'}`,
  ];
  if (screen) lines.push(`Screen: ${screen.width}×${screen.height}`);
  return lines.join('\n');
}

const sign = (x: number): string => (x >= 0 ? '+' : '−') + Math.abs(x).toFixed(2);

/** The spot as text: readable lines first, then the exact spot data needed to replay it. */
export function spotDetails(fb: Feedback): string {
  const { presented, result, grade } = fb;
  const spot = presented.spot;
  const label = (id: string) => result.actions.find((a) => a.id === id)?.label ?? id;
  const lines = [
    spotSummary(spot),
    ...historyLines(spot),
    `Answer: ${result.source === 'solver' ? 'solver output' : result.source === 'chart' ? 'preflop chart' : 'estimate model'}, confidence ${result.confidence}`,
    `Options: ${result.actions.map((a) => `${a.label} ${sign(a.ev)}bb (${Math.round(a.freq * 100)}%)`).join(' | ')}`,
    `Chosen: ${label(grade.chosen)}, graded ${grade.grade}${grade.evLoss > 0 ? ` (−${grade.evLoss.toFixed(2)}bb)` : ''}. Best: ${label(grade.bestId)}.`,
    `Spot id: ${spot.id}`,
    `Spot data: ${JSON.stringify({
      node: spot.node,
      depth: spot.depth,
      opener: spot.opener,
      hero: spot.hero,
      cards: spot.heroCards.map(cardToString).join(''),
      board: spot.board.map(cardToString).join(''),
      history: spot.history,
    })}`,
  ];
  return clip(lines.join('\n'), REPORT_LIMITS.spot);
}

export interface ReportInput {
  category: ReportCategory;
  text: string;
  github?: string;
  feedback?: Feedback | null;
  screen?: { width: number; height: number };
}

export function buildReport(input: ReportInput): Report {
  const text = clip(input.text.trim(), REPORT_LIMITS.text);
  const first = text.split('\n')[0] ?? '';
  const github = input.github?.trim().replace(/^@/, '');
  return {
    category: input.category,
    title: clip(`${categoryLabel(input.category)}: ${first}`, REPORT_LIMITS.title),
    text,
    ...(github ? { github } : {}),
    details: clip(appDetails(input.screen), REPORT_LIMITS.details),
    ...(input.feedback ? { spot: spotDetails(input.feedback) } : {}),
  };
}

/** Problems that stop a report from being sent, in words; empty when it is fine. */
export function reportProblems(r: Report): string[] {
  const out: string[] = [];
  if (!r.text.trim()) out.push('Please describe the problem or idea.');
  for (const key of Object.keys(REPORT_LIMITS) as (keyof typeof REPORT_LIMITS)[]) {
    if ((r[key]?.length ?? 0) > REPORT_LIMITS[key]) out.push(`Report ${key} is too long.`);
  }
  if (r.github && !GITHUB_USER.test(r.github)) out.push('That GitHub username is not valid. Leave it empty to stay anonymous.');
  return out;
}

/** GitHub's new-issue URLs stop working past about 8,000 characters. */
const URL_MAX = 7500;

/** A link to a new issue with the report filled in (the player still submits it on GitHub). */
export function issueUrl(r: Report): string {
  const template = REPORT_CATEGORIES.find((c) => c.id === r.category)?.template ?? '5-other.yml';
  const make = (spot?: string, text = r.text) => {
    const q = new URLSearchParams({ template, title: r.title, problem: text, details: r.details });
    if (spot) q.set('spot', spot);
    return `${ISSUES_URL}/new?${q.toString()}`;
  };
  let url = make(r.spot);
  if (url.length > URL_MAX && r.spot) url = make(r.spot.split('\nSpot data:')[0]);
  if (url.length > URL_MAX) url = make(undefined);
  // Still too long: shorten the text until it fits (the full text is in the preview to copy).
  for (let n = r.text.length; url.length > URL_MAX && n > 50; ) {
    n = Math.floor(n * 0.75);
    url = make(undefined, clip(r.text, n));
  }
  return url;
}

/** Exactly what is sent, for the preview the player sees first. */
export function reportPreview(r: Report): string {
  return [
    `Title: ${r.title}`,
    `Category: ${categoryLabel(r.category)}`,
    `GitHub username: ${r.github ? `@${r.github}` : '(none, anonymous)'}`,
    '',
    r.text,
    '',
    ...(r.spot ? ['Spot:', r.spot, ''] : []),
    'App details:',
    r.details,
  ].join('\n');
}
