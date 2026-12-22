import { useEffect, useRef, useState } from 'preact/hooks';
import type { SessionOptions, Style } from '../../session/types';
import type { Module, Seat } from '../../strategy/types';
import { ChipSelect, Seg, shortcutsBlocked } from '../components/Controls';
import { OfflineNote } from '../components/OfflineBoards';
import { SyncChip } from '../components/SyncChip';
import { dataVersion, type TodayStats, todayStats } from '../data';
import { fmtBB, lossTrendDirection } from '../format';
import { MODULES, TRAINED_SEATS, loadBoardTypes } from '../names';
import { openSession, preloadSession } from '../session-adapter';
import { sessionStore, settingsStore, TRAIN_MODES, type TrainMode, updateSettings, useStore } from '../store';
import type { WeakSummary } from '../weak';

const POSTFLOP: Module[] = ['flop', 'turn', 'hand'];

const MODE_NOTES: Record<TrainMode, string> = {
  practice: 'Due reviews and new concepts, in random order. Counts at half weight for your rating.',
  weak: 'A mix of everything you have practised. What costs you the most comes up most, with new hands instead of the ones you missed. Counts at half weight for your rating.',
  rated: 'Fresh spots from concepts you have seen. Full weight for your rating; the concept is hidden until you answer.',
};

/** Full hand is a mode of its own: choosing it clears the other modules, and choosing another module clears it. */
export function exclusiveHand(before: readonly string[], after: string[]): string[] {
  const added = after.filter((m) => !before.includes(m));
  if (added.includes('hand')) return ['hand'];
  if (added.length && after.includes('hand')) return after.filter((m) => m !== 'hand');
  return after;
}

export function Home() {
  const settings = useStore(settingsStore);
  const [mode, setMode] = useState<TrainMode>(settings.defaultMode);
  const [style, setStyle] = useState<Style>(settings.defaultStyle);
  // Guided questions can give the answer away, so Rated always plays the Default ('quick') style.
  const effectiveStyle: Style = mode === 'rated' ? 'quick' : style;
  const [boardTypes, setBoardTypes] = useState<{ id: string; name: string }[]>([]);
  const [stats, setStats] = useState<TodayStats | null | 'error'>(null);
  const [starting, setStarting] = useState(false);
  const mounted = useRef(true);

  useEffect(() => {
    // Sessions have no length: leaving one ends it. One still open here (left some other way) is closed.
    const open = sessionStore.get();
    if (open && !open.summary) {
      void open.controller.end().catch(() => undefined);
      sessionStore.set(null);
    }
    mounted.current = true;
    preloadSession();
    void import('./Session').catch(() => undefined);
    void loadBoardTypes().then(bt => mounted.current && setBoardTypes(bt), () => undefined);
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => setMode(settings.defaultMode), [settings.defaultMode]);
  useEffect(() => setStyle(settings.defaultStyle), [settings.defaultStyle]);
  const version = useStore(dataVersion);
  useEffect(() => {
    let active = true;
    todayStats().then(s => active && setStats(s), () => active && setStats('error'));
    return () => { active = false; };
  }, [version]);

  const modules = settings.modules.filter((m): m is Module => MODULES.some((x) => x.id === m));
  const effectiveModules: Module[] = modules.length ? modules : ['flop'];
  const showBoards = effectiveModules.some((m) => POSTFLOP.includes(m));

  const start = async () => {
    if (starting) return;
    setStarting(true);
    const options: SessionOptions =
      mode === 'weak'
        ? { mode: 'practice', style: effectiveStyle, modules: ['preflop', 'flop', 'turn'], focus: { pick: 'weak', label: 'Weak spots' } }
        : {
            mode,
            style: effectiveStyle,
            modules: effectiveModules,
            positions: settings.positions.length ? (settings.positions as Seat[]) : undefined,
            boardTypes: showBoards && settings.boardTypes.length ? settings.boardTypes : undefined,
          };
    await openSession(options, () => mounted.current);
    if (mounted.current) setStarting(false);
  };

  const startRef = useRef(start);
  startRef.current = start;
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (shortcutsBlocked(e)) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        void startRef.current();
      }
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, []);

  return (
    <main class="page home">
      <div class="row home-head">
        <h1>Train</h1>
        <span class="spacer" />
        <SyncChip />
      </div>

      <section class="panel start-panel">
        <button class="btn primary start-btn" onClick={() => void start()} disabled={starting}>
          {starting ? <span class="spinner light" aria-label="Starting" /> : 'Start'}
        </button>

        <div class="setup">
          <div class="setup-row">
            <span class="setup-k">Mode</span>
            <Seg<TrainMode> label="Mode" value={mode} onChange={setMode} options={TRAIN_MODES} />
          </div>
          <p class="note setup-note">{MODE_NOTES[mode]}</p>
          {mode === 'weak' && <WeakNote />}
          <div class="setup-row">
            <span class="setup-k">Style</span>
            <Seg<Style>
              label="Style"
              value={effectiveStyle}
              onChange={setStyle}
              options={[
                { id: 'quick', label: 'Default' },
                { id: 'guided', label: 'Guided', disabled: mode === 'rated', hint: mode === 'rated' ? 'Rated always plays the Default style' : undefined },
              ]}
            />
          </div>
          <p class="note setup-note">
            {mode === 'rated'
              ? 'Rated always plays the Default style: the guided questions can hint at the answer.'
              : style === 'guided'
                ? 'A few short reasoning questions before you act.'
                : 'Straight to the decision.'}
          </p>
        </div>

        {mode !== 'weak' && <details class="filters">
          <summary>
            Filters
            <span class="dim filter-sum">
              {' '}
              · {effectiveModules.map((m) => MODULES.find((x) => x.id === m)?.label).join(', ')}
              {settings.positions.length ? ` · ${settings.positions.join(', ')}` : ''}
              {showBoards && settings.boardTypes.length ? ` · ${settings.boardTypes.length} board types` : ''}
            </span>
          </summary>
          <div class="col">
            <div>
              <h3>Module</h3>
              <ChipSelect
                label="Module"
                selected={modules}
                onChange={(v) => updateSettings({ modules: exclusiveHand(modules, v) })}
                options={MODULES}
              />
            </div>
            {effectiveModules.includes('hand') && <p class="note">Full hand plays whole hands from your seat: preflop, flop and turn, with every decision graded.</p>}
            <div>
              <h3>Position</h3>
              <ChipSelect label="Position" anyLabel="Any" selected={settings.positions} onChange={(v) => updateSettings({ positions: v })} options={TRAINED_SEATS.map((s) => ({ id: s, label: s }))} />
            </div>
            {showBoards && (
              <div>
                <h3>Board type</h3>
                <ChipSelect
                  label="Board type"
                  anyLabel="Any"
                  selected={settings.boardTypes}
                  onChange={(v) => updateSettings({ boardTypes: v })}
                  options={boardTypes.map((b) => ({ id: b.id, label: b.name }))}
                />
              </div>
            )}
          </div>
        </details>}
        <OfflineNote />
      </section>

      <TodayPanel stats={stats} />
    </main>
  );
}

