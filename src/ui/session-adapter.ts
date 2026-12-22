import type { TrainerSession } from '../session/controller';
import type { SessionOptions } from '../session/types';
import { navigate } from './router';
import { sessionStore, toast } from './store';

/** Warms up the worker while the player chooses a drill. Start retries a failed import. */
export function preloadSession(): void {
  void import('../session/controller').catch(() => undefined);
  void import('../strategy/client').then((c) => c.warmStrategyWorker()).catch(() => undefined);
}

export async function startSession(options: SessionOptions): Promise<TrainerSession> {
  const { createSession, defaultDeps } = await import('../session/controller');
  const session = createSession(options, await defaultDeps());
  await session.ready();
  return session;
}

/** Starts a session and shows it, unless the player has left the page (`waiting`) in the meantime. */
export async function openSession(options: SessionOptions, waiting: () => boolean): Promise<void> {
  try {
    const controller = await startSession(options);
    if (!waiting()) {
      await controller.end();
      return;
    }
    sessionStore.set({ controller, options, startedAt: Date.now() });
    navigate('session');
  } catch (err) {
    console.error(err);
    toast(`Could not start the session: ${(err as Error)?.message ?? err}`, { timeout: 6000 });
  }
}
