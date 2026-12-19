import 'fake-indexeddb/auto';
import { expect, it, vi } from 'vitest';

vi.mock('../src/data/firebase-config', () => ({ firebaseConfig: {} }));
vi.mock('firebase/app', () => ({
  getApps: () => [{ name: 'reports' }, { name: '[DEFAULT]' }],
  initializeApp: vi.fn(),
}));

it('uses the sync app and ignores a late auth result after sign-out', async () => {
  let ready!: () => void;
  const waiting = new Promise<void>(resolve => { ready = resolve; });
  const authStateReady = vi.fn(() => waiting);
  const initializeAuth = vi.fn(() => ({ authStateReady, currentUser: { uid: 'test' } }));
  vi.doMock('firebase/auth', () => ({
    initializeAuth, signOut: vi.fn(), signInWithEmailAndPassword: vi.fn(), indexedDBLocalPersistence: {},
  }));
  vi.doMock('firebase/firestore/lite', async importOriginal => ({
    ...await importOriginal<typeof import('firebase/firestore/lite')>(), getFirestore: () => ({}),
  }));
  vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ uid: 'test', email: 'test' }), removeItem: vi.fn() });
  try {
    const sync = await import('../src/data/sync');
    const states: string[] = [];
    const off = sync.onSyncStatus(s => states.push(s.state));
    const run = sync.syncNow();
    await vi.waitFor(() => expect(authStateReady).toHaveBeenCalled());
    expect(initializeAuth).toHaveBeenCalledWith({ name: '[DEFAULT]' }, expect.anything());
    await sync.signOut();
    ready();
    await run;
    expect(sync.currentUser()).toBeNull();
    expect(states.at(-1)).toBe('off');
    off();
  } finally {
    ready();
    vi.unstubAllGlobals();
  }
});

it('stops a remote reset when Firebase has switched accounts', async () => {
  vi.resetModules();
  const getDocs = vi.fn(async () => ({ empty: true, docs: [] }));
  vi.doMock('firebase/auth', () => ({
    initializeAuth: () => ({ authStateReady: async () => {}, currentUser: { uid: 'other' } }),
    signInWithEmailAndPassword: vi.fn(), signOut: vi.fn(), indexedDBLocalPersistence: {},
  }));
  vi.doMock('firebase/firestore/lite', async importOriginal => ({
    ...await importOriginal<typeof import('firebase/firestore/lite')>(),
    getFirestore: vi.fn(), getDocs, collection: vi.fn(), query: vi.fn(), limit: vi.fn(),
  }));
  vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ uid: 'test', email: 'test' }) });
  try {
    const sync = await import('../src/data/sync');
    await sync.pauseSync();
    await expect(sync.deleteRemoteLogs('test')).rejects.toThrow(/account changed/i);
    expect(getDocs).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});
