/**
 * Sends a report to the project's Firebase project, where a scheduled GitHub Action turns it into a
 * public issue (scripts/reports-to-issues.mjs). The player signs in anonymously, so no account is
 * needed; firestore.rules only lets them create a report (never read one) and at most one a minute.
 *
 * Uses a separate Firebase app instance, so the anonymous sign-in never touches the sync account.
 */
import type { Auth } from 'firebase/auth';
import { firebaseConfig } from './firebase-config';
import { reportProblems, type Report } from './report';

export const reportSendingAvailable = (): boolean => !!firebaseConfig;

let authPromise: Promise<Auth> | null = null;

async function reportsAuth(): Promise<Auth> {
  if (!authPromise) {
    authPromise = (async () => {
      const { getApps, initializeApp } = await import('firebase/app');
      const { getAuth, initializeAuth, browserLocalPersistence } = await import('firebase/auth');
      const app = getApps().find((a) => a.name === 'reports') ?? initializeApp(firebaseConfig!, 'reports');
      let auth: Auth;
      try {
        auth = initializeAuth(app, { persistence: browserLocalPersistence });
      } catch (error) {
        if ((error as { code?: string }).code !== 'auth/already-initialized') throw error;
        auth = getAuth(app);
      }
      await auth.authStateReady();
      return auth;
    })();
    authPromise.catch(() => (authPromise = null));
  }
  return authPromise;
}

export async function sendReport(r: Report): Promise<void> {
  const [problem] = reportProblems(r);
  if (problem) throw new Error(problem);
  if (!firebaseConfig) throw new Error('Sending reports is not set up in this build.');
  const auth = await reportsAuth();
  const { signInAnonymously } = await import('firebase/auth');
  const user = auth.currentUser ?? (await signInAnonymously(auth)).user;
  const { getFirestore, collection, doc, serverTimestamp, writeBatch } = await import('firebase/firestore/lite');
  const db = getFirestore(auth.app);
  const report = doc(collection(db, 'reports'));
  const limit = doc(db, 'reportLimits', user.uid);
  const data = {
    category: r.category,
    title: r.title,
    text: r.text,
    details: r.details,
    ...(r.github ? { github: r.github } : {}),
    ...(r.spot ? { spot: r.spot } : {}),
    createdAt: serverTimestamp(),
  };
  const commit = (stamp: { last: ReturnType<typeof serverTimestamp>; reportId?: string }) => {
    const batch = writeBatch(db);
    batch.set(limit, stamp);
    batch.set(report, data);
    return batch.commit();
  };
  const last = serverTimestamp();
  try {
    await commit({ last, reportId: report.id });
  } catch (error) {
    // During rollout, older rules accept only the timestamp. Never retry an ambiguous network failure.
    if ((error as { code?: string }).code !== 'permission-denied') throw error;
    await commit({ last });
  }
}

/** A failure in words for the player. */
export function reportErrorMessage(e: unknown): string {
  const code = (e as { code?: string })?.code ?? '';
  if (code.includes('permission-denied')) return 'It was refused. If you sent another report less than a minute ago, wait a moment and try again.';
  if (code.includes('network') || code.includes('unavailable')) return 'You seem to be offline.';
  if (code.includes('admin-restricted') || code.includes('operation-not-allowed')) return 'Sending reports is not switched on yet. Use "Open on GitHub instead".';
  return (e as Error)?.message || 'Something went wrong.';
}
