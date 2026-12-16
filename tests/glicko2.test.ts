import { describe, expect, it } from 'vitest';
import {
  DAY_MS,
  ageRating,
  expectedScore,
  gradeScore,
  idlePeriods,
  newRating,
  rateDecision,
  ratingAt,
  updateRating,
} from '../src/learn/glicko2';
import {
  DIFFICULTY_CAP,
  DIFFICULTY_K,
  SPOT_RD,
  newDifficulty,
  spotOpponent,
  updateDifficulty,
} from '../src/learn/difficulty';
import { mulberry32 } from '../src/core/rng';

describe('Glicko-2', () => {
  it('matches the worked example in Glickman (2013)', () => {
    const player = newRating(1500, 200, 0.06);
    const out = updateRating(player, [
      { r: 1400, rd: 30, score: 1 },
      { r: 1550, rd: 100, score: 0 },
      { r: 1700, rd: 300, score: 0 },
    ]);
    expect(out.r).toBeCloseTo(1464.06, 1);
    expect(Math.abs(out.r - 1464.06)).toBeLessThan(0.01);
    expect(Math.abs(out.rd - 151.52)).toBeLessThan(0.01);
    expect(Math.abs(out.vol - 0.05999)).toBeLessThan(0.0001);
  });

  it('weight 0 games change nothing', () => {
    const p = newRating(1620, 80, 0.06);
    expect(updateRating(p, [{ r: 1500, rd: 60, score: 1, weight: 0 }])).toBe(p);
    expect(rateDecision(p, 0, 10 * DAY_MS, { r: 1500, rd: 60 }, 0, 0)).toBe(p);
    expect(updateRating(p, [])).toBe(p);
  });

  it('half-weight games move the rating less than full-weight games', () => {
    const p = newRating(1500, 100, 0.06);
    const opp = { r: 1500, rd: 60 };
    const full = rateDecision(p, 0, 1000, opp, 1, 1);
    const half = rateDecision(p, 0, 1000, opp, 1, 0.5);
    expect(full.r).toBeGreaterThan(half.r);
    expect(half.r).toBeGreaterThan(p.r);
    expect(full.rd).toBeLessThan(half.rd);
    const fullLoss = rateDecision(p, 0, 1000, opp, 0, 1);
    const halfLoss = rateDecision(p, 0, 1000, opp, 0, 0.5);
    expect(fullLoss.r).toBeLessThan(halfLoss.r);
    expect(halfLoss.r).toBeLessThan(p.r);
  });

  it('acceptable (0.75) against an equal opponent is a small gain', () => {
    const p = newRating(1500, 100, 0.06);
    const out = rateDecision(p, null, 0, { r: 1500, rd: 60 }, gradeScore('acceptable'), 1);
    expect(out.r).toBeGreaterThan(1500);
    expect(out.r).toBeLessThan(rateDecision(p, null, 0, { r: 1500, rd: 60 }, 1, 1).r);
  });

  it('idle time grows RD by one period per day, capped at 350', () => {
    const p = newRating(1700, 60, 0.06);
    expect(idlePeriods(0, DAY_MS - 1)).toBe(0);
    expect(idlePeriods(0, 3 * DAY_MS + 5)).toBe(3);
    expect(ageRating(p, 0)).toBe(p);
    const a3 = ageRating(p, 3);
    const phi = 60 / 173.7178;
    expect(a3.rd).toBeCloseTo(173.7178 * Math.sqrt(phi * phi + 3 * 0.06 * 0.06), 9);
    expect(a3.r).toBe(1700);
    expect(ageRating(p, 1e6).rd).toBeCloseTo(350, 9);
    expect(ratingAt(p, 0, 3 * DAY_MS).rd).toBeCloseTo(a3.rd, 9);
  });

  it('a long break makes the next result move the rating more', () => {
    const p = newRating(1600, 70, 0.06);
    const opp = { r: 1600, rd: 60 };
    const soon = rateDecision(p, 0, 1000, opp, 1, 1);
    const late = rateDecision(p, 0, 60 * DAY_MS, opp, 1, 1);
    expect(late.r - p.r).toBeGreaterThan(soon.r - p.r);
  });

  it('stays finite and converges under long random sequences', () => {
    const rng = mulberry32(7);
    let p = newRating();
    for (let i = 0; i < 5000; i++) {
      const w = rng() < 0.5 ? 0.5 : 1;
      const s = rng() < 0.7 ? 1 : rng() < 0.5 ? 0.75 : 0;
      p = rateDecision(p, i * 60_000, (i + 1) * 60_000, { r: 1500, rd: 60 }, s, w);
      expect(Number.isFinite(p.r) && Number.isFinite(p.rd) && Number.isFinite(p.vol)).toBe(true);
    }
    expect(p.rd).toBeLessThan(120);
    expect(p.r).toBeGreaterThan(1500);
  });

  it('expected score is 0.5 between equals and symmetric-ish', () => {
    expect(expectedScore(newRating(1500, 50), { r: 1500, rd: 60 })).toBeCloseTo(0.5, 12);
    expect(expectedScore(newRating(1700, 50), { r: 1500, rd: 60 })).toBeGreaterThan(0.7);
  });
});

describe('concept difficulty', () => {
  it('drifts up slowly when the player keeps failing, down when they keep winning', () => {
    const player = newRating(1500, 80);
    const d0 = newDifficulty(1500);
    const up = updateDifficulty(d0, player, 0, 1);
    const down = updateDifficulty(d0, player, 1, 1);
    expect(up.rating).toBeCloseTo(1500 + DIFFICULTY_K * 0.5, 9);
    expect(down.rating).toBeCloseTo(1500 - DIFFICULTY_K * 0.5, 9);
    expect(updateDifficulty(d0, player, 0, 0.5).rating).toBeCloseTo(1500 + DIFFICULTY_K * 0.25, 9);
    expect(updateDifficulty(d0, player, 0, 0)).toBe(d0);
  });

  it('never leaves +-150 of its seed', () => {
    for (const seed of [1200, 1550, 1900]) {
      let d = newDifficulty(seed);
      const same = newRating(seed, 50);
      for (let i = 0; i < 5000; i++) d = updateDifficulty(d, same, 0, 1);
      expect(d.rating).toBeLessThanOrEqual(seed + DIFFICULTY_CAP);
      expect(d.rating).toBeCloseTo(seed + DIFFICULTY_CAP, 9);
      for (let i = 0; i < 10000; i++) d = updateDifficulty(d, same, 1, 1);
      expect(d.rating).toBeCloseTo(seed - DIFFICULTY_CAP, 9);
      expect(d.seed).toBe(seed);
    }
    const rng = mulberry32(3);
    let d = newDifficulty(1400);
    for (let i = 0; i < 20000; i++) {
      d = updateDifficulty(d, newRating(1000 + rng() * 1000, 60), rng() < 0.5 ? 0 : 1, rng() < 0.5 ? 0.5 : 1);
      expect(Math.abs(d.rating - 1400)).toBeLessThanOrEqual(DIFFICULTY_CAP + 1e-9);
    }
  });

  it('acts as an opponent with a fixed RD', () => {
    expect(spotOpponent({ seed: 1600, rating: 1620 })).toEqual({ r: 1620, rd: SPOT_RD });
  });
});
