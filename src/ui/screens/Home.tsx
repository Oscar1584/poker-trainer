import { useEffect, useRef, useState } from 'preact/hooks';
import type { Mode, SessionOptions, Style } from '../../session/types';
import type { Module, Seat } from '../../strategy/types';
import { ChipSelect, Seg, shortcutsBlocked } from '../components/Controls';
import { SyncChip } from '../components/SyncChip';
import { dataVersion, type TodayStats, todayStats } from '../data';
import { fmtBB, lossTrendDirection } from '../format';
import { MODULES, TRAINED_SEATS, loadBoardTypes } from '../names';
import { navigate } from '../router';
import { availableModules, createSessionController, preloadSessionEngine } from '../session-adapter';
import { sessionStore, settingsStore, toast, updateSettings, useStore } from '../store';

const POSTFLOP: Module[] = ['flop', 'turn', 'hand'];

/** Full hand is a mode of its own: choosing it clears the other modules, and choosing another module clears it. */
export function exclusiveHand(before: readonly string[], after: string[]): string[] {
  const added = after.filter((m) => !before.includes(m));
  if (added.includes('hand')) return ['hand'];
  if (added.length && after.includes('hand')) return after.filter((m) => m !== 'hand');
  return after;
}

export function Home() {
  const settings = useStore(settingsStore);
  const [mode, setMode] = useState<Mode>(settings.defaultMode);
  const [style, setStyle] = useState<Style>(settings.defaultStyle);
  // Guided questions can give the answer away, so Rated always plays the Default ('quick') style.
  const effectiveStyle: Style = mode === 'rated' ? 'quick' : style;
  const [available, setAvailable] = useState<Module[]>([]);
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
    preloadSessionEngine();
    void import('./Session').catch(() => undefined);
    void availableModules().then(m => mounted.current && setAvailable(m), () => {
      if (mounted.current) toast('Could not load training options. Check your connection.', {
        timeout: 0, action: { label: 'Reload', run: () => location.reload() },
      });
    });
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

  const modules = settings.modules.filter((m): m is Module => available.includes(m as Module));
  const effectiveModules: Module[] = modules.length ? modules : available.includes('flop') ? ['flop'] : available.slice(0, 1);
  const showBoards = effectiveModules.some((m) => POSTFLOP.includes(m));

  const start = async () => {
    if (starting || !available.length) return;
    setStarting(true);
    const options: SessionOptions = {
      mode,
      style: effectiveStyle,
      modules: effectiveModules,
      positions: settings.positions.length ? (settings.positions as Seat[]) : undefined,
      boardTypes: showBoards && settings.boardTypes.length ? settings.boardTypes : undefined,
    };
    try {
      const { controller, demo } = await createSessionController(options);
      if (!mounted.current) {
        await controller.end();
        return;
      }
      sessionStore.set({ controller, demo, options, startedAt: Date.now() });
      navigate('session');
    } catch (err) {
      console.error(err);
      toast(`Could not start the session: ${(err as Error)?.message ?? err}`, { timeout: 6000 });
    } finally {
      if (mounted.current) setStarting(false);
    }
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
        <button class="btn primary start-btn" onClick={() => void start()} disabled={starting || !available.length}>
          {starting || !available.length ? <span class="spinner light" aria-label="Starting" /> : 'Start'}
        </button>

        <div class="setup">
          <div class="setup-row">
            <span class="setup-k">Mode</span>
            <Seg<Mode>
              label="Mode"
              value={mode}
              onChange={setMode}
              options={[
                { id: 'practice', label: 'Practice' },
                { id: 'rated', label: 'Rated' },
              ]}
            />
          </div>
          <p class="note setup-note">
            {mode === 'practice'
              ? 'Due reviews and new concepts, in random order. Counts at half weight for your rating.'
              : 'Fresh spots from concepts you have seen. Full weight for your rating; the concept is hidden until you answer.'}
          </p>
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

        <details class="filters">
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
                options={MODULES.map((m) => ({
                  id: m.id,
                  label: m.label,
                  disabled: !available.includes(m.id),
                  note: !available.length || available.includes(m.id) ? undefined : 'coming soon',
                }))}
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
        </details>
      </section>

      <TodayPanel stats={stats} />
    </main>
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
        <div class="stat" title="bb lost per 100 decisions over your last 100 decisions; the arrow is the trend over all your history (down is better)">
          <div class="v">
            {s ? (s.recentPer100 !== null ? fmtBB(s.recentPer100) : '–') : <span class="skeleton" />}
            {s?.trend && <span class={`trend ${arrowCls}`}> {arrow}</span>}
          </div>
          <div class="k">EV loss, bb/100</div>
        </div>
      </div>
      {s && s.decisionsToday > 0 && <p class="note">{s.decisionsToday} decisions so far today.</p>}
    </section>
  );
}
