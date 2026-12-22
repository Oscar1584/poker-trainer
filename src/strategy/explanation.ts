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

const DOING: Record<string, string> = { bet: 'betting', raise: 'raising', go: 'going' };
/** "bet 33%" as "betting 33%". */
export function doing(verb: string): string {
  const [first, ...rest] = verb.split(' ');
  return [DOING[first] ?? `${first}ing`, ...rest].join(' ');
}

/** "about 3 times in 10", with words at the extremes. */
export function often(x: number): string {
  const tenths = Math.round(x * 10);
  if (tenths <= 0) return 'almost never';
  if (tenths >= 10) return 'almost always';
  return tenths === 1 ? 'about once in 10' : `about ${tenths} times in 10`;
}

/** Two chances to compare: in tenths when they are far apart, otherwise in percent. */
export function compareChances(have: number, need: number): { have: string; need: string } {
  const tenths = (x: number): number => Math.round(x * 10);
  if (Math.abs(tenths(have) - tenths(need)) >= 2 && tenths(need) > 0) return { have: often(have), need: often(need) };
  return { have: `about ${percent(have)}% of the time`, need: `about ${percent(need)}%` };
}
