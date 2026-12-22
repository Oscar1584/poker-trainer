import { describe, expect, it, vi, afterEach } from 'vitest';
import { bandPath, barScale, dailySeries, linePath, linearScale, niceStep, niceTicks, spreadIndices, tickLabel } from '../src/ui/chart';
import {
  accuracy,
  bucketLabel,
  dateRange,
  fmtAgo,
  fmtBB,
  fmtClock,
  fmtLoss,
  fmtPct,
  fmtSigned,
  humanize,
  lossTrendDirection,
  toDateInput,
} from '../src/ui/format';
import { answerDoubt, conceptLabelFromDims, heroMatchup, matchupName, sourceLabel } from '../src/ui/names';
import { parseHash } from '../src/ui/router';
import { DEFAULT_SETTINGS, sanitizeSettings, toast, toastStore, dismissToast } from '../src/ui/store';

describe('table bars', () => {
  const typical = [13.3, 40.8, 4.2, 3.7, 23.9, 48.8].map((value) => ({ value, n: 12 }));
  const costly = { value: 807, n: 1 };
  it('fill at the largest value when nothing stands out', () => {
    expect(barScale([{ value: 10, n: 20 }, { value: 25, n: 20 }])).toBe(25);
  });
  it('are not shrunk by short, costly sessions, however many there are', () => {
    for (const count of [1, 2, 5, 20]) expect(barScale([...typical, ...Array(count).fill(costly)]), `${count} sessions`).toBeLessThan(75);
    expect(barScale([{ value: 13.3, n: 12 }, costly, costly])).toBeCloseTo(39.9);
  });
  it('handle tables without a loss', () => {
    expect(barScale([])).toBe(0);
    expect(barScale([{ value: 0, n: 5 }])).toBe(0);
  });
});

describe('format', () => {
  it('formats bb amounts without trailing zeros', () => {
    expect(fmtBB(5.9)).toBe('5.9');
    expect(fmtBB(27.8)).toBe('27.8');
    expect(fmtBB(2)).toBe('2');
    expect(fmtBB(1.95)).toBe('2');
    expect(fmtBB(-0.04)).toBe('0');
    expect(fmtBB(NaN)).toBe('–');
  });
  it('formats signed EVs with a real minus sign', () => {
    expect(fmtSigned(1.234)).toBe('+1.23');
    expect(fmtSigned(-0.4)).toBe('\u22120.40');
    expect(fmtSigned(0.001)).toBe('0.00');
    expect(fmtSigned(-0.001)).toBe('0.00');
  });
  it('formats EV loss', () => {
    expect(fmtLoss(0)).toBe('0bb');
    expect(fmtLoss(0.004)).toBe('0bb');
    expect(fmtLoss(0.42)).toBe('\u22120.42bb');
  });
  it('formats percentages', () => {
    expect(fmtPct(0.62)).toBe('62%');
    expect(fmtPct(0.001)).toBe('<1%');
    expect(fmtPct(0)).toBe('0%');
    expect(fmtPct(0.1234, 1)).toBe('12.3%');
  });
  it('formats clocks', () => {
    expect(fmtClock(0)).toBe('0:00');
    expect(fmtClock(65_000)).toBe('1:05');
    expect(fmtClock(3_725_000)).toBe('1:02:05');
    expect(fmtClock(-5000)).toBe('0:00');
  });
  it('formats relative times', () => {
    const now = 1_000_000_000_000;
    expect(fmtAgo(now - 10_000, now)).toBe('just now');
    expect(fmtAgo(now - 5 * 60_000, now)).toBe('5 min ago');
    expect(fmtAgo(now - 3 * 3_600_000, now)).toBe('3 h ago');
    expect(fmtAgo(now - 3 * 86_400_000, now)).toBe('3 days ago');
  });
  it('builds inclusive local date ranges and swaps reversed inputs', () => {
    const r = dateRange('2026-12-01', '2026-12-03')!;
    expect(new Date(r.from).getHours()).toBe(0);
    expect(new Date(r.from).getDate()).toBe(1);
    expect(new Date(r.to).getDate()).toBe(3);
    expect(new Date(r.to).getHours()).toBe(23);
    expect(new Date(r.to).getMilliseconds()).toBe(999);
    const s = dateRange('2026-12-03', '2026-12-01')!;
    expect(s).toEqual(r);
    expect(dateRange('', '2026-12-01')).toBeNull();
    expect(toDateInput(r.from)).toBe('2026-12-01');
  });
  it('computes accuracy and trend direction', () => {
    expect(accuracy(5, 3, 10)).toBe(0.8);
    expect(accuracy(0, 0, 0)).toBeNull();
    expect(lossTrendDirection(20, 12)).toBe('down');
    expect(lossTrendDirection(12, 20)).toBe('up');
    expect(lossTrendDirection(12, 12.2)).toBe('flat');
  });
  it('labels stats buckets', () => {
    expect(bucketLabel('2026-12-16', 'day')).toBe('16 Dec');
    expect(bucketLabel('2026-12-14', 'week')).toBe('w 14 Dec');
    expect(bucketLabel('2026-12', 'month')).toBe('Dec 26');
  });
  it("names the matchup from the hero's side", () => {
    expect(heroMatchup({ node: 'flop_cbet', position: 'BTN', matchup: 'BTNvBB' })).toBe('BTN vs BB');
    expect(heroMatchup({ node: 'pf_bb_vs_open', position: 'BB', matchup: 'UTGvBB' })).toBe('BB vs UTG');
    expect(heroMatchup({ node: 'pf_rfi', position: 'HJ', matchup: 'HJvBB' })).toBe('HJ opening');
  });
  it('humanizes ids and matchups', () => {
    expect(humanize('middle_connected_twotone')).toBe('Middle connected twotone');
    expect(matchupName('BTNvBB')).toBe('BTN vs BB');
    expect(conceptLabelFromDims({ matchup: 'UTGvBB', node: 'flop_cbet', boardType: 'ace_high_rainbow', handGroup: 'air' })).toBe(
      'UTG vs BB · Flop c-bet · Ace high rainbow · air',
    );
  });
  it('labels answer sources honestly', () => {
    expect(sourceLabel({ source: 'chart', node: 'pf_bb_vs_open' })).toMatch(/unverified/);
    expect(sourceLabel({ source: 'chart', node: 'pf_rfi' })).toMatch(/^Chart answer/);
    expect(sourceLabel({ source: 'solver', node: 'flop_cbet' })).toBe('Solver output');
  });

  it('notes only answers that are less certain than usual', () => {
    expect(answerDoubt('clear', 'solver')).toBeNull();
    expect(answerDoubt('standard', 'chart', true)).toBeNull();
    expect(answerDoubt('uncertain', 'solver')?.label).toBe('Rare spot');
    expect(answerDoubt('close', 'solver')?.help).toMatch(/mixes/);
    expect(answerDoubt('close', 'solver', true)?.help).toMatch(/not at this size/);
    expect(answerDoubt('close', 'chart', true)?.help).toMatch(/outside the accepted answers/);
  });
});

