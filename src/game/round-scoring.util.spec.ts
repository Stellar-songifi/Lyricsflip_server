import {
  computeSpeedBonus,
  computeStreakBonus,
  hintMultiplier,
  maxRoundPoints,
  scoreRound,
} from './round-scoring.util';

describe('round scoring', () => {
  const window = 20_000;
  const score = (overrides = {}) =>
    scoreRound({
      basePoints: 100,
      isCorrect: true,
      elapsedMs: 0,
      windowMs: window,
      hintsUsed: 0,
      ...overrides,
    });

  it('caps a round at the base points plus the maximum speed bonus', () => {
    expect(score().points).toBe(150);
    expect(maxRoundPoints(0)).toBe(150);
  });

  it('decreases the speed bonus linearly over the window', () => {
    expect(computeSpeedBonus(100, 0, window)).toBe(50);
    expect(computeSpeedBonus(100, 5_000, window)).toBe(38);
    expect(computeSpeedBonus(100, 10_000, window)).toBe(25);
    expect(computeSpeedBonus(100, 20_000, window)).toBe(0);
  });

  it('pays a partial match a proportionally smaller bonus', () => {
    expect(score({ basePoints: 50 }).points).toBe(75);
  });

  it('scores nothing after the window closes, even for a correct answer', () => {
    expect(score({ elapsedMs: window + 1 })).toEqual({
      points: 0,
      speedBonus: 0,
      timedOut: true,
    });
  });

  it('scores nothing for a wrong answer', () => {
    expect(score({ isCorrect: false, basePoints: 0 }).points).toBe(0);
  });

  it('takes a quarter off for each hint', () => {
    expect(hintMultiplier(0)).toBe(1);
    expect(hintMultiplier(1)).toBe(0.75);
    expect(hintMultiplier(4)).toBe(0);
    expect(score({ hintsUsed: 1 }).points).toBe(113);
  });

  describe('streak bonus cap', () => {
    it('returns zero for a zero streak', () => {
      expect(computeStreakBonus(0)).toBe(0);
    });

    it('returns a finite integer at the boundary streak', () => {
      const boundary = computeStreakBonus(5);
      expect(Number.isInteger(boundary)).toBe(true);
      expect(Number.isFinite(boundary)).toBe(true);
    });

    it('leaves the bonus unchanged past the cap', () => {
      const atCap = computeStreakBonus(5);
      expect(computeStreakBonus(6)).toBe(atCap);
      expect(computeStreakBonus(50)).toBe(atCap);
    });

    it('returns a finite integer for every supported streak', () => {
      for (let streak = 0; streak <= 20; streak += 1) {
        const bonus = computeStreakBonus(streak);
        expect(Number.isInteger(bonus)).toBe(true);
        expect(Number.isFinite(bonus)).toBe(true);
      }
    });
  });

  describe('hint preview parity', () => {
    it('previews 225 for an instant hard exact hit with one hint and no streak', () => {
      const preview = maxRoundPoints(1, { difficulty: 'hard', streak: 0 });
      expect(preview).toBe(225);
      expect(
        score({
          basePoints: 100,
          elapsedMs: 0,
          hintsUsed: 1,
          difficulty: 'hard',
          streak: 0,
        }).points,
      ).toBe(225);
    });

    it('matches scoreRound across both hint levels', () => {
      for (const hintsUsed of [0, 1]) {
        const preview = maxRoundPoints(hintsUsed, { difficulty: 'hard', streak: 0 });
        const actual = score({
          basePoints: 100,
          elapsedMs: 0,
          hintsUsed,
          difficulty: 'hard',
          streak: 0,
        }).points;
        expect(preview).toBe(actual);
      }
    });
  });
});
