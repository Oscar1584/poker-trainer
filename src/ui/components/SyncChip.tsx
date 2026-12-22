import { useEffect, useState } from 'preact/hooks';
import { fmtAgo } from '../format';
import type { SyncStatus } from '../../data/sync';

/** Hook: current sync status, or null while loading / when sync is not part of the build. */
export function useSyncStatus() {
  const [mod, setMod] = useState<typeof import('../../data/sync') | null>();
  const [status, setStatus] = useState<SyncStatus | null>(null);
  useEffect(() => {
    let active = true;
    let off: (() => void) | undefined;
    void import('../../data/sync').then(m => {
      if (!active) return;
      setMod(m);
      if (m.syncAvailable()) off = m.onSyncStatus(setStatus);
    }).catch(() => active && setMod(null));
    return () => {
      active = false;
      off?.();
    };
  }, []);
  const [, setNow] = useState(Date.now);
  useEffect(() => {
    if (!status?.lastSync) return;
    const timer = setInterval(() => setNow(Date.now()), 60000);
    return () => clearInterval(timer);
  }, [status?.lastSync]);
  return { mod, status, available: !!mod?.syncAvailable() };
}

const LABEL: Record<Exclude<SyncStatus['state'], 'off'>, string> = {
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
    <a class={`chip ${cls}`} href={s.state === 'off' ? '#/settings?s=sync' : '#/settings'} title={title}>
      {s.state === 'off' ? 'Set up sync' : LABEL[s.state]}
      {s.state === 'idle' && s.lastSync ? ` · ${fmtAgo(s.lastSync, Date.now())}` : ''}
    </a>
  );
}
