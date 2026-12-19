import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { ISSUES_URL, REPORT_CATEGORIES, type ReportCategory, buildReport, issueUrl, reportPreview, reportProblems } from '../../data/report';
import { reportErrorMessage, reportSendingAvailable, sendReport } from '../../data/report-send';
import type { Feedback } from '../../session/types';
import { Modal } from './Controls';

/**
 * Report a problem: the player writes it, checks exactly what will be sent, then sends it. A sent
 * report becomes a public GitHub issue within about an hour. "Open on GitHub instead" fills in a new
 * issue in the browser, for players with a GitHub account or when sending isn't possible.
 */
export default function ReportModal({ feedback, onClose }: { feedback?: Feedback | null; onClose: () => void }) {
  const [category, setCategory] = useState<ReportCategory>(feedback ? 'explanation' : 'bug');
  const [text, setText] = useState('');
  const [github, setGithub] = useState('');
  const [step, setStep] = useState<'write' | 'check' | 'sent'>('write');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => ref.current?.focus(), []);

  const report = useMemo(
    () => buildReport({ category, text, github, feedback, screen: { width: window.innerWidth, height: window.innerHeight } }),
    [category, text, github, feedback],
  );
  const problems = reportProblems(report);
  const canSend = reportSendingAvailable();

  const send = async () => {
    setBusy(true);
    setErr(null);
    try {
      await sendReport(report);
      setStep('sent');
    } catch (e) {
      setErr(reportErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  if (step === 'sent')
    return (
      <Modal key="sent" title="Thanks for the report" onClose={onClose}>
        <p>It will appear as a public issue on the project's GitHub page within about an hour, where anyone can help with it.</p>
        <div class="row modal-actions">
          <a class="btn ghost" href={ISSUES_URL} target="_blank" rel="noopener noreferrer">
            See the issues
          </a>
          <span class="spacer" />
          <button class="btn primary" onClick={onClose}>
            Close
          </button>
        </div>
      </Modal>
    );

  if (step === 'check')
    return (
      <Modal key="check" title="Check what will be sent" onClose={() => !busy && onClose()}>
        <p class="muted">
          This is everything that will be sent. It will be posted publicly as an issue on the project's GitHub page. It has no personal details unless you typed
          them.
        </p>
        <pre class="report-preview">{reportPreview(report)}</pre>
        {err && <p class="note wrong">Couldn't send it. {err}</p>}
        {!canSend && <p class="note">Sending directly isn't available in this version. Open it on GitHub instead (you need a GitHub account).</p>}
        <div class="row modal-actions wrap">
          <button class="btn ghost" onClick={() => setStep('write')} disabled={busy}>
            Back
          </button>
          <span class="spacer" />
          <a class={`btn${canSend ? ' ghost' : ' primary'}`} href={busy ? undefined : issueUrl(report)}
            target="_blank" rel="noopener noreferrer" aria-disabled={busy}>
            Open on GitHub instead
          </a>
          {canSend && (
            <button class="btn primary" onClick={() => void send()} disabled={busy}>
              {busy ? <span class="spinner light" /> : 'Send'}
            </button>
          )}
        </div>
      </Modal>
    );

  return (
    <Modal title="Report a problem" onClose={onClose}>
      <p class="muted">
        {feedback ? 'The spot you just answered is included, so the problem can be repeated.' : 'Tell us what went wrong, or what would make the app better.'}
      </p>
      <fieldset class="report-cats">
        <legend>What is it about?</legend>
        {REPORT_CATEGORIES.map((c) => (
          <label key={c.id} class={`chip-radio${category === c.id ? ' on' : ''}`}>
            <input type="radio" name="report-cat" value={c.id} checked={category === c.id} onChange={() => setCategory(c.id)} />
            {c.label}
          </label>
        ))}
      </fieldset>
      <label class="field">
        <span>What's wrong, or what's your idea?</span>
        <textarea ref={ref} rows={5} maxLength={3000} value={text} onInput={(e) => setText((e.target as HTMLTextAreaElement).value)} />
      </label>
      <label class="field">
        <span>Your GitHub username (optional)</span>
        <input type="text" autocomplete="off" autocapitalize="off" spellcheck={false} maxLength={40} value={github} onInput={(e) => setGithub((e.target as HTMLInputElement).value)} />
        <small class="muted">Shown publicly, so people can ask you follow-up questions. Leave it empty to stay anonymous.</small>
      </label>
      {text.trim() && problems.length > 0 && <p class="note wrong">{problems.join(' ')}</p>}
      <div class="row modal-actions">
        <span class="spacer" />
        <button class="btn ghost" onClick={onClose}>
          Cancel
        </button>
        <button class="btn primary" disabled={problems.length > 0} onClick={() => setStep('check')}>
          Next: check it
        </button>
      </div>
    </Modal>
  );
}
