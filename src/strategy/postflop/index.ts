import { nodeContext, postflopStrategy } from '../client';
import type { PostflopModelApi } from './context';

/*
 * Main-thread entry of the postflop model: everything goes through the strategy worker client
 * (src/strategy/client.ts). The model itself lives in engine.ts / solve.ts and only runs in the
 * worker (or in-process where no Worker exists, e.g. tests).
 */

export { postflopStrategy };
export { explainPostflop } from './explain';

/** Model API for the spot generator and the session. */
export const postflopModel: PostflopModelApi = { nodeContext };
