import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { classifyFlop } from '../../core/board';
import { bbPer100, DAY_MS, type DecisionRecord } from '../../learn/derive';
import { groupLosses, type LossGroup, type LossTrend, type SharedPart, similarSpots } from '../../learn/leaks';
import { curriculum } from '../../spots/curriculum';
import { barScale } from '../chart';
import { BarGapNote, MiniBar } from '../components/Charts';
import { ChipSelect, SelectField } from '../components/Controls';
import { decisionEventsById, type LoadedData } from '../data';
import { accuracy, fmtBB, fmtPct, plural } from '../format';
import { boardTypeName, EV_LOSS_HELP, handGroupName, heroMatchup, moduleName, MODULES, nodeName, TRAINED_SEATS } from '../names';
import { openSession } from '../session-adapter';
import { settingsStore } from '../store';

/** What the table can be split by. Several parts together give one row per combination. */
const PARTS: { id: Exclude<SharedPart, 'street'>; label: string; name: (d: DecisionRecord) => string | undefined }[] = [
  { id: 'position', label: 'Position', name: (d) => d.dims.position },
  { id: 'matchup', label: 'Position vs position', name: (d) => heroMatchup(d.dims) },
  { id: 'decision', label: 'Decision', name: (d) => nodeName(d.dims.node) },
  { id: 'board', label: 'Board type', name: (d) => boardTypeName(d.dims.boardType) },
  { id: 'hand', label: 'Hand type', name: (d) => d.dims.handGroup && handGroupName(d.dims.handGroup) },
];

const PERIODS = [
  { id: '', label: 'All time' },
  { id: '30', label: 'Last 30 days' },
  { id: '7', label: 'Last 7 days' },
];

type Column = 'n' | 'accuracy' | 'per100' | 'lost';
const COLUMNS: { id: Column; label: string; help?: string; worstFirst: (g: LossGroup) => number }[] = [
  { id: 'n', label: 'Spots', worstFirst: (g) => g.n },
  { id: 'accuracy', label: 'Accuracy', worstFirst: (g) => g.mistakes / g.n },
  { id: 'per100', label: 'EV loss per 100', help: EV_LOSS_HELP, worstFirst: (g) => bbPer100(g.evLoss, g.n) },
  { id: 'lost', label: 'Total EV loss', help: 'All the big blinds given up in these spots compared with the best play.', worstFirst: (g) => g.evLoss },
];

const ROWS_SHOWN = 30;

/** Counted decisions, with turn spots also filed under the type of their flop. */
function countedWithBoardType({ state, events }: LoadedData): DecisionRecord[] {
  const byId = decisionEventsById(events);
  return state.decisions
    .filter((d) => d.counted)
    .map((d) => {
      const board = byId.get(d.id)?.spot.board ?? [];
      return d.dims.boardType || board.length < 3 ? d : { ...d, dims: { ...d.dims, boardType: classifyFlop(board.slice(0, 3)) } };
    });
}

