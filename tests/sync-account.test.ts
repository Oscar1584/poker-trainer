import 'fake-indexeddb/auto';
import { expect, it, vi } from 'vitest';

vi.mock('../src/data/firebase-config', () => ({ firebaseConfig: {} }));
vi.mock('firebase/app', () => ({
  getApps: () => [{ name: 'reports' }, { name: '[DEFAULT]' }],
  initializeApp: vi.fn(),
}));

// Every auth function sync imports must exist on the mock, or the import itself throws.
const authFns = () => ({
  indexedDBLocalPersistence: {}, signInWithEmailAndPassword: vi.fn(), createUserWithEmailAndPassword: vi.fn(),
  sendPasswordResetEmail: vi.fn(), reauthenticateWithCredential: vi.fn(), EmailAuthProvider: {}, deleteUser: vi.fn(), signOut: vi.fn(),
});

it('uses the sync app and ignores a late auth result after sign-out', async () => {
  let ready!: () => void;
  const waiting = new Promise<void>(resolve => { ready = resolve; });
  const authStateReady = vi.fn(() => waiting);
  const initializeAuth = vi.fn(() => ({ authStateReady, currentUser: { uid: 'test' } }));
  vi.doMock('firebase/auth', () => ({ ...authFns(), initializeAuth }));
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
    ...authFns(), initializeAuth: () => ({ authStateReady: async () => {}, currentUser: { uid: 'other' } }),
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

function mockAuth(extra: Record<string, unknown> = {}, currentUser: unknown = { uid: 'test' }) {
  vi.doMock('firebase/auth', () => ({
    ...authFns(), initializeAuth: () => ({ authStateReady: async () => {}, currentUser }), ...extra,
  }));
}

it('creates an account, trims the email and signs it in', async () => {
  vi.resetModules();
  const createUserWithEmailAndPassword = vi.fn(async () => ({ user: { uid: 'new', email: 'a@b.test' } }));
  mockAuth({ createUserWithEmailAndPassword });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
  try {
    const sync = await import('../src/data/sync');
    await sync.createAccount(' a@b.test ', 'longenough');
    expect(createUserWithEmailAndPassword).toHaveBeenCalledWith(expect.anything(), 'a@b.test', 'longenough');
    expect(sync.currentUser()).toEqual({ uid: 'new', email: 'a@b.test' });
  } finally {
    vi.unstubAllGlobals();
  }
});

it('reports a readable error when the email is taken', async () => {
  vi.resetModules();
  mockAuth({ createUserWithEmailAndPassword: vi.fn(async () => { throw { code: 'auth/email-already-in-use' }; }) });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
  try {
    const sync = await import('../src/data/sync');
    await expect(sync.createAccount('a@b.test', 'longenough')).rejects.toThrow(/already exists/);
    expect(sync.currentUser()).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('sends a password reset to the trimmed email', async () => {
  vi.resetModules();
  const sendPasswordResetEmail = vi.fn(async () => {});
  mockAuth({ sendPasswordResetEmail });
  try {
    const sync = await import('../src/data/sync');
    await sync.sendPasswordReset(' a@b.test ');
    expect(sendPasswordResetEmail).toHaveBeenCalledWith(expect.anything(), 'a@b.test');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('deletes the logs, then the account, after checking the password', async () => {
  vi.resetModules();
  const order: string[] = [];
  const authUser = { uid: 'test' };
  const reauthenticateWithCredential = vi.fn(async () => { order.push('reauth'); });
  const deleteUser = vi.fn(async () => { order.push('user'); });
  mockAuth({
    reauthenticateWithCredential, deleteUser,
    EmailAuthProvider: { credential: (email: string, password: string) => ({ email, password }) },
  }, authUser);
  vi.doMock('firebase/firestore/lite', async importOriginal => ({
    ...await importOriginal<typeof import('firebase/firestore/lite')>(),
    getFirestore: vi.fn(), collection: vi.fn(), query: vi.fn(), limit: vi.fn(),
    getDocs: vi.fn(async () => { order.push('logs'); return { empty: true, docs: [] }; }),
  }));
  const hint = vi.fn();
  vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ uid: 'test', email: 'a@b.test' }), setItem: vi.fn(), removeItem: hint });
  try {
    const sync = await import('../src/data/sync');
    await sync.deleteAccount('secret123');
    expect(reauthenticateWithCredential).toHaveBeenCalledWith(authUser, { email: 'a@b.test', password: 'secret123' });
    expect(order).toEqual(['reauth', 'logs', 'user']);
    expect(sync.currentUser()).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('keeps the logs and the account when the password is wrong', async () => {
  vi.resetModules();
  const deleteUser = vi.fn();
  const getDocs = vi.fn();
  mockAuth({
    deleteUser, reauthenticateWithCredential: vi.fn(async () => { throw { code: 'auth/wrong-password' }; }),
    EmailAuthProvider: { credential: () => ({}) },
  });
  vi.doMock('firebase/firestore/lite', async importOriginal => ({
    ...await importOriginal<typeof import('firebase/firestore/lite')>(), getFirestore: vi.fn(), getDocs,
  }));
  vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ uid: 'test', email: 'a@b.test' }) });
  try {
    const sync = await import('../src/data/sync');
    await expect(sync.deleteAccount('nope')).rejects.toThrow('Wrong email or password.');
    expect(getDocs).not.toHaveBeenCalled();
    expect(deleteUser).not.toHaveBeenCalled();
    expect(sync.currentUser()).toEqual({ uid: 'test', email: 'a@b.test' });
  } finally {
    vi.unstubAllGlobals();
  }
});
