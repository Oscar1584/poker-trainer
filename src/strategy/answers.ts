import { solverActions, solverNodeContext, solverStrategy } from './solver/answer';

/** What the strategy worker answers, by request name (see client.ts). */
export const answers = { strategy: solverStrategy, actions: solverActions, nodeContext: solverNodeContext };
