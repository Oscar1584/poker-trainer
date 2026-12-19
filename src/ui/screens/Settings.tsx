import { useEffect, useState } from 'preact/hooks';
import type { Mode, Style } from '../../session/types';
import { Modal, Seg, downloadText } from '../components/Controls';
import { ReportButton } from '../components/ReportButton';
import { appDetails } from '../../data/report';
import { Cards } from '../components/PlayingCard';
import { useSyncStatus } from '../components/SyncChip';
import { invalidateData, loadData } from '../data';
import { dateRange, fmtAgo, fmtDateTime, toDateInput } from '../format';
import type { ExportFormat, ExportScope } from '../../data/export';
import { sessionStore, settingsStore, toast, updateSettings, useStore } from '../store';

export default function SettingsScreen() {
  const s = useStore(settingsStore);
  const sync = useSyncStatus();
  return (
    <main class="page settings">
      <h1>Settings</h1>

      <section class="panel">
        <h2>Appearance</h2>
        <div class="setting-row">
          <span>Theme</span>
          <Seg<'dark' | 'light'>
            label="Theme"
            value={s.theme}
            onChange={(v) => updateSettings({ theme: v })}
            options={[
              { id: 'dark', label: 'Dark' },
              { id: 'light', label: 'Light' },
            ]}
          />
        </div>
        <div class="setting-row">
          <label class="inline switch">
            <input type="checkbox" checked={s.fourColor} onChange={(e) => updateSettings({ fourColor: (e.target as HTMLInputElement).checked })} />
            <span>Four-colour deck</span>
          </label>
          <Cards cards={[51, 38, 25, 12]} size={13} />
        </div>
        <p class="note">Four colours make suits easier to tell apart: spades black, hearts red, diamonds blue, clubs green.</p>
      </section>

      <section class="panel">
        <h2>Training</h2>
        <div class="setting-row">
          <span>Default mode</span>
          <Seg<Mode>
            label="Default mode"
            value={s.defaultMode}
            onChange={(v) => updateSettings({ defaultMode: v })}
            options={[
              { id: 'practice', label: 'Practice' },
              { id: 'rated', label: 'Rated' },
            ]}
          />
        </div>
        <div class="setting-row">
          <span>Default style</span>
          <Seg<Style>
            label="Default style"
            value={s.defaultStyle}
            onChange={(v) => updateSettings({ defaultStyle: v })}
            options={[
              { id: 'quick', label: 'Default' },
              { id: 'guided', label: 'Guided' },
            ]}
          />
        </div>
      </section>

      <SyncSection {...sync} />
      <ExportSection />
      <ImportSection />
      {sync.mod && <ResetSection {...sync} />}
      <AboutSection />
    </main>
  );
}

function SyncSection({ mod, status, available }: ReturnType<typeof useSyncStatus>) {
  const [pending, setPending] = useState<number | null>(null);
  useEffect(() => {
    let active = true;
    if (mod?.currentUser()) void mod.pendingSyncCount().then(n => active && setPending(n), () => active && setPending(null));
    return () => { active = false; };
  }, [mod, status]);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (mod === undefined)
    return (
      <section class="panel">
        <h2>Sync</h2>
        <span class="spinner tiny" />
      </section>
    );
  const user = mod?.currentUser();

  return (
    <section class="panel">
      <h2>Sync between devices</h2>
      {!mod ? <p class="wrong">Could not load sync. Reload before resetting your progress.</p> : !available ? (
        <p class="muted">
          Sync is not set up in this build, so your progress stays on this device. Use export and import to move it, or see{' '}
          <a href="#/help?s=sync">how to set up sync</a>.
        </p>
      ) : user ? (
        <>
          <p>
            Signed in as <b>{user.email}</b>.
          </p>
          <p class="note">
            Status: {status?.state ?? 'off'}
            {status?.lastSync ? ` · last sync ${fmtAgo(status.lastSync, Date.now())}` : ''}
            {pending !== null && pending > 0 && ` · ${pending} waiting to sync`}
            {status?.error ? ` · ${status.error}` : ''}
          </p>
          {!!status?.oversized && <p class="wrong">{status.oversized} events are too large to sync. Export a backup to keep a copy.</p>}
          <div class="row">
            <button
              class="btn"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  const r = await mod.syncNow();
                  toast(`Synced: ${r.pushed} sent, ${r.pulled} received.`);
                } catch (e) {
                  toast(`Sync failed: ${(e as Error)?.message ?? e}`, { timeout: 6000 });
                } finally {
                  setBusy(false);
                }
              }}
            >
              {busy ? <span class="spinner tiny" /> : 'Sync now'}
            </button>
            <button class="btn ghost" onClick={() => void mod.signOut()}>Sign out</button>
          </div>
        </>
      ) : (
        <form
          class="col"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            setErr(null);
            try {
              await mod.signIn(email, password);
              setPassword('');
              toast('Signed in. Syncing…');
            } catch (e2) {
              setErr(String((e2 as Error)?.message ?? e2));
            } finally {
              setBusy(false);
            }
          }}
        >
          <p class="note">Sign in with the email and password of your sync account to keep all your devices in step.</p>
          <label>
            Email
            <input type="email" autocomplete="username" value={email} onInput={(e) => setEmail((e.target as HTMLInputElement).value)} required />
          </label>
          <label>
            Password
            <input type="password" autocomplete="current-password" value={password} onInput={(e) => setPassword((e.target as HTMLInputElement).value)} required />
          </label>
          {err && <p class="wrong">{err}</p>}
          <div class="row">
            <button class="btn primary" type="submit" disabled={busy}>
              {busy ? <span class="spinner tiny light" /> : 'Sign in'}
            </button>
            <a href="#/help?s=sync" class="small-link">
              How to set up sync
            </a>
          </div>
        </form>
      )}
    </section>
  );
}

