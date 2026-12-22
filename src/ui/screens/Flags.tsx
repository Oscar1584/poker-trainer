import { useEffect, useMemo, useState } from 'preact/hooks';
import { handClassOf } from '../../core/hands';
import type { DecisionEvent, FlagEvent } from '../../data/events';
import { historyText } from '../../session/historyText';
import { tableView } from '../../session/tableView';
import type { GradeResult, StrategyResult } from '../../strategy/types';
import { Modal } from '../components/Controls';
import { Table } from '../components/Table';
import { dataVersion, decisionEventsById, type LoadedData, loadData, type RegradeRun, regradeRun, runPendingRegrades } from '../data';
import { fmtDateTime, fmtLoss, fmtPct, fmtSigned, plural } from '../format';
import type { StoredRegrades } from '../../data/regrade';
import { CONFIDENCE, GRADE_LABEL, actionColor, actionIdLabel, confidenceInfo, conceptLabelFromDims, loadBoardTypes, sourceLabel } from '../names';
import { useStore } from '../store';

interface FlagRow {
  flag: FlagEvent;
  decision?: DecisionEvent;
}

function regradeSummary(r: StoredRegrades, run: RegradeRun): string {
  if (run.phase === 'running') return `Checking your past answers against the current solver data: ${run.done} of ${run.total}.`;
  if (r.outstanding > 0) {
    const left = plural(r.outstanding, 'past answer');
    if (run.phase === 'stopped') return navigator.onLine ? `${left} could not be checked yet.` : `Waiting for a connection. ${left} still to check.`;
    return `${left} waiting to be checked.`;
  }
  const changed = r.changed.length ? `${plural(r.changed.length, 'past answer')} got a new grade.` : 'No grades changed.';
  const kept = r.kept ? ` ${plural(r.kept, 'answer')} ${r.kept === 1 ? 'keeps its' : 'keep their'} original grade, because the solver has no answer for ${r.kept === 1 ? 'that spot' : 'those spots'}.` : '';
  return `Up to date. ${changed}${kept}`;
}

export default function FlagsScreen() {
  const [data, setData] = useState<LoadedData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<FlagRow | null>(null);

  const version = useStore(dataVersion);
  useEffect(() => {
    let active = true;
    setError(null);
    Promise.all([loadData(), loadBoardTypes().catch(() => [])]).then(([d]) => active && setData(d), (err) => active && setError(String(err?.message ?? err)));
    return () => { active = false; };
  }, [version]);

  const decisionById = useMemo(() => decisionEventsById(data?.events ?? []), [data]);
  const rows: FlagRow[] = useMemo(() => {
    if (!data?.state.flags.length) return [];
    const bySpot = new Map<string, DecisionEvent[]>();
    for (const d of decisionById.values()) {
      const id = d.spot?.id;
      if (!bySpot.has(id)) bySpot.set(id, []);
      bySpot.get(id)!.push(d);
    }
    return [...data.state.flags].sort((a, b) => b.t - a.t).map(flag => {
      // Repeats share a spot. Match the most recent answer before the flag.
      let decision: DecisionEvent | undefined;
      for (const d of bySpot.get(flag.spotId) ?? []) {
        if (d.t <= flag.t + 1000 && (!decision || d.t > decision.t)) decision = d;
      }
      return { flag, decision };
    });
  }, [data, decisionById]);

  const run = useStore(regradeRun);
  const regrades = data?.regrades ?? null;

  return (
    <main class="page flags">
      <h1>Flags</h1>
      <p class="muted">Spots you flagged as wrong or unclear. Open one to see it again with the current answer.</p>
      {data?.demo && <p class="demo-banner">Demo data (generated log, development only).</p>}

      {regrades && (
        <section class="panel">
          <h2>Past answers</h2>
          <p class="note">
            When answers are corrected, your past decisions are graded again in the background. The original grades stay in your log.
          </p>
          <div class="regrade">
            <p class="row">
              {run.phase === 'running' && <span class="spinner tiny" />}
              <span>{regradeSummary(regrades, run)}</span>
            </p>
            {regrades.outstanding > 0 && run.phase === 'stopped' && navigator.onLine && (
              <button class="btn" onClick={runPendingRegrades}>
                Try again
              </button>
            )}
            {regrades.changed.length > 0 && (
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
                    {regrades.changed.slice(0, 200).map((c) => {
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
        </section>
      )}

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
      return { table: tableView(spot), lines: historyText(spot) };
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
