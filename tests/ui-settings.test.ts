import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** Minimal browser globals for the settings store (theme classes and the localStorage mirror). */
function stubBrowser(): Map<string, string> {
  const mem = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, String(v)),
    removeItem: (k: string) => void mem.delete(k),
    key: (i: number) => [...mem.keys()][i] ?? null,
    get length() {
      return mem.size;
    },
  });
  const classes = new Set<string>();
  vi.stubGlobal('document', {
    documentElement: { classList: { toggle: (c: string, on: boolean) => (on ? classes.add(c) : classes.delete(c)) } },
    querySelector: () => null,
  });
  return mem;
}

describe('settings persistence', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
  });

  it('keeps a local change that has not reached the log over the older logged value', async () => {
    const mem = stubBrowser();
    const store = await import('../src/ui/store');
    store.updateSettings({ theme: 'light' });
    // Noted as pending at once, before the event is written.
    expect(JSON.parse(mem.get(store.LS_PENDING)!).theme.value).toBe('light');
    // The log still says dark (the event did not land yet): the local change wins.
    store.adoptLoggedSettings({ theme: 'dark', newPerDay: 15 });
    expect(store.settingsStore.get().theme).toBe('light');
    expect(store.settingsStore.get().newPerDay).toBe(15);
  });

  it('clears the pending note once the change is in the log', async () => {
    const mem = stubBrowser();
    const store = await import('../src/ui/store');
    store.updateSettings({ fourColor: true });
    await vi.waitFor(() => expect(mem.get(store.LS_PENDING)).toBeUndefined(), { timeout: 5000 });
    const db = await import('../src/data/db');
    const events = await db.allEvents();
    expect(events.some((e) => e.kind === 'setting' && e.key === 'fourColor' && e.value === true)).toBe(true);
  });

  it('re-records pending changes left by a closed page', async () => {
    const mem = stubBrowser();
    mem.set('pt.settingsPending', JSON.stringify({ newPerDay: { value: 7, t: 1_700_000_000_000 } }));
    const store = await import('../src/ui/store');
    store.flushPendingSettings();
    await vi.waitFor(() => expect(mem.get(store.LS_PENDING)).toBeUndefined(), { timeout: 5000 });
    const db = await import('../src/data/db');
    const ev = (await db.allEvents()).find((e) => e.kind === 'setting' && e.key === 'newPerDay');
    expect(ev && ev.kind === 'setting' && ev.value).toBe(7);
    expect(ev?.t).toBe(1_700_000_000_000);
  });
});