describe('chart maths', () => {
  it('maps linearly and handles a zero-width domain', () => {
    const s = linearScale([0, 10], [100, 200]);
    expect(s(0)).toBe(100);
    expect(s(5)).toBe(150);
    expect(s(10)).toBe(200);
    expect(linearScale([3, 3], [0, 100])(3)).toBe(50);
    const inv = linearScale([0, 1], [200, 0]); // SVG y grows downwards
    expect(inv(1)).toBe(0);
  });
  it('picks nice steps', () => {
    expect(niceStep(100, 5)).toBe(20);
    expect(niceStep(1, 4)).toBe(0.25);
    expect(niceStep(37, 5)).toBe(10);
    expect(niceStep(0, 5)).toBe(1);
  });
  it('expands axes to nice ticks that cover the data', () => {
    const a = niceTicks(1432, 1611, 5);
    expect(a.min).toBeLessThanOrEqual(1432);
    expect(a.max).toBeGreaterThanOrEqual(1611);
    expect(a.ticks[0]).toBe(a.min);
    expect(a.ticks[a.ticks.length - 1]).toBe(a.max);
    for (let i = 1; i < a.ticks.length; i++) expect(a.ticks[i] - a.ticks[i - 1]).toBeCloseTo(a.step);
    const flat = niceTicks(1500, 1500);
    expect(flat.min).toBeLessThan(1500);
    expect(flat.max).toBeGreaterThan(1500);
    const zero = niceTicks(0, 0);
    expect(zero.min).toBeLessThan(0);
    const bad = niceTicks(NaN, 3);
    expect(bad.ticks).toEqual([0, 1]);
  });
  it('labels ticks with just enough decimals', () => {
    expect(tickLabel(1500, 50)).toBe('1500');
    expect(tickLabel(2.5, 2.5)).toBe('2.5');
    expect(tickLabel(0.25, 0.25)).toBe('0.25');
    expect(tickLabel(-0, 1)).toBe('0');
  });
  it('builds paths and breaks lines at gaps', () => {
    expect(linePath([{ x: 0, y: 0 }, { x: 10, y: 5 }])).toBe('M0 0L10 5');
    expect(linePath([{ x: 0, y: 0 }, { x: 5, y: NaN }, { x: 10, y: 5 }])).toBe('M0 0M10 5');
    expect(bandPath([0, 10], [1, 2], [5, 6])).toBe('M0 1L10 2L10 6L0 5Z');
    expect(bandPath([], [], [])).toBe('');
  });
  it('spreads label indices keeping both ends', () => {
    expect(spreadIndices(3, 5)).toEqual([0, 1, 2]);
    const idx = spreadIndices(100, 5);
    expect(idx[0]).toBe(0);
    expect(idx[idx.length - 1]).toBe(99);
    expect(idx.length).toBe(5);
  });
});

