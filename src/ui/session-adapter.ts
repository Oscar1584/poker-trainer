import type { TrainerSession } from '../session/controller';
import type { SessionOptions } from '../session/types';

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
