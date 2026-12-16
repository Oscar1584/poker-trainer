import type { FirebaseOptions } from 'firebase/app';

/**
 * Firebase web config for sync, read at build time from VITE_FIREBASE_CONFIG (a JSON object, as
 * shown in Firebase console > Project settings > Your apps > Web app). Locally it comes from
 * .env.local; the deploy workflow takes it from the repository variable FIREBASE_CONFIG.
 *
 * These values are public by design: they only identify the Firebase project and are shipped to
 * every browser that loads the app. They grant no access on their own. What protects the data is
 * firestore.rules, which lets only the owner's signed-in account read or write its own logs.
 *
 * Without the variable the app builds without sync (the sync UI then stays hidden).
 */
export const firebaseConfig: FirebaseOptions | null = parseConfig(import.meta.env.VITE_FIREBASE_CONFIG);

function parseConfig(raw: string | undefined): FirebaseOptions | null {
  if (!raw) return null;
  try {
    const cfg = JSON.parse(raw) as FirebaseOptions;
    return cfg && typeof cfg.apiKey === 'string' && typeof cfg.projectId === 'string' ? cfg : null;
  } catch {
    console.warn('VITE_FIREBASE_CONFIG is not valid JSON; sync is off');
    return null;
  }
}