describe('router and settings', () => {
  it('parses hash routes with queries', () => {
    expect(parseHash('').name).toBe('home');
    expect(parseHash('#/').name).toBe('home');
    expect(parseHash('#/stats?tab=ev').name).toBe('stats');
    expect(parseHash('#/stats?tab=ev').query.get('tab')).toBe('ev');
    expect(parseHash('#/help?s=sync').query.get('s')).toBe('sync');
    expect(parseHash('#/stats?x=a?b').query.get('x')).toBe('a?b');
    expect(parseHash('#/nope').name).toBe('home');
  });
  it('sanitizes stored settings', () => {
    expect(sanitizeSettings(null)).toEqual(DEFAULT_SETTINGS);
    const s = sanitizeSettings({ theme: 'light', fourColor: true, newPerDay: '12', defaultMode: 'rated', spots: 9999, modules: ['preflop', 3] });
    expect(s.theme).toBe('light');
    expect(s.fourColor).toBe(true);
    expect(s.defaultMode).toBe('rated');
    expect(s.modules).toEqual(DEFAULT_SETTINGS.modules);
    // Removed settings (session length, new concepts per day) are dropped.
    expect('newPerDay' in s || 'spots' in s).toBe(false);
    expect(sanitizeSettings({ theme: 'pink' }).theme).toBe('dark');
    expect(DEFAULT_SETTINGS.defaultStyle).toBe('quick');
  });
});

describe('dailySeries', () => {
  const DAY = 86_400_000;
  const now = Date.UTC(2026, 11, 18, 15); // 18 Dec, 15:00 UTC
  const at = (daysAgo: number, hour: number) => Date.UTC(2026, 11, 18 - daysAgo, hour);
  const history = [
    { t: at(20, 10), rating: 1500, rd: 300 },
    { t: at(3, 9), rating: 1520, rd: 200 },
    { t: at(3, 21), rating: 1540, rd: 190 },
    { t: at(0, 8), rating: 1560, rd: 180 },
  ];

  it('gives one point per day, the rating at the end of the day, carried over days without play', () => {
    const pts = dailySeries(history, now, 14);
    expect(pts).toHaveLength(14);
    expect(pts[0].t).toBe(Date.UTC(2026, 11, 5));
    expect(pts[0]).toMatchObject({ rating: 1500, played: false });
    expect(pts[10]).toMatchObject({ t: Date.UTC(2026, 11, 15), rating: 1540, rd: 190, played: true });
    expect(pts[11]).toMatchObject({ rating: 1540, played: false });
    expect(pts[13]).toMatchObject({ rating: 1560, played: true });
    expect(pts[13].t - pts[12].t).toBe(DAY);
  });

  it('leaves out days before the first decision', () => {
    const pts = dailySeries(history.slice(1), now, 30);
    expect(pts).toHaveLength(4);
    expect(pts[0].t).toBe(Date.UTC(2026, 11, 15));
  });

  it('uses local days', () => {
    // UTC+10: the 21:00 UTC decision on 15 Dec is already 16 Dec locally.
    const pts = dailySeries(history.slice(1), now, 30, 600);
    expect(pts.find((p) => p.rating === 1540)?.t).toBe(Date.UTC(2026, 11, 16) - 600 * 60_000);
  });
});

afterEach(() => { vi.useRealTimers(); });

it('keeps the update prompt when temporary notifications rotate', () => {
  vi.useFakeTimers();
  toast('Update', { timeout: 0 });
  for (let i = 0; i < 5; i++) toast(String(i));
  expect(toastStore.get().map(t => t.text)).toEqual(['Update', '2', '3', '4']);
  vi.runAllTimers();
  expect(toastStore.get()).toHaveLength(1);
  dismissToast(toastStore.get()[0].id);
});
