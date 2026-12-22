/** The solver has no answer for this spot: an unsolved board, or a hand that never takes this line. */
export class UnsolvedSpotError extends Error {
  override readonly name = 'UnsolvedSpotError';
  constructor(message = 'The solver has no answer for this spot') {
    super(message);
  }
}

/** The solver data could not be loaded (offline, or the download failed). Worth trying again later. */
export class SolverUnavailableError extends Error {
  override readonly name = 'SolverUnavailableError';
  constructor(message = 'The solver data could not be loaded. Check your connection.') {
    super(message);
  }
}

/** Rebuilds an error that crossed the worker boundary, where classes are lost. */
export function strategyError(name: string, message: string): Error {
  if (name === 'UnsolvedSpotError') return new UnsolvedSpotError(message);
  if (name === 'SolverUnavailableError') return new SolverUnavailableError(message);
  return new Error(message);
}
