import { amount } from './game';

/** One short block of an explanation: a title and its answer. */
export interface Point {
  title: string;
  text: string;
}

/**
 * What a player reads after answering: why the best play is right, what is wrong with (or fine
 * about) the other option, and one idea that works in other spots too. Numbers live in `detail`.
 */
export interface Explanation {
  headline: string;
  why: Point;
  /** The player's own choice, or the closest alternative when they chose the best play. */
  other?: Point;
  takeaway: string;
  /** The same spot with one card changed, to try after reading. */
  comparison?: { question: string; answer: string };
  detail: string[];
  caveats: string[];
}

export const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
export const percent = (x: number): number => Math.round(x * 100);
/** Joins the sentences that apply. */
export const sentences = (...parts: (string | false | undefined)[]): string => parts.filter(Boolean).join(' ');

const DOING: Record<string, string> = { bet: 'betting', raise: 'raising', go: 'going', '3-bet': '3-betting' };
/** "bet 33%" as "betting 33%". */
export function doing(verb: string): string {
  const [first, ...rest] = verb.split(' ');
  return [DOING[first] ?? `${first}ing`, ...rest].join(' ');
}

/** "about 40% of the time", with words at the extremes. */
export function often(x: number): string {
  if (x < 0.05) return 'almost never';
  return x > 0.95 ? 'almost always' : `about ${percent(x)}% of the time`;
}

const tenth = (x: number): number => Math.round(x * 10) / 10;
/** The break-even sum as a player does it at the table: "3.9 ÷ 17.6 = 22%". The total adds up to the amounts shown. */
export const breakEven = (risk: number, pot: number): string => `${amount(risk)} ÷ ${amount(tenth(risk) + tenth(pot))} = ${percent(risk / (pot + risk))}%`;
