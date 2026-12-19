import type { TrainerSession } from '../session/controller';
import type { SessionController, SessionOptions } from '../session/types';
import type { Module } from '../strategy/types';

export interface CreatedSession {
  controller: SessionController;
  demo: boolean;
}

const mock = () => import.meta.env.DEV && typeof location !== 'undefined' && /[?&]mock\b/.test(location.search + location.hash);

export async function availableModules(): Promise<Module[]> {
  if (mock()) return ['preflop', 'flop', 'hand'];
  return (await import('../spots/curriculum')).availableModules();
}

/** Warm up the worker while the player chooses a drill. Start retries a failed import. */
export function preloadSessionEngine(): void {
  if (mock()) return;
  void import('../session/controller').catch(() => undefined);
  void import('../strategy/client').then(c => c.warmStrategyWorker()).catch(() => undefined);
}

export async function createSessionController(options: SessionOptions): Promise<CreatedSession> {
  if (import.meta.env.DEV && mock()) {
    if (options.modules.includes('hand')) {
      const { createStandInHandSession } = await import('./mock/standInSession');
      const seed = crypto.getRandomValues(new Uint32Array(1))[0];
      return { controller: createStandInHandSession(options, seed), demo: true };
    }
    const { createMockSession } = await import('./mock/mockController');
    return { controller: createMockSession(options), demo: true };
  }
  const { createSession, defaultDeps } = await import('../session/controller');
  const controller = createSession(options, await defaultDeps());
  await controller.ready();
  return { controller, demo: false };
}

/** Engine extras (practice queue exhausted, nothing to rate, more new concepts), when the controller has them. */
export type SessionExtras = Partial<Pick<TrainerSession, 'status' | 'moreNewAvailable' | 'continueWithNew'>>;
export const extras = (c: SessionController): SessionExtras => c as SessionExtras;
