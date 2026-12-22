import type { ComponentType } from 'preact';
import { useEffect, useErrorBoundary, useState } from 'preact/hooks';
import { Home } from './screens/Home';
import { type RouteName, useRoute } from './router';
import { dismissToast, lookPanel, toast, toastStore, useStore } from './store';

type Loader = () => Promise<{ default: ComponentType<{ query: URLSearchParams }> }>;

/** Screens loaded on demand, so the first load only carries Home. */
const LAZY: Partial<Record<RouteName, Loader>> = {
  session: () => import('./screens/Session'),
  stats: () => import('./screens/Stats'),
  flags: () => import('./screens/Flags'),
  settings: () => import('./screens/Settings'),
  help: () => import('./screens/Help'),
};

export const preloadScreen = (name: RouteName): void => void LAZY[name]?.().catch(() => undefined);

// Keyed by route so navigation clears both load errors and render errors.
function Screen({ name, query }: { name: RouteName; query: URLSearchParams }) {
  const [error] = useErrorBoundary();
  const [Page, setPage] = useState<ComponentType<{ query: URLSearchParams }> | 'failed' | null>(null);
  useEffect(() => {
    let active = true;
    LAZY[name]?.().then(
      m => active && setPage(() => m.default),
      () => active && setPage('failed'),
    );
    return () => { active = false; };
  }, [name]);
  if (error || Page === 'failed') return (
    <main class="page">
      <h1>This screen could not open</h1>
      <button class="btn primary" onClick={() => location.reload()}>Reload</button>
      <a class="btn" href="#/">Return to training</a>
    </main>
  );
  if (name === 'home') return <Home />;
  return Page ? <Page query={query} /> : <main class="page center-load"><span class="spinner" aria-label="Loading" /></main>;
}

const NAV: { name: RouteName; label: string; href: string }[] = [
  { name: 'home', label: 'Train', href: '#/' },
  { name: 'stats', label: 'Stats', href: '#/stats' },
  { name: 'flags', label: 'Flags', href: '#/flags' },
  { name: 'settings', label: 'Settings', href: '#/settings' },
  { name: 'help', label: 'Help', href: '#/help' },
];

function TopBar({ route }: { route: RouteName }) {
  return (
    <header class="topbar">
      <a class="title" href="#/">
        Poker Trainer
      </a>
      <nav class="nav" aria-label="Main">
        {NAV.map((n) => (
          <a key={n.name} href={n.href} class={route === n.name ? 'on' : ''} aria-current={route === n.name ? 'page' : undefined} onMouseEnter={() => preloadScreen(n.name)}>
            {n.label}
          </a>
        ))}
      </nav>
      <button type="button" class="look-btn" aria-haspopup="dialog" onClick={() => lookPanel.set(true)}>
        <span class="chip-disc" aria-hidden="true" /> Look
      </button>
    </header>
  );
}

/** The Look panel, loaded when it is first opened. */
function LookHost() {
  const open = useStore(lookPanel);
  const [Panel, setPanel] = useState<ComponentType<{ onClose: () => void }> | null>(null);
  useEffect(() => {
    if (!open || Panel) return;
    void (async () => {
      try {
        const { default: Loaded } = await import('./components/LookPanel');
        setPanel(() => Loaded);
      } catch {
        lookPanel.set(false);
        toast('The looks could not be loaded. Check your connection.');
      }
    })();
  }, [open]);
  return open && Panel ? <Panel onClose={() => lookPanel.set(false)} /> : null;
}

function Toasts() {
  const toasts = useStore(toastStore);
  if (!toasts.length) return null;
  return (
    <div class="toasts" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} class="toast">
          <span>{t.text}</span>
          {t.actions.length > 0 && (
            <div class="toast-actions">
              {t.actions.map(({ label, run }) => (
                <button
                  key={label}
                  class="btn small primary"
                  onClick={() => {
                    dismissToast(t.id);
                    run();
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
          <button class="toast-x" aria-label="Dismiss" onClick={() => dismissToast(t.id)}>
            ×
          </button>
        </div>
      ))}
    </div>
  );
}

export function App() {
  const route = useRoute();
  useEffect(() => {
    const name = route.name === 'home' ? 'Train' : route.name.charAt(0).toUpperCase() + route.name.slice(1);
    document.title = name + ' · Poker Trainer';
    window.scrollTo(0, 0);
    lookPanel.set(false);
  }, [route.name]);
  return (
    <>
      {route.name !== 'session' && <button class="skip" onClick={() => {
        const main = document.querySelector('main');
        if (main) {
          main.tabIndex = -1;
          main.focus();
        }
      }}>Skip to content</button>}
      {route.name !== 'session' && <TopBar route={route.name} />}
      <Screen key={route.name} name={route.name} query={route.query} />
      <LookHost />
      <Toasts />
    </>
  );
}
