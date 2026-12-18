import { useEffect, useMemo, useState } from 'preact/hooks';
import { handClassOf } from '../../core/hands';
import type { DecisionEvent, FlagEvent } from '../../data/events';
import type { GradeResult, StrategyResult } from '../../strategy/types';
import { Modal } from '../components/Controls';
import { Table } from '../components/Table';
import { type LoadedData, loadData, invalidateData, setRegradeResults } from '../data';
import { fmtDateTime, fmtLoss, fmtPct, fmtSigned, plural } from '../format';
import { type RegradeChangeRow, loadRegrade } from '../integrations';
import { CONFIDENCE, GRADE_LABEL, actionColor, actionIdLabel, confidenceInfo, conceptLabelFromDims, loadBoardTypes, sourceLabel } from '../names';
import { historyLines, spotToTableView } from '../tableView';
import { toast } from '../store';

interface FlagRow {
  flag: FlagEvent;
  decision?: DecisionEvent;
}

export default function FlagsScreen() {
  const [data, setData] = useState<LoadedData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<FlagRow | null>(null);
  const [regrading, setRegrading] = useState(false);
  const [regrade, setRegrade] = useState<{ changed: RegradeChangeRow[]; checked?: number; failed?: number } | null>(null);

  useEffect(() => {
    Promise.all([loadData(), loadBoardTypes().catch(() => [])]).then(([d]) => setData(d), (err) => setError(String(err?.message ?? err)));
  }, []);

  const rows: FlagRow[] = useMemo(() => {
    if (!data) return [];
    const decisions = data.events.filter((e): e is DecisionEvent => e.kind === 'decision') as DecisionEvent[];
    return [...data.state.flags]
      .sort((a, b) => b.t - a.t)
      .map((flag) => {
        // The decision the flag was raised on: same spot, latest one at or before the flag.
        let decision: DecisionEvent | undefined;
        for (const d of decisions) if (d.spot?.id === flag.spotId && d.t <= flag.t + 1000 && (!decision || d.t > decision.t)) decision = d;
        return { flag, decision };
      });
  }, [data]);

  const decisionById = useMemo(() => {
    const m = new Map<string, DecisionEvent>();
    for (const e of data?.events ?? []) if (e.kind === 'decision') m.set(e.id, e as DecisionEvent);
    return m;
  }, [data]);

  const runRegrade = async () => {
    setRegrading(true);
    try {
      const mod = await loadRegrade();
      if (!mod) {
        toast('Re-grading is not available in this build yet.');
        return;
      }
      const report = await mod.regradeAll();
      setRegrade({ changed: report.changed, checked: report.checked, failed: report.failed?.length });
      if (report.results) setRegradeResults(report.results as Map<string, { grade: 'best' | 'acceptable' | 'mistake'; evLoss: number; bestId: string }>);
      else invalidateData();
    } catch (err) {
      toast(`Re-grading failed: ${(err as Error)?.message ?? err}`, { timeout: 6000 });
    } finally {
      setRegrading(false);
    }
  };

  return (
    <main class="page flags">
      <h1>Flags</h1>
      <p class="muted">Spots you flagged as wrong or unclear. Open one to see it again with the current answer.</p>
      {data?.demo && <p class="demo-banner">Demo data (generated log, development only).</p>}

      <section class="panel">
        <div class="row">
          <div class="col-text">
            <h2>Re-grade history</h2>
            <p class="note">When answers are corrected, past decisions are graded again with the current content. Your original grades stay in the log.</p>
          </div>
          <span class="spacer" />
          <button class="btn" onClick={() => void runRegrade()} disabled={regrading}>
            {regrading ? <span class="spinner tiny" /> : 'Re-grade history'}
          </button>
        </div>
        {regrade && (
          <div class="regrade">
            <p>
              {regrade.checked !== undefined ? `${plural(regrade.checked, 'decision')} checked. ` : ''}
              {regrade.changed.length === 0 ? 'Nothing changed.' : `${plural(regrade.changed.length, 'decision')} changed:`}
              {regrade.failed ? ` ${regrade.failed} could not be re-graded (kept as they were).` : ''}
            </p>
            {regrade.changed.length > 0 && (
              <div class="table-scroll">
                <table class="data">
                  <thead>
                    <tr>
                      <th>Spot</th>
                      <th>Before</th>
                      <th>After</th>
                    </tr>
                  </thead>
                  <tbody>
                    {regrade.changed.slice(0, 200).map((c) => {
                      const d = decisionById.get(c.id);
                      return (
                        <tr key={c.id}>
                          <td>
                            {d ? conceptLabelFromDims(d.dims) : c.spotId}
                            {d && <div class="note">{fmtDateTime(d.t)}</div>}
                          </td>
                          <td>
                            <span class={`grade-s ${c.before.grade}`}>{GRADE_LABEL[c.before.grade as keyof typeof GRADE_LABEL] ?? c.before.grade}</span> {fmtLoss(c.before.evLoss)}
                          </td>
                          <td>
                            <span class={`grade-s ${c.after.grade}`}>{GRADE_LABEL[c.after.grade as keyof typeof GRADE_LABEL] ?? c.after.grade}</span> {fmtLoss(c.after.evLoss)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </section>

      {error && <p class="wrong">Could not load flags: {error}</p>}
      {!data && !error && (
        <div class="center-load">
          <span class="spinner" />
        </div>
      )}
      {data && rows.length === 0 && <section class="panel muted">No flagged spots. Use "Flag / I disagree" after any answer to keep a spot here.</section>}
      {rows.length > 0 && (
        <section class="panel">
          <ul class="flag-list">
            {rows.map((r) => (
              <li key={r.flag.id}>
                <button class="flag-item" onClick={() => setOpen(r)}>
                  <div class="row">
                    <b>{r.decision ? conceptLabelFromDims(r.decision.dims) : `${r.flag.spot.hero} · ${r.flag.spot.node}`}</b>
                    <span class="spacer" />
                    {r.decision && <span class={`grade-s ${r.decision.grade}`}>{GRADE_LABEL[r.decision.grade]}</span>}
                  </div>
                  <div class="note">{fmtDateTime(r.flag.t, data?.now)}</div>
                  {r.flag.note ? <p class="flag-note">“{r.flag.note}”</p> : <p class="note">(no note)</p>}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {open && <FlagDetail row={open} onClose={() => setOpen(null)} />}
    </main>
  );
}

function FlagDetail({ row, onClose }: { row: FlagRow; onClose: () => void }) {
  const spot = row.flag.spot;
  const chosen = row.flag.chosen ?? row.decision?.chosen;
  const [state, setState] = useState<{ result: StrategyResult; grade: GradeResult | null } | { error: string } | null>(null);
  const view = useMemo(() => {
    try {
      return { table: spotToTableView(spot), lines: historyLines(spot) };
    } catch {
      return null;
    }
  }, [spot]);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const [{ getStrategy }, { gradeAction }] = await Promise.all([import('../../strategy/index'), import('../../strategy/grade')]);
        const result = await getStrategy(spot);
        let grade: GradeResult | null = null;
        if (chosen && result.actions.some((a) => a.id === chosen)) grade = gradeAction(result, chosen, spot.pot);
        if (alive) setState({ result, grade });
      } catch (err) {
        if (alive) setState({ error: String((err as Error)?.message ?? err) });
      }
    })();
    return () => {
      alive = false;
    };
  }, [spot, chosen]);

  return (
    <Modal title="Flagged spot" onClose={onClose}>
      {view ? (
        <>
          <Table view={view.table} compact />
          <ol class="history">
            {view.lines.map((l, i) => (
              <li key={i}>{l}</li>
            ))}
          </ol>
        </>
      ) : (
        <p class="note">This spot cannot be drawn ({handClassOf(spot.heroCards[0], spot.heroCards[1])}).</p>
      )}
      <div class="flag-then">
        <p>
          <b>Then:</b> you chose <b>{chosen ? actionIdLabel(chosen) : '–'}</b>
          {row.decision && (
            <>
              {' '}
              → <span class={`grade-s ${row.decision.grade}`}>{GRADE_LABEL[row.decision.grade]}</span> {fmtLoss(row.decision.evLoss)} (best was {actionIdLabel(row.decision.bestId).toLowerCase()}, content {row.decision.contentVersion})
            </>
          )}
        </p>
        {row.flag.note && <p class="flag-note">Your note: “{row.flag.note}”</p>}
      </div>
      <h3>Current answer</h3>
      {!state && (
        <p class="note row">
          <span class="spinner tiny" /> Working it out…
        </p>
      )}
      {state && 'error' in state && <p class="note">The current answer is not available yet ({state.error}).</p>}
      {state && 'result' in state && (
        <>
          {state.grade && (
            <p>
              Your choice now grades as <span class={`grade-s ${state.grade.grade}`}>{GRADE_LABEL[state.grade.grade]}</span> {state.grade.grade !== 'best' && fmtLoss(state.grade.evLoss)}{' '}
              <span class={`chip ${state.result.confidence}`} title={confidenceInfo(state.result.confidence, state.result.source).help}>
                {CONFIDENCE[state.result.confidence]?.label}
              </span>
            </p>
          )}
          <table class="data acts">
            <thead>
              <tr>
                <th>Option</th>
                <th class="num">EV</th>
                <th class="num">How often</th>
              </tr>
            </thead>
            <tbody>
              {state.result.actions.map((a) => (
                <tr key={a.id} class={a.id === chosen ? 'mine' : ''}>
                  <td>
                    <span class="swatch" style={{ background: actionColor(a.id) }} />
                    {a.label}
                    {a.id === state.result.bestId && <span class="tag good">best</span>}
                    {a.id === chosen && <span class="tag">you</span>}
                  </td>
                  <td class="num">{fmtSigned(a.ev)}</td>
                  <td class="num">{fmtPct(a.freq)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p class="note">
            {sourceLabel(state.result)} · content {state.result.contentVersion}
          </p>
        </>
      )}
    </Modal>
  );
}
