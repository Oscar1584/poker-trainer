import { actionKind } from './grade';
import type { ActionId, HandGroup } from './types';

export function handPlanOf(group: HandGroup, bestId: ActionId, eq: number): string {
  if (actionKind(bestId) === 'aggressive') {
    if (group === 'value') return 'value';
    if (group === 'medium' || group === 'weak') return eq >= 0.4 ? 'protection' : 'bluff';
    return 'bluff';
  }
  if (bestId === 'fold') return 'give_up';
  if (bestId === 'call') return group === 'draw' ? 'draw' : group === 'value' ? 'value' : 'bluff_catch';
  if (group === 'value') return 'value';
  if (group === 'medium' || group === 'weak') return 'bluff_catch';
  if (group === 'draw') return 'draw';
  return 'give_up';
}
