import { describe, expect, it, vi } from 'vitest';
import { reportErrorMessage, sendReport } from '../src/data/report-send';
import { GITHUB_USER, REPORT_CATEGORIES, appDetails, buildReport, issueUrl, reportPreview, reportProblems } from '../src/data/report';
import { main, formatIssue, fromFirestore, neutralise } from '../scripts/reports-to-issues.mjs';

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
    // The workflow checks out only scripts/. Keep the standalone validator in step with the app.
    for (const github of ['a', 'a-b', '-ab', 'a--b', 'a-', 'a'.repeat(39), 'a'.repeat(40)]) {
      const issue = formatIssue({ category: 'bug', title: 'Test', text: 'Test', github });
      expect(issue.body.includes('github.com/')).toBe(GITHUB_USER.test(github));
    }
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

  it('keeps emoji intact when neutralising mentions makes an issue title longer', () => {
    const title = '@a' + 'x'.repeat(95) + '😀!';
    const issue = formatIssue({ category: 'bug', title, text: 'Bad display', details: '' });
    expect(issue.title.length).toBeLessThanOrEqual(100);
    expect(issue.title).not.toMatch(/[\uD800-\uDBFF]…$/);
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
    expect(issue.body).not.toContain('@some-user');
    expect(issue.body).toContain('github.com/some-user');
    expect(issue.body).toContain('\x60\x60\x60text\nPing');
    expect(issue.labels).toEqual(['solver-output', 'from-app', 'triage']);
    expect(formatIssue({ category: 'nope', title: 't', text: 'x', details: '', github: 'bad name' }).body).toContain('Reported anonymously.');
    expect(neutralise('a@b')).toBe('a@\u200bb');
    expect(fromFirestore({ text: { stringValue: 'hi' }, createdAt: { timestampValue: '2026-01-01T00:00:00Z' } })).toEqual({ text: 'hi', createdAt: '2026-01-01T00:00:00Z' });
  });
});

it('continues after a failed delete and does not duplicate the issue on retry', async () => {
  const env = {
    FIREBASE_CONFIG: JSON.stringify({ projectId: 'test' }),
    REPORTS_BOT_EMAIL: 'test', REPORTS_BOT_PASSWORD: 'test', GITHUB_TOKEN: 'test', GITHUB_REPOSITORY: 'test/test',
  };
  const issues: {body: string}[] = [];
  const deleted: string[] = [];
  let fail = true;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.includes('signInWithPassword')) return Response.json({ idToken: 'test' });
    if (url.includes('reports?')) return Response.json({ documents: ['one', 'two'].filter(id => !deleted.includes(id)).map(name => ({ name })) });
    if (init.method === 'DELETE') {
      if (fail && url.endsWith('/one')) return new Response('', { status: 500 });
      deleted.push(url.split('/').pop()!);
      return Response.json({});
    }
    if (init.method === 'POST') {
      issues.push(JSON.parse(String(init.body)));
      return Response.json({ number: issues.length });
    }
    return Response.json(issues);
  });
  try {
    await expect(main(env)).rejects.toThrow('1 reports');
    expect(deleted).toEqual(['two']);
    fail = false;
    await main(env);
    expect(deleted).toEqual(['two', 'one']);
    expect(issues).toHaveLength(2);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('rejects invalid reports before contacting Firebase', async () => {
  await expect(sendReport(buildReport({ category: 'bug', text: '' }))).rejects.toThrow(/describe/);
  expect(reportErrorMessage({ code: 'unavailable' })).toContain('offline');
  expect(reportErrorMessage({ code: 'permission-denied' })).toContain('minute');
});
