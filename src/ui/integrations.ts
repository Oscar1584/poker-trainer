/**
 * Lazy access to optional modules (session controller, sync, export, copy-prompt, re-grading).
 *
 * They are loaded through import.meta.glob with exact file names: a file that is not in the build
 * simply resolves to null, so the UI can show "not available" instead of failing to build. Each
 * loader caches its promise, so a module is fetched once.
 */
import type { Feedback, SessionController, SessionOptions } from '../session/types';

// ---- expected module shapes ----

export interface SessionModule {
  createSession(options: SessionOptions, deps?: unknown): SessionController | Promise<SessionController>;
  /** Optional: default dependencies for createSession. */
  defaultDeps?: () => unknown | Promise<unknown>;
  /** Optional: modules the engine can deal right now. */
  availableModules?: readonly string[] | (() => readonly string[]);
}

export type SyncState = 'off' | 'idle' | 'syncing' | 'error' | 'offline';
export interface SyncStatus {
  state: SyncState;
  lastSync?: number;
  error?: string;
}
export interface SyncModule {
  syncAvailable(): boolean;
  signIn(email: string, password: string): Promise<void>;
  signOut(): Promise<void>;
  currentUser(): { email: string; uid: string } | null;
  syncNow(): Promise<{ pushed: number; pulled: number }>;
  pauseSync(): Promise<void>;
  resumeSync(): void;
  deleteRemoteLogs(): Promise<number>;
  onSyncStatus(cb: (s: SyncStatus) => void): () => void;
  /** Optional: starts background sync (idempotent). */
  startAutoSync?: () => void;
  /** Optional: local events not yet pushed. */
  pendingSyncCount?: () => Promise<number>;
}

export type ExportScope = 'session' | 'all' | 'range';
export type ExportFormat = 'json' | 'csv' | 'md' | 'backup';
export interface ExportModule {
  exportData(
    opts: { scope: ExportScope; sessionId?: string; from?: number; to?: number },
    format: ExportFormat,
  ): Promise<{ filename: string; mime: string; text: string }>;
  importBackup(text: string): Promise<{ added: number }>;
}

export interface PromptModule {
  spotPromptForClaude(feedback: Feedback): string;
  openClaudeUrl(text: string): string | null;
}

export interface RegradeChangeRow {
  id: string;
  spotId: string;
  before: { grade: string; evLoss: number };
  after: { grade: string; evLoss: number };
}
export interface RegradeModule {
  regradeAll(): Promise<{
    changed: RegradeChangeRow[];
    checked?: number;
    failed?: { id: string; error: string }[];
    /** New values per decision id (used to show re-graded stats). */
    results?: Map<string, { grade: string; evLoss: number; bestId: string }>;
  }>;
}

// ---- loaders ----

const sessionMods = import.meta.glob(['../session/controller.ts']);
// The postflop model (main-thread entry, which talks to the strategy worker) and its explanations.
const modelMods = import.meta.glob(['../strategy/postflop/index.ts', '../strategy/postflop/explain.ts']);
const dataMods = import.meta.glob(['../data/sync.ts', '../data/export.ts', '../data/aiprompt.ts', '../data/regrade.ts']);

const cache = new Map<string, Promise<unknown>>();
const loaded = new Map<string, unknown>();

function load<T>(mods: Record<string, () => Promise<unknown>>, path: string): Promise<T | null> {
  let p = cache.get(path);
  if (!p) {
    const loader = mods[path];
    p = loader
      ? loader().then(
          (m) => {
            loaded.set(path, m);
            return m;
          },
          (err) => {
            console.warn(`Could not load ${path}`, err);
            cache.delete(path); // allow a retry (e.g. a flaky network on first load)
            return null;
          },
        )
      : Promise.resolve(null);
    cache.set(path, p);
  }
  return p as Promise<T | null>;
}

export const hasSessionEngine = (): boolean => '../session/controller.ts' in sessionMods;
export const loadSessionModule = () => load<SessionModule>(sessionMods, '../session/controller.ts');

/** The postflop model module, if the build has one (shape checked by the session adapter). */
export async function loadPostflopModelModule(): Promise<Record<string, unknown> | null> {
  for (const path of ['../strategy/postflop/index.ts']) {
    if (!(path in modelMods)) continue;
    const m = await load<Record<string, unknown>>(modelMods, path);
    if (m) return m;
  }
  return null;
}
export const hasPostflopModel = (): boolean => '../strategy/postflop/index.ts' in modelMods;
export const loadPostflopExplainModule = () => load<Record<string, unknown>>(modelMods, '../strategy/postflop/explain.ts');

/** Development aid: "mock" in the page query or hash query forces the demo session controller (dev builds only). */
export const forceMockSession = (): boolean => import.meta.env.DEV && typeof location !== 'undefined' && /[?&]mock\b/.test(location.search + location.hash);

export const loadSync = () => load<SyncModule>(dataMods, '../data/sync.ts');
export const loadExport = () => load<ExportModule>(dataMods, '../data/export.ts');
export const loadPrompt = () => load<PromptModule>(dataMods, '../data/aiprompt.ts');
export const loadRegrade = () => load<RegradeModule>(dataMods, '../data/regrade.ts');

/** Synchronous access to an already-loaded module (for handlers that must run inside a tap). */
export const promptModuleNow = (): PromptModule | null => (loaded.get('../data/aiprompt.ts') as PromptModule | undefined) ?? null;
