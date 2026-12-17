/**
 * Creates session controllers for the UI. Uses the real engine (src/session/controller.ts) when it
 * is part of the build, and falls back to the demo controller otherwise, so the screens can be
 * developed and tested before every engine part lands. This file is the single integration point.
 */
import type { SessionDeps, TrainerSession } from '../session/controller';
import type { SessionController, SessionOptions } from '../session/types';
import type { PostflopModelApi } from '../strategy/postflop/context';
import type { GradeResult, Module, Spot, StrategyResult } from '../strategy/types';
import type { Explanation } from '../session/types';
import {
  forceMockSession,
  hasPostflopModel,
  hasSessionEngine,
  loadPostflopExplainModule,
  loadPostflopModelModule,
  loadSessionModule,
} from './integrations';

export interface CreatedSession {
  controller: SessionController;
  /** True when the demo controller is in use (the UI shows a banner). */
  demo: boolean;
}

const POSTFLOP_MODULES: readonly Module[] = ['flop', 'turn', 'hand'];
const useEngine = (): boolean => hasSessionEngine() && !forceMockSession();

/** Modules that can be dealt right now (the others are shown as "coming soon"). */
export async function availableModules(): Promise<Module[]> {
  // Dev demo: full hands run on the real engine with the stand-in model (see createSessionController).
  if (import.meta.env.DEV && forceMockSession()) return ['preflop', 'flop', 'hand'];
  if (!useEngine()) return ['preflop', 'flop'];
  try {
    const cur = await import('../spots/curriculum');
    // Postflop spots need the postflop model to deal them; without it only preflop is offered.
    // (A cheap file check: Home must not start the model just to grey out a chip.)
    const model = hasPostflopModel();
    return cur.availableModules().filter((m) => model || !POSTFLOP_MODULES.includes(m));
  } catch (err) {
    console.warn('Could not read the module list', err);
    return ['preflop'];
  }
}

/** Starts loading the session code in the background (called when Home is shown). */
export function preloadSessionEngine(): void {
  if (useEngine()) {
    void loadSessionModule();
    // Start the strategy worker now: loading the postflop model is the slow part of the first flop spot.
    if (hasPostflopModel()) void import('../strategy/client').then((c) => c.warmStrategyWorker()).catch(() => {});
  } else void import('./mock/mockController');
}

/** The postflop model, created once per page (a factory may start a worker, so it is never called twice). */
let modelP: Promise<PostflopModelApi | null> | null = null;
function loadPostflopModel(): Promise<PostflopModelApi | null> {
  if (!modelP) {
    modelP = findPostflopModel();
    modelP.then(
      (m) => m === null && (modelP = null), // allow a retry after a failed chunk load
      () => (modelP = null),
    );
  }
  return modelP;
}

/** Finds the model API in the postflop model module, whatever it is called there. */
async function findPostflopModel(): Promise<PostflopModelApi | null> {
  if (!hasPostflopModel()) return null;
  const m = await loadPostflopModelModule();
  if (!m) return null;
  const isApi = (x: unknown): x is PostflopModelApi => !!x && typeof (x as PostflopModelApi).nodeContext === 'function';
  for (const k of ['postflopModel', 'model', 'default']) if (isApi(m[k])) return m[k];
  for (const k of ['createPostflopModel', 'createModel', 'postflopModelClient']) {
    const f = m[k];
    if (typeof f === 'function') {
      const api = await (f as () => unknown)();
      if (isApi(api)) return api;
    }
  }
  if (typeof m.nodeContext === 'function') return m as unknown as PostflopModelApi;
  return null;
}

async function loadPostflopExplain(): Promise<SessionDeps['explainPostflop'] | undefined> {
  const m = await loadPostflopExplainModule();
  const f = m?.explainPostflop;
  return typeof f === 'function' ? (f as (r: StrategyResult, g: GradeResult, s: Spot) => Explanation) : undefined;
}

/** Stands in for the postflop model until it ships: postflop concepts are then skipped. */
const NO_MODEL: PostflopModelApi = {
  nodeContext: () => Promise.reject(new Error('The postflop model is not part of this build yet')),
};

/** A fresh session seed. Seeding a session is the UI's job; everything dealt from it is deterministic. */
export function sessionSeed(): number {
  try {
    return crypto.getRandomValues(new Uint32Array(1))[0];
  } catch {
    return Date.now() >>> 0;
  }
}

/** Minutes east of UTC at time t (local time zone, daylight saving included). */
export const localUtcOffset = (t: number): number => -new Date(t).getTimezoneOffset();

/** The real engine's dependencies: event log, strategy, postflop model, clock and seed. */
export async function buildSessionDeps(overrides: Partial<SessionDeps> = {}): Promise<SessionDeps> {
  const [db, strategy, model, explain] = await Promise.all([
    import('../data/db'),
    import('../strategy/index'),
    loadPostflopModel(),
    loadPostflopExplain(),
  ]);
  const device = await db.getDeviceId().catch(() => 'local');
  const deps: SessionDeps = {
    getStrategy: strategy.getStrategy,
    model: model ?? NO_MODEL,
    db: { append: (e) => db.appendEvent(e), all: () => db.allEvents() },
    now: Date.now,
    seed: sessionSeed(),
    device,
    utcOffsetMinutes: localUtcOffset,
  };
  if (explain) deps.explainPostflop = explain;
  if (model) {
    // Full hands: villain answers and trainer-played follow-ups need only the actions.
    const client = await import('../strategy/client');
    deps.actions = client.postflopActions;
    deps.untrainedStrategy = client.postflopActions;
  }
  return { ...deps, ...overrides };
}

export async function createSessionController(options: SessionOptions): Promise<CreatedSession> {
  if (import.meta.env.DEV && forceMockSession() && options.modules.includes('hand')) {
    const { createStandInHandSession } = await import('./mock/standInSession');
    return { controller: createStandInHandSession(options, sessionSeed()), demo: true };
  }
  if (useEngine()) {
    const mod = await loadSessionModule();
    if (mod && typeof mod.createSession === 'function') {
      const deps = mod.defaultDeps ? await mod.defaultDeps() : await buildSessionDeps();
      const controller = await mod.createSession(options, deps);
      // Surface a broken event log or set-up here, where Start can report it.
      await (controller as Partial<TrainerSession>).ready?.();
      return { controller, demo: false };
    }
  }
  const { createMockSession } = await import('./mock/mockController');
  return { controller: createMockSession(options), demo: true };
}

/** Engine extras (practice queue exhausted, nothing to rate, more new concepts), when the controller has them. */
export type SessionExtras = Partial<Pick<TrainerSession, 'status' | 'moreNewAvailable' | 'continueWithNew'>>;
export const extras = (c: SessionController): SessionExtras => c as SessionExtras;
