import { useEffect, useMemo, useState } from 'preact/hooks';
import { bbPer100, bucketDecisions, bucketTrend, evLossTrend, bucketStart, DAY_MS, type DecisionRecord, type Period, type RatingDim, type RatingTrack } from '../../learn/derive';
import { BarChart, LineChart, MiniBar } from '../components/Charts';
import { Modal, Seg, moveChoice, copyText, downloadText } from '../components/Controls';
import { dailySeries } from '../chart';
import { dataVersion, type LoadedData, conceptNamesFromSummaries, loadData } from '../data';
import { accuracy, bucketLabel, fmtBB, fmtDate, fmtDateTime, fmtPct, plural } from '../format';
import { boardTypeName, conceptLabelFromDims, loadBoardTypes, matchupName, moduleName, nodeName } from '../names';
import { navigate } from '../router';
import { toast, useStore } from '../store';

type Tab = 'rating' | 'ev' | 'leaks' | 'sessions' | 'boards';
const TABS: { id: Tab; label: string }[] = [
  { id: 'rating', label: 'Rating' },
  { id: 'ev', label: 'EV loss' },
  { id: 'leaks', label: 'Leaks' },
  { id: 'sessions', label: 'Sessions' },
  { id: 'boards', label: 'Board types' },
];

export default function StatsScreen({ query }: { query: URLSearchParams }) {
  const tab = (TABS.find((t) => t.id === query.get('tab'))?.id ?? 'rating') as Tab;
  const [data, setData] = useState<LoadedData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [boardTypes, setBoardTypes] = useState<{ id: string; name: string }[]>([]);

  const version = useStore(dataVersion);
  useEffect(() => {
    let active = true;
    setError(null);
    Promise.all([loadData(), loadBoardTypes().catch(() => [])]).then(
      ([d, bt]) => {
        if (!active) return;
        setBoardTypes(bt);
        setData(d);
      },
      (err) => active && setError(String(err?.message ?? err)),
    );
    return () => { active = false; };
  }, [version]);

  const setTab = (t: Tab) => {
    const q: Record<string, string> = { tab: t };
    if (query.has('demo')) q.demo = '';
    navigate('stats', q);
  };

  return (
    <main class="page wide stats">
      <h1>Stats</h1>
      {data?.demo && <p class="demo-banner">Demo data (generated log, development only).</p>}
      <div class="tabs" role="tablist" aria-label="Statistics" onKeyDown={moveChoice}>
        {TABS.map((t) => (
          <button key={t.id} role="tab" id={'tab-' + t.id} tabIndex={tab === t.id ? 0 : -1} aria-controls="stats-panel" aria-selected={tab === t.id} class={tab === t.id ? 'on' : ''} onClick={() => setTab(t.id)}>
            {t.label}
          </button>
        ))}
      </div>
      <div role="tabpanel" id="stats-panel" aria-labelledby={'tab-' + tab}>
        {error && <p class="wrong">Could not load your stats: {error}</p>}
        {!data && !error && (
          <div class="center-load">
            <span class="spinner" />
          </div>
        )}
        {data && data.state.decisions.length === 0 && (
          <section class="panel">
            <p>No decisions yet. Your charts appear here after your first session.</p>
            <button class="btn primary" onClick={() => navigate('home')}>
              Start training
            </button>
          </section>
        )}
        {data && data.state.decisions.length > 0 && (
          <>
            {tab === 'rating' && <RatingTab data={data} />}
            {tab === 'ev' && <EvTab data={data} boardTypes={boardTypes} />}
            {tab === 'leaks' && <LeaksTab data={data} />}
            {tab === 'sessions' && <SessionsTab data={data} />}
            {tab === 'boards' && <BoardsTab data={data} boardTypes={boardTypes} />}
          </>
        )}
      </div>
    </main>
  );
}

// ---------------------------------------------------------------------------------------------

const DIMS: { id: 'overall' | RatingDim; label: string }[] = [
  { id: 'overall', label: 'Overall' },
  { id: 'module', label: 'Module' },
  { id: 'position', label: 'Position' },
  { id: 'matchup', label: 'Matchup' },
  { id: 'boardType', label: 'Board type' },
  { id: 'node', label: 'Decision' },
];

function dimValueName(dim: RatingDim | 'overall', v: string): string {
  switch (dim) {
    case 'module':
      return moduleName(v);
    case 'matchup':
      return matchupName(v);
    case 'boardType':
      return boardTypeName(v);
    case 'node':
      return nodeName(v);
    default:
      return v;
  }
}

