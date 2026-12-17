import { useState } from 'preact/hooks';
import type { SessionSummary } from '../../session/types';
import { downloadText } from '../components/Controls';
import { accuracy, fmtBB, fmtClock, fmtPct, plural } from '../format';
import { type ExportFormat, loadExport } from '../integrations';
import { navigate } from '../router';
import { toast } from '../store';

export function SummaryView({ summary: s, demo, onHome }: { summary: SessionSummary; demo: boolean; onHome: () => void }) {
  const [busy, setBusy] = useState<ExportFormat | null>(null);
  const acc = accuracy(s.best, s.acceptable, s.decisions);
  const ratingDelta = s.ratingStart !== undefined && s.ratingEnd !== undefined ? s.ratingEnd - s.ratingStart : null;
  const duration = s.endedAt ? s.endedAt - s.startedAt : null;

  const doExport = async (format: ExportFormat) => {
    setBusy(format);
    try {
      const mod = await loadExport();
      if (!mod) {
        toast('Export is not available in this build yet.');
        return;
      }
      const file = await mod.exportData({ scope: 'session', sessionId: s.sessionId }, format);
      downloadText(file.filename, file.mime, file.text);
    } catch (err) {
      toast(`Export failed: ${(err as Error)?.message ?? err}`, { timeout: 5000 });
    } finally {
      setBusy(null);
    }
  };

  return (
    <main class="page summary">
      <h1>Session complete</h1>
      {demo && <p class="demo-banner">Demo data: nothing from this session was saved.</p>}
      <section class="panel">
        <div class="grid2">
          <div class="stat">
            <div class="v">{acc === null ? '–' : fmtPct(acc)}</div>
            <div class="k">Accuracy (best or acceptable)</div>
          </div>
          <div class="stat">
            <div class="v">{s.decisions}</div>
            <div class="k">
              Decisions · {s.best} best · {s.acceptable} ok · {s.mistakes} mistakes
            </div>
          </div>
          <div class="stat">
            <div class="v">{fmtBB(s.evLoss)}bb</div>
            <div class="k">EV lost · {fmtBB(s.evLossPer100)} bb/100</div>
          </div>
          <div class="stat">
            <div class="v">
              {ratingDelta === null ? '–' : (
                <>
                  {Math.round(s.ratingEnd!)}{' '}
                  <span class={ratingDelta >= 0 ? 'right' : 'wrong'}>
                    ({ratingDelta >= 0 ? '+' : '−'}
                    {Math.abs(Math.round(ratingDelta))})
                  </span>
                </>
              )}
            </div>
            <div class="k">Rating{ratingDelta === null ? ' (rated spots only)' : ''}</div>
          </div>
        </div>
        {(duration !== null || s.hands !== undefined) && (
          <p class="note">
            {s.hands !== undefined ? `Full hands: ${s.hands}` : ''}
            {s.hands !== undefined && duration !== null ? ' · ' : ''}
            {duration !== null ? `Time: ${fmtClock(duration)}` : ''}
          </p>
        )}
      </section>

      <section class="panel">
        <h2>Biggest leaks this session</h2>
        {s.topLeaks.length === 0 ? (
          <p class="muted">No EV lost on any concept. Nice.</p>
        ) : (
          <table class="data">
            <thead>
              <tr>
                <th>Concept</th>
                <th class="num">bb lost</th>
                <th class="num">Spots</th>
              </tr>
            </thead>
            <tbody>
              {s.topLeaks.map((l) => (
                <tr key={l.conceptKey}>
                  <td>{l.conceptName}</td>
                  <td class="num">{fmtBB(l.evLoss)}</td>
                  <td class="num">{l.count}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section class="panel">
        <div class="grid2">
          <div class="stat">
            <div class="v">{s.flagged}</div>
            <div class="k">Flagged</div>
          </div>
          <div class="stat">
            <div class="v">{s.dueTomorrow}</div>
            <div class="k">Due tomorrow</div>
          </div>
          <div class="stat">
            <div class="v">{s.newIntroduced}</div>
            <div class="k">New concepts introduced</div>
          </div>
        </div>
        {s.flagged > 0 && (
          <p class="note">
            {plural(s.flagged, 'flagged spot')} waiting in <a href="#/flags">Flags</a>.
          </p>
        )}
      </section>

      <section class="panel">
        <h2>Export this session</h2>
        <div class="row">
          {(['md', 'csv', 'json'] as ExportFormat[]).map((f) => (
            <button key={f} class="btn small" disabled={demo || busy !== null} onClick={() => void doExport(f)}>
              {busy === f ? <span class="spinner" /> : f === 'md' ? 'Markdown report' : f.toUpperCase()}
            </button>
          ))}
        </div>
        <p class="note">The Markdown report includes a ready-made review prompt you can paste into a chat.</p>
      </section>

      <div class="row end-row">
        <button class="btn primary" onClick={onHome}>
          Back home
        </button>
        <button class="btn" onClick={() => navigate('stats')}>
          Stats
        </button>
      </div>
    </main>
  );
}
