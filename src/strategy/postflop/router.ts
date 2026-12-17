import { solverActions, solverNodeContext, solverStrategy } from '../solver/answer';
import type { ActionEval, ActionId, Spot, StrategyResult } from '../types';
import type { NodeContext, NodeContextRequest } from './context';
import { nodeContextLocal, postflopActionsLocal, postflopStrategyLocal } from './engine';

/*
 * Postflop answers: the precomputed solver data when the spot is solved, otherwise the model
 * (source 'model-v1'; still used for flops that have no solver data yet and for spots the solver
 * can't answer, e.g. a hand that never reaches the node).
 */

export async function strategyAny(spot: Spot): Promise<StrategyResult> {
  return (await solverStrategy(spot)) ?? postflopStrategyLocal(spot);
}

export async function actionsAny(spot: Spot): Promise<{ actions: ActionEval[]; bestId: ActionId }> {
  return (await solverActions(spot)) ?? postflopActionsLocal(spot);
}

export async function nodeContextAny(req: NodeContextRequest): Promise<NodeContext> {
  return (await solverNodeContext(req)) ?? nodeContextLocal(req);
}
