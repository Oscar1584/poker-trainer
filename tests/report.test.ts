import { describe, expect, it } from 'vitest';
import { GITHUB_USER, REPORT_CATEGORIES, appDetails, buildReport, issueUrl, reportPreview, reportProblems } from '../src/data/report';
// @ts-expect-error plain JavaScript module without types
import { formatIssue, fromFirestore, neutralise } from '../scripts/reports-to-issues.mjs';

describe('problem reports', () => {
  it('builds a report with versions and no personal details', () => {
    const r = buildReport({ category: 'bug', text: '  The table overlaps the buttons\non my phone  ', github: '@some-user', screen: { width: 390, height: 844 } });
    expect(r.title).toBe('Bug: The table overlaps the buttons');
    expect(r.text).toBe('The table overlaps the buttons\non my phone');
    expect(r.github).toBe('some-user');
    expect(r.details).toMatch(/^App version: .+\nContent version: \d{4}\.\d{2}\.\d{2}-\d+\nSolver data: .+\nScreen: 390×844$/);
    expect(r.spot).toBeUndefined();
    expect(reportProblems(r)).toEqual([]);
    const preview = reportPreview(r);
    for (const part of [r.title, r.text, r.details, '@some-user']) expect(preview).toContain(part);
  });

  it('refuses an empty report or an invalid username', () => {
    expect(reportProblems(buildReport({ category: 'other', text: '   ' }))).toHaveLength(1);
    expect(reportProblems(buildReport({ category: 'other', text: 'x', github: 'not a user' }))).toHaveLength(1);
    expect(GITHUB_USER.test('a-b')).toBe(true);
    expect(GITHUB_USER.test('-ab')).toBe(false);
    expect(GITHUB_USER.test('a--b')).toBe(false);
  });

  it('pre-fills the matching GitHub issue form within the URL limit', () => {
    for (const c of REPORT_CATEGORIES) {
      const url = new URL(issueUrl(buildReport({ category: c.id, text: 'Something' })));
      expect(url.origin + url.pathname).toBe('https://github.com/Oscar1584/poker-trainer/issues/new');
      expect(url.searchParams.get('template')).toBe(c.template);
      expect(url.searchParams.get('problem')).toBe('Something');
      expect(url.searchParams.get('details')).toBe(appDetails());
    }
    const long = buildReport({ category: 'bug', text: 'é'.repeat(3000) });
    expect(issueUrl({ ...long, spot: 'x'.repeat(4000) }).length).toBeLessThanOrEqual(7500);
  });

  it('turns a stored report into a safe issue', () => {
    const issue = formatIssue({
      category: 'solver',
      title: 'Solver output not accurate enough: @everyone look',
      text: 'Ping @someone\n```\nbreak out',
      spot: 'BTN vs BB',
      details: 'App version: 0.1.0',
      github: 'some-user',
    });
    expect(issue.title).not.toMatch(/@everyone/);
    expect(issue.body).not.toMatch(/@someone/);
    expect(issue.body).not.toMatch(/\n> ```/);
    expect(issue.body).toContain('Reported by @some-user.');
    expect(issue.labels).toEqual(['solver-output', 'from-app', 'triage']);
    expect(formatIssue({ category: 'nope', title: 't', text: 'x', details: '', github: 'bad name' }).body).toContain('Reported anonymously.');
    expect(neutralise('a@b')).toBe('a@\u200bb');
    expect(fromFirestore({ text: { stringValue: 'hi' }, createdAt: { timestampValue: '2026-01-01T00:00:00Z' } })).toEqual({ text: 'hi', createdAt: '2026-01-01T00:00:00Z' });
  });
});
