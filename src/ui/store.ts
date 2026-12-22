/**
 * Tiny observable stores (no state library): settings, toasts and the active session.
 */
import { useEffect, useState } from 'preact/hooks';
import type { Mode, SessionOptions, SessionSummary, Style } from '../session/types';
import type { TrainerSession } from '../session/controller';
import { loadMotion } from './switch-motion';

export interface Store<T> {
  get(): T;
  set(next: T | ((prev: T) => T)): void;
  subscribe(fn: (v: T) => void): () => void;
}

export function createStore<T>(initial: T): Store<T> {
  let value = initial;
  const subs = new Set<(v: T) => void>();
  return {
    get: () => value,
    set(next) {
      const v = typeof next === 'function' ? (next as (p: T) => T)(value) : next;
      if (Object.is(v, value)) return;
      value = v;
      for (const fn of [...subs]) fn(value);
    },
    subscribe(fn) {
      subs.add(fn);
      return () => subs.delete(fn);
    },
  };
}

export function useStore<T>(store: Store<T>): T {
  const [v, setV] = useState(store.get());
  useEffect(() => {
    setV(store.get());
    return store.subscribe(setV);
  }, [store]);
  return v;
}

// ---- settings ----

/** What the Train page offers. Weak spots is practice that picks its own spots. */
export type TrainMode = Mode | 'weak';
export const TRAIN_MODES: { id: TrainMode; label: string }[] = [
  { id: 'practice', label: 'Practice' },
  { id: 'weak', label: 'Weak spots' },
  { id: 'rated', label: 'Rated' },
];

export interface Settings {
  /** Ids from looks.ts. 'today' is the base look, the only one with a dark and a light theme. */
  look: string;
  chip: string;
  motion: string;
  theme: 'dark' | 'light';
  fourColor: boolean;
  defaultMode: TrainMode;
  defaultStyle: Style;
  /** Last session set-up on Home (remembered between visits). */
  modules: string[];
  positions: string[];
  boardTypes: string[];
}

export const DEFAULT_SETTINGS: Settings = {
  look: 'today',
  chip: 'auto',
  motion: 'tilt-roll',
  theme: 'dark',
  fourColor: false,
  defaultMode: 'practice',
  defaultStyle: 'quick',
  modules: ['flop'],
  positions: [],
  boardTypes: [],
};

export const LS_SETTINGS = 'pt.settings';
/**
 * Version of the stored settings. Before 2 the default style was Guided and every visit stored it,
 * so a version-1 style is dropped (back to the new default); a style the player chose is in the
 * event log and comes back from there.
 */
const SETTINGS_VERSION = 2;

