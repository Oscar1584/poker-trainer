import type { Street } from './types';

/**
 * Streets the strategy model can answer. The curriculum and the session read this to decide which
 * modules (Turn, Full hand) are offered, so a street is switched on in one place once its model
 * nodes exist and pass their tests.
 */
export const MODEL_STREETS: readonly Street[] = ['preflop', 'flop', 'turn'];

export const modelSupports = (street: Street): boolean => MODEL_STREETS.includes(street);