/** Time scales for the rating chart, in days. */
const RANGES = [
  { days: 14, label: '2 weeks' },
  { days: 30, label: '1 month' },
  { days: 91, label: '3 months' },
  { days: 365, label: '1 year' },
];

function RatingTab({ data }: { data: LoadedData }) {
  const [dim, setDim] = useState<'overall' | RatingDim>('overall');
  const values = useMemo(() => {
    if (dim === 'overall') return [];
    return [...data.state.ratings.dims[dim].entries()].sort((a, b) => b[1].games - a[1].games);
  }, [data, dim]);
  const [value, setValue] = useState<string>('');
  const selected: RatingTrack | undefined =
    dim === 'overall' ? data.state.ratings.overall : (data.state.ratings.dims[dim].get(value) ?? values[0]?.[1]);
  const selectedKey = dim === 'overall' ? '' : data.state.ratings.dims[dim].has(value) ? value : (values[0]?.[0] ?? '');
  const [days, setDays] = useState<string>('14');
  const now = data.now;
  const pts = selected ? dailySeries(selected.history, now, Number(days), localOffset) : [];
  const today = bucketStart(now, 'day', localOffset).start;

  return (
    <section class="panel">
      <div class="row filters-row">
        <label>
          Rating for
          <select value={dim} onChange={(e) => setDim((e.target as HTMLSelectElement).value as typeof dim)}>
            {DIMS.map((d) => (
              <option key={d.id} value={d.id}>
                {d.label}
              </option>
            ))}
          </select>
        </label>
        {dim !== 'overall' && (
          <label>
            {DIMS.find((d) => d.id === dim)?.label}
            <select value={selectedKey} onChange={(e) => setValue((e.target as HTMLSelectElement).value)}>
              {values.map(([k, t]) => (
                <option key={k} value={k}>
                  {dimValueName(dim, k)} ({t.games})
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      {selected && selected.games > 0 ? (
        <>
          <div class="big-num">
            {Math.round(selected.rating.r)} <span class="muted">± {Math.round(selected.rating.rd)}</span>
            <span class="note"> · {plural(selected.games, 'counted decision')}</span>
          </div>
          <div class="row chart-range">
            <Seg<string>
              label="Time scale"
              value={days}
              onChange={setDays}
              options={RANGES.map((r) => ({ id: String(r.days), label: r.label }))}
            />
          </div>
          <LineChart
            yTitle="Rating"
            xTitle="Rating at the end of each day"
            bandTitle="Rating ± RD"
            xRange={{ min: today - (Number(days) - 1) * DAY_MS, max: today, label: (t) => fmtDate(t, now) }}
            points={pts.map((p) => ({
              x: p.t,
              y: p.rating,
              lo: p.rating - p.rd,
              hi: p.rating + p.rd,
              label: fmtDate(p.t, now),
              title: `${fmtDate(p.t, now)}: ${Math.round(p.rating)} ± ${Math.round(p.rd)}${p.played ? '' : ' (no play)'}`,
            }))}
          />
          <p class="note">
            The shaded band is the rating ± its deviation (RD): the rating is about 68% likely to be inside it. The band narrows as you play more.
            Practice spots count half, rated spots fully; exact repeats do not count.
          </p>
        </>
      ) : (
        <p class="muted">No rated decisions here yet.</p>
      )}
      {dim !== 'overall' && values.length > 0 && (
        <table class="data">
          <thead>
            <tr>
              <th>{DIMS.find((d) => d.id === dim)?.label}</th>
              <th class="num">Rating</th>
              <th class="num">RD</th>
              <th class="num">Decisions</th>
            </tr>
          </thead>
          <tbody>
            {values.map(([k, t]) => (
              <tr key={k} class={k === selectedKey ? 'sel' : ''}>
                <td><button class="linkish" onClick={() => setValue(k)}>{dimValueName(dim, k)}</button></td>
                <td class="num">{Math.round(t.rating.r)}</td>
                <td class="num">{Math.round(t.rating.rd)}</td>
                <td class="num">{t.games}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------------------------

const localOffset = (t: number) => -new Date(t).getTimezoneOffset();

function EvTab({ data, boardTypes }: { data: LoadedData; boardTypes: { id: string; name: string }[] }) {
  const [period, setPeriod] = useState<Period>('day');
  const [module, setModule] = useState('');
  const [position, setPosition] = useState('');
  const [board, setBoard] = useState('');
  const byDim = data.state.evLoss.byDim;
  const filtered = useMemo(
    () =>
      data.state.decisions.filter(
        (d) => d.counted && (!module || d.dims.module === module) && (!position || d.dims.position === position) && (!board || d.dims.boardType === board),
      ),
    [data, module, position, board],
  );
  const buckets = useMemo(() => bucketDecisions(filtered, period, localOffset), [filtered, period]);
  const trend = bucketTrend(buckets);
  const total = filtered.reduce((s, d) => s + d.evLoss, 0);
  const overall = bbPer100(total, filtered.length);
  const fit = evLossTrend(filtered);
  const boardIds = [...byDim.boardType.keys()];
  const boardOpts = boardIds.map(id => boardTypes.find(b => b.id === id) ?? { id, name: boardTypeName(id) });

  return (
    <section class="panel">
      <div class="row filters-row">
        <Seg<Period>
          label="Bucket size"
          value={period}
          onChange={setPeriod}
          options={[
            { id: 'day', label: 'Day' },
            { id: 'week', label: 'Week' },
            { id: 'month', label: 'Month' },
          ]}
        />
        <label>
          Module
          <select value={module} onChange={(e) => setModule((e.target as HTMLSelectElement).value)}>
            <option value="">All</option>
            {[...byDim.module.keys()].map((k) => (
              <option key={k} value={k}>
                {moduleName(k)}
              </option>
            ))}
          </select>
        </label>
        <label>
          Position
          <select value={position} onChange={(e) => setPosition((e.target as HTMLSelectElement).value)}>
            <option value="">All</option>
            {[...byDim.position.keys()].sort().map((k) => (
              <option key={k} value={k}>
                {k}
              </option>
            ))}
          </select>
        </label>
        <label>
          Board type
          <select value={board} onChange={(e) => setBoard((e.target as HTMLSelectElement).value)}>
            <option value="">All</option>
            {boardOpts.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      {!filtered.length ? <p role="status">No decisions match these filters.</p> : <>
        <div class="big-num">
          {fmtBB(overall)} <span class="muted">bb lost per 100 decisions</span>
          <span class="note"> · {plural(filtered.length, 'decision')}</span>
        </div>
        {fit && (
          <p class="note">
            Trend over these decisions: {fmtBB(fit.bbPer100Start)} → {fmtBB(fit.bbPer100End)} bb/100{' '}
            {fit.bbPer100End < fit.bbPer100Start ? <b class="right">(improving)</b> : fit.bbPer100End > fit.bbPer100Start ? <b class="wrong">(getting worse)</b> : null}
          </p>
        )}
        <BarChart
          yTitle="bb lost / 100"
          xTitle={period === 'day' ? 'Day' : period === 'week' ? 'Week (starting Monday)' : 'Month'}
          trend={trend}
          bars={buckets.map((b) => ({ value: b.bbPer100, label: bucketLabel(b.key, period), title: `${bucketLabel(b.key, period)}: ${fmtBB(b.bbPer100)} bb/100 over ${plural(b.n, 'decision')}` }))}
        />
        <p class="note">Lower is better. The line is a least-squares fit across the buckets. Practice and rated decisions count; exact repeats do not.</p>
      </>}
    </section>
  );
}

// ---------------------------------------------------------------------------------------------

function LeaksTab({ data }: { data: LoadedData }) {
  const names = useMemo(() => conceptNamesFromSummaries(data.events), [data]);
  const leaks = data.state.leaks.slice(0, 30);
  const maxScore = Math.max(0.001, ...leaks.map((l) => l.score));
  if (!leaks.length) return <section class="panel muted">No EV lost on any concept yet.</section>;
  return (
    <section class="panel">
      <p class="note">Concepts ranked by bb lost, with recent spots counting more (the weight halves every 14 days).</p>
      <div class="table-scroll">
        <table class="data leaks">
          <thead>
            <tr>
              <th>Concept</th>
              <th class="num">bb lost</th>
              <th class="num">Per spot</th>
              <th class="num">Spots</th>
              <th>Trend</th>
            </tr>
          </thead>
          <tbody>
            {leaks.map((l) => (
              <tr key={l.conceptKey}>
                <td>
                  <div>{names.get(l.conceptKey) ?? conceptLabelFromDims(l.dims)}</div>
                  <MiniBar value={l.score} max={maxScore} color="var(--bad)" />
                </td>
                <td class="num">{fmtBB(l.evLoss)}</td>
                <td class="num">{l.avgEvLoss.toFixed(2)}</td>
                <td class="num">{l.n}</td>
                <td>
                  {l.recentAvg === 0 && l.previousAvg === 0 ? (
                    <span class="chip clear">No recent loss</span>
                  ) : l.improving === null ? (
                    <span class="chip" title="Needs at least 20 spots on this concept">
                      too few spots
                    </span>
                  ) : l.improving ? (
                    <span class="chip clear" title={`Last 10: ${l.recentAvg!.toFixed(2)} bb per spot, previous 10: ${l.previousAvg!.toFixed(2)}`}>
                      improving
                    </span>
                  ) : (
                    <span class="chip uncertain" title={`Last 10: ${l.recentAvg!.toFixed(2)} bb per spot, previous 10: ${l.previousAvg!.toFixed(2)}`}>
                      not improving
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------------------------

function SessionsTab({ data }: { data: LoadedData }) {
  const sessions = useMemo(
    () =>
      [...data.state.evLoss.bySession.values()]
        .filter((s) => s.answered > 0 && s.sessionId !== 'settings')
        .sort((a, b) => (b.startT ?? b.firstT) - (a.startT ?? a.firstT)),
    [data],
  );
  const recent = sessions.slice(0, 5);
  const earlier = sessions.slice(5);
  const agg = (list: typeof sessions) => {
    const n = list.reduce((s, x) => s + x.n, 0);
    const good = list.reduce((s, x) => s + x.best + x.acceptable, 0);
    const loss = list.reduce((s, x) => s + x.evLoss, 0);
    return { n, acc: n ? good / n : null, per100: n ? (100 * loss) / n : null };
  };
  const a = agg(recent);
  const b = agg(earlier);
  const maxPer100 = Math.max(0.001, ...sessions.map((s) => (s.n ? (100 * s.evLoss) / s.n : 0)));
  const [exporting, setExporting] = useState<{ id: string; when: string } | null>(null);
  return (
    <>
      {exporting && <SessionExport sessionId={exporting.id} when={exporting.when} onClose={() => setExporting(null)} />}
      <section class="panel">
        <h2>Last 5 sessions vs earlier</h2>
        {earlier.length === 0 ? (
          <p class="muted">The comparison appears once you have more than 5 sessions.</p>
        ) : (
          <div class="compare">
            <div class="stat">
              <div class="k">Accuracy</div>
              <div class="v">{a.acc === null ? '–' : fmtPct(a.acc)}</div>
              <div class="k">earlier {b.acc === null ? '–' : fmtPct(b.acc)}</div>
            </div>
            <div class="stat">
              <div class="k">bb lost / 100</div>
              <div class="v">
                {a.per100 === null ? '–' : fmtBB(a.per100)}{' '}
                {a.per100 !== null && b.per100 !== null && (a.per100 < b.per100 ? <span class="right trend">↓</span> : a.per100 > b.per100 ? <span class="wrong trend">↑</span> : null)}
              </div>
              <div class="k">earlier {b.per100 === null ? '–' : fmtBB(b.per100)}</div>
            </div>
            <div class="stat">
              <div class="k">Decisions</div>
              <div class="v">{a.n}</div>
              <div class="k">earlier {b.n}</div>
            </div>
          </div>
        )}
      </section>
      <section class="panel">
        <div class="table-scroll">
          <table class="data">
            <thead>
              <tr>
                <th>Date</th>
                <th>Mode</th>
                <th class="num">Spots</th>
                <th class="num">Accuracy</th>
                <th class="num">bb/100</th>
                {!data.demo && <th aria-label="Export" />}
              </tr>
            </thead>
            <tbody>
              {sessions.slice(0, 50).map((s) => {
                const acc = accuracy(s.best, s.acceptable, s.n);
                const per100 = s.n ? (100 * s.evLoss) / s.n : 0;
                const mode = String((s.settings as { mode?: string } | undefined)?.mode ?? '');
                return (
                  <tr key={s.sessionId}>
                    <td>{fmtDateTime(s.startT ?? s.firstT, data.now)}</td>
                    <td>{mode === 'rated' ? 'Rated' : mode === 'practice' ? 'Practice' : '–'}</td>
                    <td class="num">{s.answered}</td>
                    <td class="num">{acc === null ? '–' : fmtPct(acc)}</td>
                    <td class="num">
                      {s.n ? fmtBB(per100) : '–'}
                      <MiniBar value={per100} max={maxPer100} color="var(--warn)" />
                    </td>
                    {!data.demo && (
                      <td class="num">
                        <button class="btn small" onClick={() => setExporting({ id: s.sessionId, when: fmtDateTime(s.startT ?? s.firstT, data.now) })}>
                          Export
                        </button>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}

type SessionExportKind = 'review' | 'md' | 'csv' | 'json';

const SESSION_EXPORTS: { id: SessionExportKind; label: string; note: string }[] = [
  { id: 'review', label: 'Copy for AI Review', note: 'Copies a report of the session, with a review prompt, to paste into an AI chat.' },
  { id: 'md', label: 'Report', note: 'A Markdown file: your mistakes, flags, rating and EV loss for this session.' },
  { id: 'csv', label: 'CSV', note: 'One row per decision, for a spreadsheet.' },
  { id: 'json', label: 'JSON', note: 'The raw events of this session.' },
];

/** Asks how to export one session, then copies or downloads it. */
function SessionExport({ sessionId, when, onClose }: { sessionId: string; when: string; onClose: () => void }) {
  const [busy, setBusy] = useState<SessionExportKind | null>(null);
  const run = async (kind: SessionExportKind) => {
    setBusy(kind);
    try {
      const mod = await import('../../data/export');
      const file = await mod.exportData({ scope: 'session', sessionId }, kind === 'review' ? 'md' : kind);
      if (kind === 'review') {
        const ok = await copyText(file.text);
        toast(ok ? 'Copied. Paste it into an AI chat to review the session.' : 'Could not copy to the clipboard.');
        if (!ok) return;
      } else downloadText(file.filename, file.mime, file.text);
      onClose();
    } catch (err) {
      toast(`Export failed: ${(err as Error)?.message ?? err}`, { timeout: 5000 });
    } finally {
      setBusy(null);
    }
  };
  return (
    <Modal title="Export this session" onClose={onClose}>
      <p class="muted">Session of {when}. How would you like to export it?</p>
      <div class="export-choices">
        {SESSION_EXPORTS.map((x) => (
          <button key={x.id} class="btn export-choice" onClick={() => void run(x.id)} disabled={busy !== null}>
            <strong>{busy === x.id ? <span class="spinner tiny" /> : x.label}</strong>
            <span class="note">{x.note}</span>
          </button>
        ))}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------------------------

function BoardsTab({ data, boardTypes }: { data: LoadedData; boardTypes: { id: string; name: string }[] }) {
  const [pos, setPos] = useState('');
  const rows = useMemo(() => {
    const m = new Map<string, { n: number; good: number; loss: number }>();
    for (const d of data.state.decisions as DecisionRecord[]) {
      if (!d.counted || !d.dims.boardType || (pos && d.dims.position !== pos)) continue;
      const r = m.get(d.dims.boardType) ?? { n: 0, good: 0, loss: 0 };
      r.n++;
      if (d.grade !== 'mistake') r.good++;
      r.loss += d.evLoss;
      m.set(d.dims.boardType, r);
    }
    const ids = [...new Set([...boardTypes.map(b => b.id), ...m.keys()])];
    return ids.map((id) => ({ id, name: boardTypes.find((b) => b.id === id)?.name ?? boardTypeName(id), ...(m.get(id) ?? { n: 0, good: 0, loss: 0 }) }));
  }, [data, pos, boardTypes]);
  const seen = rows.filter((r) => r.n > 0).length;
  const maxN = Math.max(1, ...rows.map((r) => r.n));
  const positions = ['', ...[...data.state.evLoss.byDim.position.keys()].sort()];
  return (
    <section class="panel">
      <div class="row filters-row">
        <Seg<string> label="Position" value={pos} onChange={setPos} options={positions.map((p) => ({ id: p, label: p || 'All' }))} />
      </div>
      <p class="note">
        Coverage: seen {seen} of {rows.length} board types{pos ? ` as ${pos}` : ''}. Accuracy = best or acceptable.
      </p>
      <div class="table-scroll">
        <table class="data">
          <thead>
            <tr>
              <th>Board type</th>
              <th>Spots</th>
              <th class="num">Accuracy</th>
              <th class="num">bb/100</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} class={r.n === 0 ? 'unseen' : ''}>
                <td>{r.name}</td>
                <td class="spots">
                  <span class="num-inline">{r.n}</span>
                  <MiniBar value={r.n} max={maxN} />
                </td>
                <td class="num">{r.n ? fmtPct(r.good / r.n) : '–'}</td>
                <td class="num">{r.n ? fmtBB((100 * r.loss) / r.n) : '–'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
