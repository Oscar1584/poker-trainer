/** Plays the chosen animation over a segmented control. The animations load after the first screen, and only the kind in use. */
export type PlayMotion = (seg: HTMLElement, from: number, to: number) => void;

let wanted = 'plain';
let play: PlayMotion | null = null;
let loading = Promise.resolve();

/** Resolves once the animation is ready to play. */
export function loadMotion(id: string): Promise<void> {
  if (id !== wanted) loading = load(id);
  return loading;
}

async function load(id: string): Promise<void> {
  wanted = id;
  play = null;
  if (id === 'plain') return;
  try {
    const player = await (await import('./motion')).loadPlayer(id);
    if (wanted === id) play = player;
  } catch {
    // Not loaded, for example offline: the control changes without an animation. Try again next time.
    if (wanted === id) wanted = 'plain';
  }
}

export function playMotion(...args: Parameters<PlayMotion>): void {
  if (play && !matchMedia('(prefers-reduced-motion: reduce)').matches) play(...args);
}
