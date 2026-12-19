/**
 * Glicko-2 rating system (Glickman, "Example of the Glicko-2 system", 2013), with per-game weights.
 *
 * Ratings are on the familiar Glicko scale (1500 / RD 350); the maths runs on the Glicko-2 scale
 * (mu = (r - 1500) / 173.7178, phi = RD / 173.7178). Volatility is solved with the Illinois
 * algorithm from the paper.
 *
 * Weights: a game with weight w in [0, 1] contributes w * g^2 * E * (1 - E) to v^-1 and
 * w * g * (s - E) to Delta, so a half-weight practice spot moves the rating less than a rated
 * spot and a weight-0 game is ignored entirely.
 */

export const GLICKO_SCALE = 173.7178;
export const DEFAULT_RATING = 1500;
export const DEFAULT_RD = 350;
export const DEFAULT_VOL = 0.06;
export const DEFAULT_TAU = 0.5;
export const MAX_RD = 350;
export const DAY_MS = 86_400_000;
const EPSILON = 0.000001;

export interface GlickoRating {
  /** Rating, Glicko scale. */
  r: number;
  /** Rating deviation, Glicko scale. */
  rd: number;
  /** Volatility (sigma), Glicko-2 scale. */
  vol: number;
}

/** One game against an opponent of rating r / deviation rd. score: 1 win, 0.5 draw, 0 loss. */
export interface GlickoGame {
  r: number;
  rd: number;
  score: number;
  /** Contribution weight in [0, 1]; default 1. */
  weight?: number;
}

export interface UpdateOptions {
  tau?: number;
  /**
   * Fraction of a rating period this update represents, used for the pre-period RD growth
   * phi* = sqrt(phi^2 + periodFraction * sigma'^2). Default 1 (a full period, as in the paper).
   */
  periodFraction?: number;
}

export const newRating = (r = DEFAULT_RATING, rd = DEFAULT_RD, vol = DEFAULT_VOL): GlickoRating => ({ r, rd, vol });

const MAX_PHI = MAX_RD / GLICKO_SCALE;

/** g(phi): dampens the impact of games against uncertain opponents. */
const g = (phi: number): number => 1 / Math.sqrt(1 + (3 * phi * phi) / (Math.PI * Math.PI));

/** Expected score against an opponent. */
const expected = (mu: number, muJ: number, gJ: number): number => 1 / (1 + Math.exp(-gJ * (mu - muJ)));

/** Expected score of player a against opponent b (Glicko-2 E with g of b's RD). */
export function expectedScore(a: GlickoRating, b: { r: number; rd: number }): number {
  return expected((a.r - DEFAULT_RATING) / GLICKO_SCALE, (b.r - DEFAULT_RATING) / GLICKO_SCALE, g(b.rd / GLICKO_SCALE));
}

/** Step 5 of the paper: new volatility via the Illinois algorithm. */
function newVolatility(phi: number, sigma: number, v: number, delta: number, tau: number): number {
  const a = Math.log(sigma * sigma);
  const phi2 = phi * phi;
  const delta2 = delta * delta;
  const tau2 = tau * tau;
  const f = (x: number): number => {
    const ex = Math.exp(x);
    const d = phi2 + v + ex;
    return (ex * (delta2 - phi2 - v - ex)) / (2 * d * d) - (x - a) / tau2;
  };
  let A = a;
  let B: number;
  if (delta2 > phi2 + v) {
    B = Math.log(delta2 - phi2 - v);
  } else {
    let k = 1;
    while (f(a - k * tau) < 0) {
      if (k >= 100) return sigma;
      k++;
    }
    B = a - k * tau;
  }
  let fA = f(A);
  let fB = f(B);
  for (let iter = 0; Math.abs(B - A) > EPSILON && iter < 100; iter++) {
    const C = A + ((A - B) * fA) / (fB - fA);
    const fC = f(C);
    if (fC * fB <= 0) {
      A = B;
      fA = fB;
    } else {
      fA = fA / 2;
    }
    B = C;
    fB = fC;
  }
  return Math.exp(A / 2);
}

