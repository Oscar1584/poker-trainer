import type { Card } from '../core/cards';
import type { HandEquity, RangeEquity } from './sweep';

/** Messages between the equity client and its worker. */
export type EquityRequest =
  | { id: number; fn: 'rangeVsRange'; board: Card[]; hero: Float64Array; villain: Float64Array }
  | { id: number; fn: 'handVsRange'; board: Card[]; heroCards: [Card, Card]; villain: Float64Array };

export type EquityResponse =
  | { id: number; ok: true; result: RangeEquity | HandEquity }
  | { id: number; ok: false; error: string };
