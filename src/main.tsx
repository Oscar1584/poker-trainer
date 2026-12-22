import { render } from 'preact';
import { fetchLoader } from './data/solver-loader';
import { setSolverLoader } from './strategy/solver/store';
import { App } from './ui/App';
import { invalidateData, startAutoRegrade } from './ui/data';
import { applyAppearance, flushPendingSettings, settingsStore, toast } from './ui/store';
import { loadMotion } from './ui/switch-motion';
import './ui/styles.css';

setSolverLoader(fetchLoader);

// The look first, from the localStorage mirror, so there is no flash of the wrong one.
void applyAppearance(settingsStore.get()).then(() => render(<App />, document.getElementById('app')!));

const idle = (fn: () => void) => ('requestIdleCallback' in window ? requestIdleCallback(fn, { timeout: 2000 }) : setTimeout(fn, 300));

idle(() => {
  // Setting changes made just before the page last closed still need to reach the event log.
  flushPendingSettings();

  void loadMotion(settingsStore.get().motion);

  // Background sync between devices, when this build has it and the user is signed in.
  void import('./data/sync').then(sync => {
    sync.onSyncStatus(s => { if (s.pulled) invalidateData(); });
    sync.startAutoSync();
  }).catch(err => console.warn('Auto sync could not start', err));

  // Past answers graded under older content are graded again in the background. Sync pulls,
  // imports and finished sessions bump the data version, which starts another pass.
  startAutoRegrade();

  // Offline support and the "update available" prompt.
  if (import.meta.env.PROD) {
    import('virtual:pwa-register')
      .then(({ registerSW }) => {
        const update = registerSW({
          onNeedRefresh() {
            toast('Update available', { timeout: 0, actions: [{ label: 'Reload', run: () => void update(true) }] });
          },
        });
      })
      .catch((err) => console.warn('Service worker registration failed', err));
  }

  // Ask the browser to keep the local data (once; Safari may evict storage of unused sites).
  try {
    if (!localStorage.getItem('pt.persistAsked') && navigator.storage?.persist) {
      localStorage.setItem('pt.persistAsked', '1');
      void navigator.storage.persist().catch(() => undefined);
    }
  } catch {
    /* storage unavailable */
  }
});
