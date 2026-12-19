/** Tiny hash router: #/, #/session, #/stats, #/flags, #/settings, #/help (plus an optional ?query). */
import { useEffect, useState } from 'preact/hooks';

export type RouteName = 'home' | 'session' | 'stats' | 'flags' | 'settings' | 'help';

export interface Route {
  name: RouteName;
  query: URLSearchParams;
}

const NAMES: Record<string, RouteName> = { '': 'home', session: 'session', stats: 'stats', flags: 'flags', settings: 'settings', help: 'help' };

export function parseHash(hash: string): Route {
  const h = hash.replace(/^#\/?/, '');
  const split = h.indexOf('?');
  const path = split < 0 ? h : h.slice(0, split);
  const q = split < 0 ? '' : h.slice(split + 1);
  const name = NAMES[path.replace(/\/+$/, '')] ?? 'home';
  return { name, query: new URLSearchParams(q) };
}

export function navigate(name: RouteName, query?: Record<string, string>): void {
  const q = query ? `?${new URLSearchParams(query).toString()}` : '';
  const target = `#/${name === 'home' ? '' : name}${q}`;
  if (location.hash !== target) location.hash = target;
}

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseHash(location.hash));
  useEffect(() => {
    const on = () => setRoute(parseHash(location.hash));
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return route;
}
