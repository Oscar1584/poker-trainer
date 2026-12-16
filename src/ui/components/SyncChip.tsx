import { useEffect, useState } from 'preact/hooks';
import { fmtAgo } from '../format';
import { type SyncStatus, loadSync } from '../integrations';

/** Hook: current sync status, or null while loading / when sync is not part of the build. */
export function useSyncStatus(): { status: SyncStatus | null; available: boolean } {
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    let off: (() => void) | undefined;
    let alive = true;
    void loadSync().then((m) => {
      if (!alive || !m) return;
      try {
        if (!m.syncAvailable()) return;
        setAvailable(true);
        off = m.onSyncStatus((s) => alive && setStatus(s));
      } catch (err) {
        console.warn('Sync status unavailable', err);
      }
    });
    return () => {
      alive = false;
      off?.();
    };
  }, []);
  return { status, available };
}

const LABEL: Record<SyncStatus['state'], string> = {
  off: 'Sync off',
  idle: 'Synced',
  syncing: 'Syncing…',
  error: 'Sync error',
  offline: 'Offline',
};

export function SyncChip() {
  const { status, available } = useSyncStatus();
  if (!available)
    return (
      <a class="chip" href="#/settings" title="Sync between devices is not set up">
        Local only
      </a>
    );
  const s = status ?? { state: 'off' as const };
  const cls = s.state === 'idle' ? 'clear' : s.state === 'error' ? 'uncertain' : s.state === 'offline' ? 'close' : '';
  const title = s.error ? s.error : s.lastSync ? `Last sync ${fmtAgo(s.lastSync, Date.now())}` : undefined;
  return (
    <a class={`chip ${cls}`} href="#/settings" title={title}>
      {LABEL[s.state]}
      {s.state === 'idle' && s.lastSync ? ` · ${fmtAgo(s.lastSync, Date.now())}` : ''}
    </a>
  );
}