function ExportSection() {
  const active = useStore(sessionStore);
  const [scope, setScope] = useState<ExportScope>('all');
  const [format, setFormat] = useState<ExportFormat>('md');
  const today = toDateInput(Date.now());
  const [from, setFrom] = useState(toDateInput(Date.now() - 7 * 86_400_000));
  const [to, setTo] = useState(today);
  const [busy, setBusy] = useState(false);
  const [lastSession, setLastSession] = useState<{ id: string; t: number } | null>(null);

  useEffect(() => {
    if (active && !active.demo) {
      setLastSession({ id: active.controller.sessionId, t: active.startedAt });
      return;
    }
    let alive = true;
    void loadData()
      .then((d) => {
        if (!alive || d.demo) return;
        let best: { id: string; t: number } | null = null;
        for (const s of d.state.evLoss.bySession.values()) {
          const t = s.startT ?? s.firstT;
          if (s.answered > 0 && Number.isFinite(t) && (!best || t > best.t)) best = { id: s.sessionId, t };
        }
        setLastSession(best);
      })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [active]);

  const run = async () => {
    setBusy(true);
    try {
      const mod = await import('../../data/export');
      let opts: { scope: ExportScope; sessionId?: string; from?: number; to?: number } = { scope };
      if (scope === 'session') {
        if (!lastSession) throw new Error('No session to export yet');
        opts = { scope, sessionId: lastSession.id };
      } else if (scope === 'range') {
        const r = dateRange(from, to);
        if (!r) throw new Error('Pick both dates');
        opts = { scope, ...r };
      }
      const file = await mod.exportData(opts, format);
      downloadText(file.filename, file.mime, file.text);
    } catch (err) {
      toast(`Export failed: ${(err as Error)?.message ?? err}`, { timeout: 5000 });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section class="panel">
      <h2>Export</h2>
      <div class="setting-row">
        <span>What</span>
        <Seg<ExportScope>
          label="Export scope"
          value={scope}
          onChange={setScope}
          options={[
            { id: 'session', label: 'Last session', disabled: !lastSession },
            { id: 'all', label: 'All' },
            { id: 'range', label: 'Dates' },
          ]}
        />
      </div>
      {scope === 'session' && lastSession && <p class="note">Session started {fmtDateTime(lastSession.t)}.</p>}
      {scope === 'range' && (
        <div class="row dates">
          <label>
            From
            <input type="date" value={from} max={to} onInput={(e) => setFrom((e.target as HTMLInputElement).value)} />
          </label>
          <label>
            To
            <input type="date" value={to} min={from} max={today} onInput={(e) => setTo((e.target as HTMLInputElement).value)} />
          </label>
        </div>
      )}
      <div class="setting-row">
        <span>Format</span>
        <Seg<ExportFormat>
          label="Export format"
          value={format}
          onChange={setFormat}
          options={[
            { id: 'md', label: 'Report' },
            { id: 'csv', label: 'CSV' },
            { id: 'json', label: 'JSON' },
            { id: 'backup', label: 'Backup' },
          ]}
        />
      </div>
      <p class="note">
        {format === 'md'
          ? 'A Markdown report: mistakes, flags, rating and EV loss, plus a review prompt you can paste into a chat.'
          : format === 'csv'
            ? 'One row per decision, for a spreadsheet.'
            : format === 'json'
              ? 'The full events, versioned.'
              : 'Everything, in a file you can import on another device or after a reset. Backups always contain all your data.'}
      </p>
      <button class="btn primary" onClick={() => void run()} disabled={busy}>
        {busy ? <span class="spinner tiny light" /> : 'Export'}
      </button>
    </section>
  );
}

function ImportSection() {
  const [busy, setBusy] = useState(false);
  return (
    <section class="panel">
      <h2>Import a backup</h2>
      <p class="note">Adds the events from a backup file. Nothing is overwritten; events you already have are skipped.</p>
      <label class="btn file-btn">
        {busy ? <span class="spinner tiny" /> : 'Choose backup file…'}
        <input
          type="file"
          accept=".json,application/json"
          disabled={busy}
          onChange={async (e) => {
            const input = e.target as HTMLInputElement;
            const file = input.files?.[0];
            if (!file) return;
            setBusy(true);
            try {
              const mod = await import('../../data/export');
              const r = await mod.importBackup(await file.text());
              invalidateData();
              toast(`Imported ${r.added} new events.${r.skipped ? ' Skipped ' + r.skipped + ' invalid entries.' : ''}`);
            } catch (err) {
              toast(`Import failed: ${(err as Error)?.message ?? err}`, { timeout: 6000 });
            } finally {
              input.value = '';
              setBusy(false);
            }
          }}
        />
      </label>
    </section>
  );
}

function ResetSection({ mod, available }: ReturnType<typeof useSyncStatus>) {
  const [confirm, setConfirm] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [alsoServer, setAlsoServer] = useState(true);
  const [blocked, setBlocked] = useState(false);
  const syncUser = available ? mod?.currentUser() : null;
  const reset = async () => {
    setBusy(true);
    let paused = false;
    let serverDeleted = false;
    try {
      if (mod && syncUser) {
        // Stop syncing first, or a sync could refill this device (or hold the database open) while it is deleted.
        await mod.pauseSync();
        paused = true;
        if (alsoServer) {
          try {
            await mod.deleteRemoteLogs(syncUser.uid);
            serverDeleted = true;
          } catch (err) {
            // Nothing has been deleted on this device yet, so a failed server delete changes nothing.
            mod.resumeSync();
            paused = false;
            toast(`Could not delete the synced copy: ${(err as Error)?.message ?? err}. Local history was kept.`, { timeout: 9000 });
            setBusy(false);
            return;
          }
        }
      }
      const db = await import('../../data/db');
      await db.closeDb();
      await new Promise<void>((res, rej) => {
        const req = indexedDB.deleteDatabase(db.DB_NAME);
        // A blocked delete cannot be cancelled. Wait for the actual outcome before resuming sync.
        req.onsuccess = () => res();
        req.onerror = () => rej(req.error);
        req.onblocked = () => setBlocked(true);
      });
      try {
        for (const k of Object.keys(localStorage)) if (k.startsWith('pt.')) localStorage.removeItem(k);
      } catch {
        // IndexedDB is already clear even if the settings mirror is blocked.
      }
      sessionStore.set(null);
      location.hash = '#/';
      location.reload();
    } catch (err) {
      if (paused) mod?.resumeSync();
      setBlocked(false);
      toast(`${serverDeleted ? 'Synced copy deleted. Local reset failed' : 'Reset failed'}: ${(err as Error)?.message ?? err}`, { timeout: 6000 });
      setBusy(false);
    }
  };
  return (
    <section class="panel danger">
      <h2>Reset data</h2>
      <p class="note">
        Deletes every decision, flag and setting stored on this device
        {syncUser ? ', and (if you leave the box ticked) the copy in your sync account' : ''}. Export a backup first if you might want it back.
      </p>
      <button class="btn danger-btn" onClick={() => { setText(''); setConfirm(true); }}>
        Reset data…
      </button>
      {confirm && (
        <Modal title="Delete all data?" onClose={() => (busy ? undefined : setConfirm(false))}>
          <p>This permanently deletes your history on this device: ratings, EV-loss stats, schedules and flags. It cannot be undone here.</p>
          {syncUser ? (
            <>
              <label class="row">
                <input type="checkbox" disabled={busy} checked={alsoServer} onChange={(e) => setAlsoServer((e.target as HTMLInputElement).checked)} />
                <span>Also delete the synced copy in your account ({syncUser.email})</span>
              </label>
              <p class="note">
                {alsoServer
                  ? 'Your other devices keep their own copy until you reset them too. Reset each of them, otherwise their old history stays there.'
                  : 'The synced copy stays and comes back the next time this device syncs.'}
              </p>
            </>
          ) : null}
          <label>
            Type RESET to confirm
            <input type="text" value={text} autocomplete="off" onInput={(e) => setText((e.target as HTMLInputElement).value)} />
          </label>
          {blocked && <p role="status">Close Poker Trainer in other tabs to finish deleting your data.</p>}
          <div class="row modal-actions">
            <span class="spacer" />
            <button class="btn ghost" disabled={busy} onClick={() => setConfirm(false)}>
              Cancel
            </button>
            <button class="btn danger-btn" disabled={text.trim().toUpperCase() !== 'RESET' || busy} onClick={() => void reset()}>
              {busy ? <span class="spinner tiny" /> : 'Delete everything'}
            </button>
          </div>
        </Modal>
      )}
    </section>
  );
}

function AboutSection() {
  return (
    <section class="panel">
      <h2>About</h2>
      <pre class="report-preview">{appDetails()}</pre>
      <p class="muted">Found a problem or have an idea? Reports become public issues on the project's GitHub page, where anyone can help.</p>
      <ReportButton class="btn" />
    </section>
  );
}
