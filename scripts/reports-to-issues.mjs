// Turns reports sent from the app into GitHub issues. Run by .github/workflows/reports.yml.
//
// Reports are stored in Firestore (see src/data/report-send.ts and firestore.rules). This script
// signs in as a dedicated "reports bot" account, which the rules allow to read and delete reports
// and nothing else, creates one issue per report and then deletes the report.
//
// Everything in a report is untrusted text from the public, so the issue body quotes it and
// neutralises @mentions. A supplied username is an unverified link, never a notification.
//
// Environment:
//   FIREBASE_CONFIG        the public Firebase web config (JSON with apiKey and projectId)
//   REPORTS_BOT_EMAIL      the bot account's email          (GitHub Actions secret)
//   REPORTS_BOT_PASSWORD   the bot account's password       (GitHub Actions secret)
//   GITHUB_TOKEN           token allowed to create issues
//   GITHUB_REPOSITORY      owner/name

import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

/** At most this many issues per run, so a flood of reports can't flood the issue list. */
export const MAX_PER_RUN = 10;
/** More are read than copied, so reports that keep failing can't hold up the rest. */
const READ_PER_RUN = 100;

const CATEGORIES = {
  explanation: { label: 'Explanation not good', labels: ['explanation'] },
  solver: { label: 'Solver output not accurate enough', labels: ['solver-output'] },
  bug: { label: 'Bug', labels: ['bug'] },
  suggestion: { label: 'Suggestion', labels: ['enhancement'] },
  other: { label: 'Other', labels: [] },
};

const GITHUB_USER = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

const clip = (s, max) => (s.length <= max ? s : s.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + '…');

/** Stops "@someone" from notifying anyone, and keeps text from closing a code block. */
export function neutralise(s) {
  return String(s ?? '')
    .replace(/@(?=[A-Za-z0-9_-])/g, '@​')
    .replace(/`{3,}/g, (m) => m.split('').join('​'))
    .replace(/\r\n?/g, '\n');
}

const block = (s) => '```text\n' + neutralise(s) + '\n```';

/** The issue for one report (fields as stored in Firestore). */
export function formatIssue(r) {
  const cat = CATEGORIES[r.category] ?? CATEGORIES.other;
  const title = clip(neutralise(r.title || `${cat.label}: report from the app`).replace(/\n/g, ' '), 100);
  const parts = ['_Sent from the app with "Report a problem"._', '', `**Category:** ${cat.label}`, ''];
  parts.push('### What the player wrote', '', block(clip(r.text ?? '', 3000)), '');
  if (r.spot) parts.push('### Spot', '', block(clip(r.spot, 4000)), '');
  if (r.details) parts.push('### App details', '', block(clip(r.details, 1000)), '');
  const user = typeof r.github === 'string' && GITHUB_USER.test(r.github) ? r.github : null;
  parts.push(user ? `GitHub username (unverified): [${user}](https://github.com/${user}).` : 'Reported anonymously.');
  return { title, body: parts.join('\n'), labels: [...cat.labels, 'from-app', 'triage'] };
}

/** Firestore REST values to plain JS (only the types reports use). */
export function fromFirestore(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields ?? {})) {
    if ('stringValue' in v) out[k] = v.stringValue;
    else if ('timestampValue' in v) out[k] = v.timestampValue;
    else if ('integerValue' in v) out[k] = Number(v.integerValue);
  }
  return out;
}

async function json(res, what) {
  const text = await res.text();
  if (!res.ok) throw new Error(`${what} failed: ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

export async function main(env = process.env) {
  if (!env.FIREBASE_CONFIG || !env.REPORTS_BOT_EMAIL || !env.REPORTS_BOT_PASSWORD) {
    console.log('Reports are not set up (missing FIREBASE_CONFIG or the bot secrets). Nothing to do.');
    return;
  }
  const { apiKey, projectId } = JSON.parse(env.FIREBASE_CONFIG);
  const repo = env.GITHUB_REPOSITORY;
  if (!repo || !env.GITHUB_TOKEN) throw new Error('Missing GitHub repository or token');

  const auth = await json(
    await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(apiKey)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: env.REPORTS_BOT_EMAIL, password: env.REPORTS_BOT_PASSWORD, returnSecureToken: true }),
    }),
    'Bot sign-in',
  );
  const fsHeaders = { Authorization: `Bearer ${auth.idToken}` };
  const base = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents`;
  const list = await json(await fetch(`${base}/reports?pageSize=${READ_PER_RUN}&orderBy=createdAt`, { headers: fsHeaders }), 'Reading reports');
  const docs = list.documents ?? [];
  console.log(`${docs.length} report(s) waiting.`);

  const ghHeaders = {
    Authorization: `Bearer ${env.GITHUB_TOKEN}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json',
  };
  if (!docs.length) return;
  const endpoint = `https://api.github.com/repos/${repo}/issues`;
  // The workflow serializes runs. Include closed issues so a failed delete is safe to retry.
  const copied = new Set();
  for (let page = 1; ; page++) {
    const url = `${endpoint}?state=all&creator=github-actions%5Bbot%5D&per_page=100&page=${page}`;
    const issues = await json(await fetch(url, { headers: ghHeaders }), 'Checking previous issues');
    for (const issue of issues) {
      const marker = issue.body?.match(/^<!-- report:([a-f0-9]{64}) -->/);
      if (marker) copied.add(marker[1]);
    }
    if (issues.length < 100) break;
  }
  let failures = 0;
  let created = 0;
  for (const d of docs) {
    if (created >= MAX_PER_RUN) break;
    try {
      const id = createHash('sha256').update(d.name).digest('hex');
      const key = d.name.split('/').pop();
      if (!/^[a-zA-Z0-9_-]+$/.test(key)) throw new Error('Unexpected report id');
      if (!copied.has(id)) {
        const issue = formatIssue(fromFirestore(d.fields));
        issue.body = `<!-- report:${id} -->\n${issue.body}`;
        const made = await json(await fetch(endpoint, { method: 'POST', headers: ghHeaders, body: JSON.stringify(issue) }), 'Creating an issue');
        copied.add(id);
        created++;
        console.log(`Created issue #${made.number}.`);
      }
      await json(await fetch(`${base}/reports/${key}`, { method: 'DELETE', headers: fsHeaders }), 'Deleting the report');
    } catch (error) {
      failures++;
      console.error(error.message);
    }
  }
  if (failures) throw new Error(`${failures} reports could not be processed`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
