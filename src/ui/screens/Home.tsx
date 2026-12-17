import { useEffect, useState } from 'preact/hooks';
import type { Mode, SessionOptions, Style } from '../../session/types';
import type { Module, Seat } from '../../strategy/types';
import { ChipSelect, Seg, shortcutsBlocked } from '../components/Controls';
import { SyncChip } from '../components/SyncChip';
import { type TodayStats, todayStats } from '../data';
import { fmtBB, lossTrendDirection } from '../format';
import { MODULES, TRAINED_SEATS, loadBoardTypes } from '../names';
import { navigate } from '../router';
import { availableModules, createSessionController, preloadSessionEngine } from '../session-adapter';
import { type LengthKind, sessionStore, settingsStore, toast, updateSettings, useStore } from '../store';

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
  const active = useStore(sessionStore);
  const [mode, setMode] = useState<Mode>(settings.defaultMode);
  const [style, setStyle] = useState<Style>(settings.defaultStyle);
  // Guided questions can give the answer away, so Rated always plays Quick.
  const effectiveStyle: Style = mode === 'rated' ? 'quick' : style;
  const [available, setAvailable] = useState<Module[]>(['preflop', 'flop']);
  const [boardTypes, setBoardTypes] = useState<{ id: string; name: string }[]>([]);
  const [stats, setStats] = useState<TodayStats | null | 'error'>(null);
  const [starting, setStarting] = useState(false);

  useEffect(() => {
    preloadSessionEngine();
    void import('./Session'); // warm the session screen so Start is instant
    void availableModules().then(setAvailable);
    void loadBoardTypes().then(setBoardTypes, () => setBoardTypes([]));
    todayStats().then(setStats, (err) => {
      console.warn('Stats unavailable', err);
      setStats('error');
    });
  }, []);

  const modules = settings.modules.filter((m): m is Module => available.includes(m as Module));
  const effectiveModules: Module[] = modules.length ? modules : available.includes('flop') ? ['flop'] : available.slice(0, 1);
  const showBoards = effectiveModules.some((m) => POSTFLOP.includes(m));

  const start = async () => {
    if (starting) return;
    if (active && !active.summary) {
      navigate('session');
      return;
    }
    setStarting(true);
    const options: SessionOptions = {
      mode,
      style: effectiveStyle,
      modules: effectiveModules,
      positions: settings.positions.length ? (settings.positions as Seat[]) : undefined,
      boardTypes: showBoards && settings.boardTypes.length ? settings.boardTypes : undefined,
      lengthMinutes: settings.lengthKind === 'spots' ? undefined : Number(settings.lengthKind),
      maxSpots: settings.lengthKind === 'spots' ? settings.spots : undefined,
      newPerDay: settings.newPerDay,
    };
    try {
      const { controller, demo } = await createSessionController(options);
      sessionStore.set({ controller, demo, options, startedAt: Date.now() });
      navigate('session');
    } catch (err) {
      console.error(err);
      toast(`Could not start the session: ${(err as Error)?.message ?? err}`, { timeout: 6000 });
    } finally {
      setStarting(false);
    }
  };

  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (shortcutsBlocked(e)) return;
      const tag = (e.target as HTMLElement)?.tagName;
      // Enter starts (Space still toggles a focused control); links and the filter summary keep Enter.
      if (e.key === 'Enter' && tag !== 'A' && tag !== 'SUMMARY') {
        e.preventDefault();
        void start();
      }
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  });

  const resumable = active && !active.summary;

  return (
    <main class="page home">
      <div class="row home-head">
        <h1>Train</h1>
        <span class="spacer" />
        <SyncChip />
      </div>

      <section class="panel start-panel">
        <button class="btn primary start-btn" onClick={() => void start()} disabled={starting}>
          {starting ? <span class="spinner light" aria-label="Starting" /> : resumable ? 'Resume session' : 'Start'}
        </button>
        {resumable && (
          <button
            class="btn ghost small"
            onClick={async () => {
              const s = sessionStore.get();
              if (s) await s.controller.end().catch(() => undefined);
              sessionStore.set(null);
            }}
          >
            Discard the open session
          </button>
        )}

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
              ? 'Due reviews and new concepts. Counts at half weight for your rating.'
              : 'Fresh spots from concepts you have seen. Full weight for your rating; the concept is hidden until you answer.'}
          </p>
          <div class="setup-row">
            <span class="setup-k">Style</span>
            <Seg<Style>
              label="Style"
              value={effectiveStyle}
              onChange={setStyle}
              options={[
                { id: 'guided', label: 'Guided', disabled: mode === 'rated', hint: mode === 'rated' ? 'Rated always plays Quick' : undefined },
                { id: 'quick', label: 'Quick' },
              ]}
            />
          </div>
          <p class="note setup-note">
            {mode === 'rated'
              ? 'Rated always plays Quick: the guided questions can hint at the answer.'
              : style === 'guided'
                ? 'A few short reasoning questions before you act.'
                : 'Straight to the decision.'}
          </p>
          <div class="setup-row">
            <span class="setup-k">Length</span>
            <Seg<LengthKind>
              label="Session length"
              value={settings.lengthKind}
              onChange={(v) => updateSettings({ lengthKind: v })}
              options={[
                { id: '30', label: '30 min' },
                { id: '45', label: '45 min' },
                { id: 'spots', label: 'Spots' },
              ]}
            />
            {settings.lengthKind === 'spots' && (
              <input
                type="number"
                class="num-input"
                min={1}
                max={500}
                inputMode="numeric"
                aria-label="Number of spots"
                value={settings.spots}
                onChange={(e) => updateSettings({ spots: Number((e.target as HTMLInputElement).value) })}
              />
            )}
          </div>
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
                  note: available.includes(m.id) ? undefined : 'coming soon',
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

      <TodayPanel stats={stats} newPerDay={settings.newPerDay} />
    </main>
  );
}

function TodayPanel({ stats, newPerDay }: { stats: TodayStats | null | 'error'; newPerDay: number }) {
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
          <div class="k">{s?.rating !== null && s?.rd ? `Rating · ±${Math.round(s.rd)}` : 'Rating (after your first spots)'}</div>
        </div>
        <div class="stat" title="bb lost per 100 decisions over your last 100 decisions; the arrow is the trend over all your history (down is better)">
          <div class="v">
            {s ? (s.recentPer100 !== null ? fmtBB(s.recentPer100) : '–') : <span class="skeleton" />}
            {s?.trend && <span class={`trend ${arrowCls}`}> {arrow}</span>}
          </div>
          <div class="k">EV loss, bb/100</div>
        </div>
        <div class="stat">
          <div class="v">{s ? s.due : <span class="skeleton" />}</div>
          <div class="k">Concepts due</div>
        </div>
        <div class="stat">
          <div class="v">{s ? Math.max(0, newPerDay - s.newToday) : <span class="skeleton" />}</div>
          <div class="k">
            New available today{s ? ` (of ${newPerDay})` : ''}
          </div>
        </div>
      </div>
      {s && s.decisionsToday > 0 && <p class="note">{s.decisionsToday} decisions so far today.</p>}
    </section>
  );
}