/** What the player's own answers say is weak. */
function WeakNote() {
  const [weak, setWeak] = useState<WeakSummary | null>(null);
  const version = useStore(dataVersion);
  useEffect(() => {
    let active = true;
    import('../weak').then((m) => m.weakSummary()).then((w) => active && setWeak(w), () => undefined);
    return () => { active = false; };
  }, [version]);
  if (!weak) return null;
  return (
    <p class="note setup-note" role="status">
      {weak.missing > 0 ? `Answer ${weak.missing} more to find your weak spots. Until then this is an even mix.` : weak.names.length ? <>Weakest now: <b>{weak.names.join(' · ')}</b></> : 'Nothing stands out right now, so this is close to an even mix.'}{' '}
      <a href="#/stats?tab=leaks">Train one kind of spot</a>
    </p>
  );
}

function TodayPanel({ stats }: { stats: TodayStats | null | 'error' }) {
  if (stats === 'error') return <section class="panel note">Your stats could not be loaded.</section>;
  const s = stats;
  const dir = s?.trend ? lossTrendDirection(s.trend.start, s.trend.end) : 'flat';
  const arrow = dir === 'down' ? '↓' : dir === 'up' ? '↑' : '→';
  const arrowCls = dir === 'down' ? 'right' : dir === 'up' ? 'wrong' : 'dim';
  return (
    <section class="panel">
      <div class="row">
        <h2>Today</h2>
        <span class="spacer" />
        <a href="#/stats" class="small-link">
          All stats →
        </a>
      </div>
      <div class="grid2 today">
        <div class="stat">
          <div class="v">{s ? (s.rating !== null ? Math.round(s.rating) : '–') : <span class="skeleton" />}</div>
          <div class="k">{!s ? 'Rating' : s.rating !== null && s.rd ? `Rating · ±${Math.round(s.rd)}` : 'Rating (after your first spots)'}</div>
        </div>
        <div class="stat" title="Big blinds of EV lost per 100 decisions over your last 100 decisions; the arrow is the trend over all your history (down is better)">
          <div class="v">
            {s ? (s.recentPer100 !== null ? fmtBB(s.recentPer100) : '–') : <span class="skeleton" />}
            {s?.trend && <span class={`trend ${arrowCls}`}> {arrow}</span>}
          </div>
          <div class="k">EV loss per 100 (bb)</div>
        </div>
      </div>
      {s && s.decisionsToday > 0 && <p class="note">{s.decisionsToday} decisions so far today.</p>}
    </section>
  );
}