export function LeaksTab({ data, boardTypes }: { data: LoadedData; boardTypes: { id: string; name: string }[] }) {
  const [parts, setParts] = useState<string[]>(['board']);
  const [street, setStreet] = useState('');
  const [position, setPosition] = useState('');
  const [days, setDays] = useState('');
  const [sort, setSort] = useState<Column>('lost');
  const [showAll, setShowAll] = useState(false);
  const [starting, setStarting] = useState(false);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  const counted = useMemo(() => countedWithBoardType(data), [data]);
  const matchups = useMemo(() => [...new Set(counted.map((d) => heroMatchup(d.dims)))].sort(), [counted]);
  const decisions = useMemo(
    () =>
      counted.filter(
        (d) =>
          (!street || d.dims.module === street) &&
          (!position || d.dims.position === position || heroMatchup(d.dims) === position) &&
          (!days || d.t >= data.now - Number(days) * DAY_MS),
      ),
    [counted, street, position, days, data.now],
  );

  const rows = useMemo(() => {
    const names = PARTS.filter((p) => parts.includes(p.id)).map((p) => p.name);
    const label = (d: DecisionRecord): string | undefined => {
      const values = names.map((name) => name(d));
      return values.every(Boolean) ? values.join(' · ') || 'All decisions' : undefined;
    };
    const { worstFirst } = COLUMNS.find((c) => c.id === sort)!;
    return groupLosses(decisions, label).sort((a, b) => worstFirst(b) - worstFirst(a));
    // Board names load after the first render.
  }, [decisions, parts, sort, boardTypes]);

  // A row shares its own parts and whatever the filters fix. Rows that only come up in full hands have nothing to train.
  const trainable = useMemo(() => {
    const shared = new Set(parts as SharedPart[]);
    if (street) shared.add('street');
    if (position) shared.add((TRAINED_SEATS as string[]).includes(position) ? 'position' : 'matchup');
    return new Map(rows.map((r) => [r.key, similarSpots(r.first.dims, shared)] as const).filter(([, spots]) => curriculum(spots).length));
  }, [rows, parts, street, position]);

  const train = async (row: string) => {
    setStarting(true);
    const label = [row, street && moduleName(street), position].filter((x, i, all) => x && all.indexOf(x) === i).join(' · ');
    await openSession({ mode: 'practice', style: settingsStore.get().defaultStyle, ...trainable.get(row)!, focus: { pick: 'even', label } }, () => mounted.current);
    if (mounted.current) setStarting(false);
  };

  const shown = showAll ? rows : rows.slice(0, ROWS_SHOWN);
  const max = barScale(rows.map((r) => ({ value: bbPer100(r.evLoss, r.n), n: r.n })));
  const lost = decisions.reduce((s, d) => s + d.evLoss, 0);
  const grouped = rows.reduce((s, r) => s + r.n, 0);
  const hasTrend = rows.some((r) => r.trend);
  const seenBoards = new Set(decisions.map((d) => d.dims.boardType));
  const unseen = parts.includes('board') && grouped > 0 ? boardTypes.filter((b) => !seenBoards.has(b.id)) : [];

  // A matchup already names the position, so these two replace each other.
  const chooseParts = (next: string[]) => {
    const added = next.find((p) => !parts.includes(p));
    setParts(next.filter((p) => !(added === 'matchup' && p === 'position') && !(added === 'position' && p === 'matchup')));
  };

  return (
    <section class="panel">
      <h2>Split by</h2>
      <ChipSelect label="Split by" selected={parts} onChange={chooseParts} options={PARTS} />
      <p class="note">Pick one, or combine several to find the exact spot.</p>
      <div class="row filters-row">
        <SelectField label="Street" value={street} onChange={setStreet} options={[{ id: '', label: 'All' }, ...MODULES.filter((m) => data.state.evLoss.byDim.module.has(m.id))]} />
        <SelectField label="Position" value={position} onChange={setPosition} options={[{ id: '', label: 'All' }, ...[...TRAINED_SEATS, ...matchups].map((id) => ({ id, label: id }))]} />
        <SelectField label="Time" value={days} onChange={setDays} options={PERIODS} />
      </div>
      {!rows.length ? (
        <p role="status">{decisions.length ? 'Preflop decisions have no board type. Split them another way.' : 'No decisions match these filters.'}</p>
      ) : (
        <>
          <p class="note">
            {plural(decisions.length, 'spot')}, {fmtBB(bbPer100(lost, decisions.length))}bb of EV lost per 100 on average (0 is perfect).
            {grouped < decisions.length && ` ${plural(decisions.length - grouped, 'preflop spot')} left out: no board yet.`} Trust rows with more spots: one mistake weighs a lot when there are only a few.
          </p>
          <div class="table-scroll">
            <table class="data leaks">
              <thead>
                <tr>
                  <th>Where</th>
                  {COLUMNS.map((c) => (
                    <th key={c.id} class="num" aria-sort={sort === c.id ? (c.id === 'accuracy' ? 'ascending' : 'descending') : undefined}>
                      <button class="linkish" title={c.help} onClick={() => setSort(c.id)}>
                        {c.label}
                        <span aria-hidden="true">{sort === c.id ? (c.id === 'accuracy' ? ' ▴' : ' ▾') : ''}</span>
                      </button>
                    </th>
                  ))}
                  {hasTrend && <th>Trend</th>}
                  <th class="row-action" aria-label="Train" />
                </tr>
              </thead>
              <tbody>
                {shown.map((r) => {
                  const per100 = bbPer100(r.evLoss, r.n);
                  return (
                    <tr key={r.key}>
                      <td>{r.key}</td>
                      <td class="num">{r.n}</td>
                      <td class="num">{fmtPct(accuracy(r.best, r.acceptable, r.n)!)}</td>
                      <td class="num">
                        {fmtBB(per100)}bb
                        <MiniBar value={per100} max={max} />
                      </td>
                      <td class="num">{fmtBB(r.evLoss)}bb</td>
                      {hasTrend && <td>{r.trend && <TrendChip trend={r.trend} />}</td>}
                      <td class="row-action">
                        {trainable.has(r.key) && (
                          <button class="btn small" disabled={starting} aria-label={`Train ${r.key}`} title="Practise new hands of exactly this kind" onClick={() => void train(r.key)}>
                            Train
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {shown.some((r) => bbPer100(r.evLoss, r.n) > max) && <BarGapNote typical="row" />}
          {shown.length < rows.length && (
            <button class="btn" onClick={() => setShowAll(true)}>
              Show all {rows.length} rows
            </button>
          )}
          {unseen.length > 0 && (
            <details>
              <summary>
                {unseen.length} of {boardTypes.length} board types not seen{street || position || days ? ' with these filters' : ' yet'}
              </summary>
              <p class="note">{unseen.map((b) => b.name).join(' · ')}</p>
            </details>
          )}
        </>
      )}
    </section>
  );
}

function TrendChip({ trend: { recent, previous } }: { trend: LossTrend }) {
  const title = `Last 10 spots: ${recent.toFixed(2)}bb lost per spot, the 10 before: ${previous.toFixed(2)}bb`;
  if (recent === 0) return <span class="chip clear" title={title}>no recent loss</span>;
  return recent < previous ? <span class="chip clear" title={title}>improving</span> : <span class="chip uncertain" title={title}>not improving</span>;
}