/** Settings from the localStorage mirror (instant at boot), validated against the defaults. */
export function readLocalSettings(): Settings {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(LS_SETTINGS) : null;
    const o = raw ? JSON.parse(raw) : {};
    if (o && typeof o === 'object' && o.v !== SETTINGS_VERSION) delete o.defaultStyle;
    return sanitizeSettings(o);
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

/** Keeps known keys with values of the right type; anything else falls back to the default. */
export function sanitizeSettings(x: unknown): Settings {
  const o = (typeof x === 'object' && x !== null ? x : {}) as Record<string, unknown>;
  const d = DEFAULT_SETTINGS;
  const strArr = (v: unknown, def: string[]) => (Array.isArray(v) && v.every((s) => typeof s === 'string') ? (v as string[]) : def);
  const id = (v: unknown, def: string) => (typeof v === 'string' && /^[a-z-]{1,20}$/.test(v) ? v : def);
  return {
    look: id(o.look, d.look),
    chip: id(o.chip, d.chip),
    motion: id(o.motion, d.motion),
    theme: o.theme === 'light' ? 'light' : o.theme === 'dark' ? 'dark' : d.theme,
    fourColor: typeof o.fourColor === 'boolean' ? o.fourColor : d.fourColor,
    defaultMode: TRAIN_MODES.find((m) => m.id === o.defaultMode)?.id ?? d.defaultMode,
    defaultStyle: o.defaultStyle === 'quick' || o.defaultStyle === 'guided' ? o.defaultStyle : d.defaultStyle,
    modules: strArr(o.modules, d.modules),
    positions: strArr(o.positions, d.positions),
    boardTypes: strArr(o.boardTypes, d.boardTypes),
  };
}

/** Whether the Look panel is open. */
export const lookPanel = createStore(false);

export const settingsStore = createStore<Settings>(readLocalSettings());

/** Applies the look, chip colour and deck on <html>. Resolves once the look's styles are in (at once for the base look). */
export async function applyAppearance(s: Settings): Promise<void> {
  const el = document.documentElement;
  const base = s.look === 'today';
  if (!base) await import('./looks.css').catch(() => undefined);
  // Another choice was made while the styles loaded.
  if (s !== settingsStore.get()) return;
  el.classList.toggle('light', base && s.theme === 'light');
  el.classList.toggle('four-color', s.fourColor);
  if (base) el.removeAttribute('data-look');
  else el.setAttribute('data-look', s.look);
  el.setAttribute('data-chip', s.chip);
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', getComputedStyle(el).getPropertyValue('--bg').trim());
}

/** Keys that are synced as setting events (the Home set-up stays local to the device). */
const SYNCED_KEYS: (keyof Settings)[] = ['look', 'chip', 'motion', 'theme', 'fourColor', 'defaultMode', 'defaultStyle'];

/**
 * Updates settings: mirrors to localStorage at once, and records synced keys as setting events in
 * the log (so they follow the user to other devices).
 */
export function updateSettings(patch: Partial<Settings>, opts: { record?: boolean } = {}): void {
  const prev = settingsStore.get();
  const next = sanitizeSettings({ ...prev, ...patch });
  settingsStore.set(next);
  try {
    localStorage.setItem(LS_SETTINGS, JSON.stringify({ ...next, v: SETTINGS_VERSION }));
  } catch {
    /* private mode: settings live for this visit only */
  }
  void applyAppearance(next);
  void loadMotion(next.motion);
  if (opts.record === false) return;
  const changed = SYNCED_KEYS.filter((k) => k in patch && JSON.stringify(prev[k]) !== JSON.stringify(next[k]));
  if (!changed.length) return;
  // Noted as pending first (synchronously), so a change is not lost, nor overwritten by the older
  // logged value, when the page closes before the event reaches the log.
  const t = Date.now();
  const pending = readPendingSettings();
  for (const k of changed) pending[k] = { value: next[k], t };
  writePendingSettings(pending);
  void recordSettings(changed.map((k) => [k, next[k], t]));
}

export const LS_PENDING = 'pt.settingsPending';
type PendingSettings = Record<string, { value: unknown; t: number }>;

function readPendingSettings(): PendingSettings {
  try {
    const raw = localStorage.getItem(LS_PENDING);
    const o = raw ? JSON.parse(raw) : {};
    return typeof o === 'object' && o !== null ? (o as PendingSettings) : {};
  } catch {
    return {};
  }
}

function writePendingSettings(p: PendingSettings): void {
  try {
    if (Object.keys(p).length) localStorage.setItem(LS_PENDING, JSON.stringify(p));
    else localStorage.removeItem(LS_PENDING);
  } catch {
    /* storage unavailable */
  }
}

async function recordSettings(entries: [string, unknown, number][]): Promise<void> {
  try {
    const [{ createEvent }, db, version] = await Promise.all([import('../data/events'), import('../data/db'), import('../../content/version.json')]);
    const device = await db.getDeviceId();
    const ctx = { device, sessionId: 'settings', contentVersion: (version.default ?? version).contentVersion };
    await db.appendEvents(entries.map(([key, value, t]) => createEvent({ kind: 'setting', key, value }, ctx, t)));
    // Recorded: drop the pending entries (unless the key changed again meanwhile).
    const pending = readPendingSettings();
    for (const [key, , t] of entries) if (pending[key]?.t === t) delete pending[key];
    writePendingSettings(pending);
  } catch (err) {
    console.warn('Could not record settings', err);
  }
}

/** Records setting changes that did not reach the log before the page closed (called at boot). */
export function flushPendingSettings(): void {
  const pending = readPendingSettings();
  const entries = Object.entries(pending)
    .filter(([k]) => (SYNCED_KEYS as string[]).includes(k))
    .map(([k, v]) => [k, v.value, Number(v.t) || Date.now()] as [string, unknown, number]);
  if (entries.length) void recordSettings(entries);
  else writePendingSettings({});
}

/** Applies settings resolved from the event log (e.g. after a sync) without re-recording them. */
export function adoptLoggedSettings(logged: Record<string, unknown>): void {
  // A local change still on its way to the log is newer than what the log says.
  const pending = readPendingSettings();
  const patch: Partial<Settings> = {};
  for (const k of SYNCED_KEYS) if (k in logged && !(k in pending)) (patch as Record<string, unknown>)[k] = logged[k];
  if (Object.keys(patch).length) updateSettings(patch, { record: false });
}

// ---- toasts ----

export interface Toast {
  id: number;
  text: string;
  actions: { label: string; run: () => void }[];
  /** ms; 0 = stays until dismissed. */
  timeout: number;
}

export const toastStore = createStore<Toast[]>([]);
let toastId = 0;
const toastTimers = new Map<number, ReturnType<typeof setTimeout>>();

export function toast(text: string, opts: { actions?: Toast['actions']; timeout?: number } = {}): void {
  const t: Toast = { id: ++toastId, text, actions: opts.actions ?? [], timeout: opts.timeout ?? 2600 };
  toastStore.set((list) => {
    const next = [...list, t];
    const transient = next.filter(item => item.timeout > 0);
    return transient.length > 3 ? next.filter(item => item !== transient[0]) : next;
  });
  if (t.timeout > 0) toastTimers.set(t.id, setTimeout(() => dismissToast(t.id), t.timeout));
}

export function dismissToast(id: number): void {
  clearTimeout(toastTimers.get(id));
  toastTimers.delete(id);
  toastStore.set(list => list.filter(t => t.id !== id));
}

// ---- active session ----

export interface ActiveSession {
  controller: TrainerSession;
  options: SessionOptions;
  startedAt: number;
  /** Set when the session is over. */
  summary?: SessionSummary;
}

export const sessionStore = createStore<ActiveSession | null>(null);