/**
 * Rates one period. Games with weight 0 are skipped; if no game has positive weight the rating is
 * returned unchanged (idle RD growth is applied separately with `ageRating`).
 */
export function updateRating(player: GlickoRating, games: readonly GlickoGame[], opts: UpdateOptions = {}): GlickoRating {
  const tau = opts.tau ?? DEFAULT_TAU;
  const frac = opts.periodFraction ?? 1;
  const mu = (player.r - DEFAULT_RATING) / GLICKO_SCALE;
  const phi = player.rd / GLICKO_SCALE;

  let vInv = 0;
  let sum = 0;
  for (const game of games) {
    const w = game.weight === undefined ? 1 : Math.min(1, Math.max(0, game.weight));
    if (w <= 0) continue;
    const muJ = (game.r - DEFAULT_RATING) / GLICKO_SCALE;
    const gJ = g(game.rd / GLICKO_SCALE);
    const E = expected(mu, muJ, gJ);
    vInv += w * gJ * gJ * E * (1 - E);
    sum += w * gJ * (game.score - E);
  }
  if (vInv <= 0) return player;

  const v = 1 / vInv;
  const delta = v * sum;
  const sigma = newVolatility(phi, player.vol, v, delta, tau);
  const phiStar = Math.min(MAX_PHI, Math.sqrt(phi * phi + frac * sigma * sigma));
  const phiNew = 1 / Math.sqrt(1 / (phiStar * phiStar) + vInv);
  const muNew = mu + phiNew * phiNew * sum;
  return { r: muNew * GLICKO_SCALE + DEFAULT_RATING, rd: phiNew * GLICKO_SCALE, vol: sigma };
}

/**
 * RD growth for idle rating periods: phi = sqrt(phi^2 + periods * sigma^2), capped at RD 350.
 * Uncertainty grows while the player is away, so the next results move the rating more.
 */
export function ageRating(player: GlickoRating, periods: number): GlickoRating {
  if (periods <= 0) return player;
  const phi = player.rd / GLICKO_SCALE;
  const phiNew = Math.min(MAX_PHI, Math.sqrt(phi * phi + periods * player.vol * player.vol));
  return { r: player.r, rd: phiNew * GLICKO_SCALE, vol: player.vol };
}

/** Whole idle days between two times (one rating period per day of inactivity). */
export const idlePeriods = (lastT: number, now: number): number => (now > lastT ? Math.floor((now - lastT) / DAY_MS) : 0);

/** The rating as it stands at `now`, given it was last updated at `lastT` (for display). */
export const ratingAt = (player: GlickoRating, lastT: number, now: number): GlickoRating =>
  ageRating(player, idlePeriods(lastT, now));

/** Score for a graded decision: best 1, acceptable 0.75, mistake 0. */
export function gradeScore(grade: 'best' | 'acceptable' | 'mistake'): number {
  return grade === 'best' ? 1 : grade === 'acceptable' ? 0.75 : 0;
}

/**
 * One decision as its own rating period: idle RD growth since `lastT`, then a single weighted game.
 * The pre-period RD growth is scaled by the weight so a half-weight spot counts as half a period.
 * This keeps ratings responsive during intensive study, at the cost of a higher RD floor than daily batching.
 * Weight 0 returns the rating untouched (callers must also leave `lastT` alone).
 */
export function rateDecision(
  player: GlickoRating,
  lastT: number | null,
  t: number,
  opponent: { r: number; rd: number },
  score: number,
  weight: number,
  tau = DEFAULT_TAU,
): GlickoRating {
  const w = Math.min(1, Math.max(0, weight));
  if (w <= 0) return player;
  const aged = lastT === null ? player : ageRating(player, idlePeriods(lastT, t));
  return updateRating(aged, [{ r: opponent.r, rd: opponent.rd, score, weight: w }], { tau, periodFraction: w });
}
