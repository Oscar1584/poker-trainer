import type { ComponentType } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { Home } from './screens/Home';
import { type RouteName, useRoute } from './router';
import { dismissToast, toastStore, useStore } from './store';

type Loader = () => Promise<{ default: ComponentType<{ query: URLSearchParams }> }>;

/** Screens loaded on demand, so the first load only carries Home. */
const LAZY: Partial<Record<RouteName, Loader>> = {
  session: () => import('./screens/Session'),
  stats: () => import('./screens/Stats'),
  flags: () => import('./screens/Flags'),
  settings: () => import('./screens/Settings'),
  help: () => import('./screens/Help'),
};

export const preloadScreen = (name: RouteName): void => void LAZY[name]?.();

function LazyScreen({ name, query }: { name: RouteName; query: URLSearchParams }) {
  const [state, setState] = useState<{ name: RouteName; C: ComponentType<{ query: URLSearchParams }> } | { error: string } | null>(null);
  useEffect(() => {
    let alive = true;
    LAZY[name]!().then(
      (m) => alive && setState({ name, C: m.default }),
      (err) => alive && setState({ error: String(err?.message ?? err) }),
    );
    return () => {
      alive = false;
    };
  }, [name]);
  if (state && 'error' in state)
    return (
      <div class="page">
        <div class="panel">
          <p>This screen could not be loaded. Check your connection and try again.</p>
          <p class="note">{state.error}</p>
          <button class="btn" onClick={() => location.reload()}>
            Reload
          </button>
        </div>
      </div>
    );
  if (!state || state.name !== name)
    return (
      <div class="page center-load">
        <span class="spinner" aria-label="Loading" />
      </div>
    );
  const C = state.C;
  return <C query={query} />;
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
    </header>
  );
}

function Toasts() {
  const toasts = useStore(toastStore);
  if (!toasts.length) return null;
  return (
    <div class="toasts" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} class="toast">
          <span>{t.text}</span>
          {t.action && (
            <button
              class="btn small primary"
              onClick={() => {
                dismissToast(t.id);
                t.action!.run();
              }}
            >
              {t.action.label}
            </button>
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
    window.scrollTo(0, 0);
  }, [route.name]);
  return (
    <>
      {route.name !== 'session' && <TopBar route={route.name} />}
      {route.name === 'home' ? <Home /> : <LazyScreen name={route.name} query={route.query} />}
      <Toasts />
    </>
  );
}
