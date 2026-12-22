import type { PlayMotion } from '../switch-motion';
import { player, type Run } from './engine';
import './motion.css';

const chips = () => import('./chips');
const cards = () => import('./cards');

const RUNS: Record<string, () => Promise<Run>> = {
  'tilt-roll': async () => (await chips()).tiltRoll,
  'stack-slide': async () => (await chips()).stackSlide,
  spread: async () => (await chips()).spread,
  'chip-riffle': async () => (await chips()).chipRiffle,
  'card-flip': async () => (await cards()).cardFlip,
  peek: async () => (await cards()).peek,
  fan: async () => (await cards()).fan,
  cut: async () => (await cards()).cut,
  riffle: async () => (await cards()).riffle,
  fold: async () => (await import('./fold')).fold,
};

/** Loads one animation, with only the drawings it needs. */
export async function loadPlayer(id: string): Promise<PlayMotion> {
  if (!Object.hasOwn(RUNS, id)) throw new Error(`Unknown animation: ${id}`);
  return player(await RUNS[id]());
}
