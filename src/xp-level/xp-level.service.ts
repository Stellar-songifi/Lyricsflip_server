import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { User, UserLevel } from '../users/entities/user.entity';

export interface XpResult {
  /** Updated total XP. */
  xp: number;
  /** Numeric level (1–5). */
  level: number;
  /** Human-readable level title. */
  levelTitle: UserLevel;
  /** XP awarded by this call. */
  xpChange: number;
  /** True when the level changed as a result of this call. */
  leveledUp: boolean;
}

/** Normalized outcome of a single guess, independent of the calling path. */
export type GuessOutcome = 'correct' | 'partial' | 'timed_out';

/** Normalized input for the single authoritative reward function. */
export interface GuessRewardInput {
  /** Outcome of the guess. */
  outcome: GuessOutcome;
  /** Time taken to answer, in milliseconds. */
  elapsedMs?: number;
  /** Answer window, in milliseconds. Omit for no time limit. */
  answerWindowMs?: number;
  /** Difficulty multiplier (default 1). */
  difficultyMultiplier?: number;
  /** Current consecutive-correct streak (>= 1 when correct). */
  streak?: number;
}

/**
 * Canonical XP curve and title list.
 *
 * This is the single source of truth for the level system. Ordered
 * thresholds — first match wins. Numeric `level` maps 1-to-1 to the
 * position in this array (index + 1).
 */
export const LEVEL_THRESHOLDS: ReadonlyArray<{
  min: number;
  max: number;
  level: number;
  levelTitle: UserLevel;
}> = [
  { min: 0,    max: 99,       level: 1, levelTitle: UserLevel.GOSSIP_ROOKIE  },
  { min: 100,  max: 299,      level: 2, levelTitle: UserLevel.WORD_WHISPERER },
  { min: 300,  max: 599,      level: 3, levelTitle: UserLevel.LYRIC_SNIPER   },
  { min: 600,  max: 999,      level: 4, levelTitle: UserLevel.BAR_GENIUS     },
  { min: 1000, max: Infinity, level: 5, levelTitle: UserLevel.GOSSIP_GURU    },
];

/** XP awarded per correct guess — the single XP-award constant. */
export const XP_PER_CORRECT_GUESS = 10;

/** Points-to-XP divisor for the single authoritative XP rule. */
export const POINTS_PER_XP = 10;

/** Bonus XP granted per consecutive correct guess in a streak. */
export const STREAK_BONUS_XP = 2;

/**
 * Pure: return the numeric level (1–5) and its human-readable title for a
 * given XP total.
 *
 * XP above the maximum threshold is clamped to the top level so users who
 * exceed the curve always retain a valid title.
 */
export function getLevelFromXp(xp: number): {
  level: number;
  levelTitle: UserLevel;
} {
  const safeXp = Number.isFinite(xp) ? Math.max(0, xp) : 0;
  const threshold =
    LEVEL_THRESHOLDS.find((t) => safeXp >= t.min && safeXp <= t.max) ??
    LEVEL_THRESHOLDS[LEVEL_THRESHOLDS.length - 1];

  return { level: threshold.level, levelTitle: threshold.levelTitle };
}

/**
 * Pure: the single authoritative reward function for a guess.
 *
 * Rules:
 * - `timed_out` guesses always award 0 XP.
 * - A `correct` guess whose elapsed time exceeds the answer window is treated
 *   as expired and awards 0 XP (documented zero-reward policy).
 * - `partial` guesses award half of the base reward (rounded down), with no
 *   streak bonus.
 * - `correct` guesses award `floor(points / POINTS_PER_XP)` scaled by the
 *   difficulty multiplier, plus a streak bonus of
 *   `(streak - 1) * STREAK_BONUS_XP` when streak > 1.
 */
export function calculateGuessReward(input: GuessRewardInput): number {
  const {
    outcome,
    elapsedMs,
    answerWindowMs,
    difficultyMultiplier = 1,
    streak = 0,
  } = input;

  if (outcome === 'timed_out') {
    return 0;
  }

  // Expired correct answers follow the documented zero-reward policy.
  if (
    outcome === 'correct' &&
    elapsedMs !== undefined &&
    answerWindowMs !== undefined &&
    elapsedMs > answerWindowMs
  ) {
    return 0;
  }

  const base = Math.floor(XP_PER_CORRECT_GUESS * difficultyMultiplier);

  if (outcome === 'partial') {
    return Math.floor(base / 2);
  }

  const bonus = streak > 1 ? (streak - 1) * STREAK_BONUS_XP : 0;
  return base + bonus;
}

/**
 * Pure: add XP for a number of correct guesses and return the updated totals.
 *
 * @param currentXp      - The user's current total XP.
 * @param correctGuesses - How many correct guesses to award (default 1).
 * @param xpPerGuess     - XP per correct guess (default XP_PER_CORRECT_GUESS).
 */
export function calculateXpGain(
  currentXp: number,
  correctGuesses = 1,
  xpPerGuess = XP_PER_CORRECT_GUESS,
): XpResult {
  const newXp = currentXp + correctGuesses * xpPerGuess;
  const { level, levelTitle } = getLevelFromXp(newXp);
  return { xp: newXp, level, levelTitle };
}

@Injectable()
export class XpLevelService {
  constructor(
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
  ) {}

  // -------------------------------------------------------------------------
  // Pure helpers (no DB I/O — safe to call in unit tests without a repo)
  // -------------------------------------------------------------------------

  /** Return the numeric level (1–5) and its human-readable title for XP. */
  getLevelFromXp(xp: number): { level: number; levelTitle: UserLevel } {
    return getLevelFromXp(xp);
  }

  /**
   * Legacy scored-guess rule, retained for backwards compatibility.
   *
   * XP = floor(pointsAwarded / POINTS_PER_XP) plus a streak bonus for
   * consecutive correct guesses. Incorrect guesses award no XP.
   *
   * @deprecated Use {@link calculateGuessReward} instead; this method is
   * kept only so existing callers keep compiling.
   */
  calculateXpForGuess(
    pointsAwarded: number,
    isCorrect: boolean,
    streak = 0,
  ): number {
    if (!isCorrect || pointsAwarded <= 0) {
      return 0;
    }
    const base = Math.floor(pointsAwarded / POINTS_PER_XP);
    const bonus = streak > 1 ? (streak - 1) * STREAK_BONUS_XP : 0;
    return base + bonus;
  }

  /**
   * Single authoritative reward rule for a guess. Delegates to the pure
   * {@link calculateGuessReward} function.
   */
  calculateGuessReward(input: GuessRewardInput): number {
    return calculateGuessReward(input);
  }

  /**
   * Add XP for a number of correct guesses and return the updated totals.
   *
   * @param currentXp      - The user's current total XP.
   * @param correctGuesses - How many correct guesses to award (default 1).
   * @param xpPerGuess     - XP per correct guess (default 10).
   */
  calculateXpGain(
    currentXp: number,
    correctGuesses = 1,
    xpPerGuess = XP_PER_CORRECT_GUESS,
  ): XpResult {
    const xpChange = correctGuesses * xpPerGuess;
    const newXp = currentXp + xpChange;
    const { level, levelTitle } = this.getLevelFromXp(newXp);
    const previous = this.getLevelFromXp(currentXp);
    return {
      xp: newXp,
      level,
      levelTitle,
      xpChange,
      leveledUp: level !== previous.level,
    };
  }

  // -------------------------------------------------------------------------
  // Stateful helper (persists to DB)
  // -------------------------------------------------------------------------

  /**
   * Atomically apply an XP change and persist the resulting level/title.
   *
   * The increment is performed in the database (`xp = xp + $1`) so concurrent
   * awards always sum and never overwrite one another. The committed before
   * and after totals are used to derive the level transition, and the level
   * write is guarded with `level < $new` so a stale concurrent write cannot
   * regress a level that another award already advanced.
   */
  private async applyXpChange(
    userId: string,
    xpChange: number,
  ): Promise<XpResult> {
    const rows: Array<{ xp: number; level: number }> =
      await this.userRepo.query(
        'UPDATE users SET xp = xp + $1 WHERE id = $2 RETURNING xp, level',
        [xpChange, userId],
      );

    const updated = rows[0];
    if (!updated) {
      // No matching user — surface the same error shape as findOneOrFail.
      await this.userRepo.findOneOrFail({ where: { id: userId } });
      throw new Error(`User ${userId} not found`);
    }

    const newXp = Number(updated.xp);
    const previousXp = newXp - xpChange;
    const previous = getLevelFromXp(previousXp);
    const { level, levelTitle } = getLevelFromXp(newXp);

    // Only update the level columns when the level actually changed, and guard
    // with `level < $new` so a concurrent award that already advanced the level
    // cannot be regressed by a stale write.
    if (level > Number(updated.level)) {
      await this.userRepo.query(
        'UPDATE users SET level = $1, levelTitle = $2 WHERE id = $3 AND level < $1',
        [level, levelTitle, userId],
      );
    }

    return {
      xp: newXp,
      level,
      levelTitle,
      xpChange,
      leveledUp: level !== previous.level,
    };
  }

  /**
   * Award XP for a correct guess and persist the updated level and
   * levelTitle to the database.
   *
   * Legacy entry point: it adapts to the single authoritative reward rule by
   * treating the guess as a correct answer within the answer window with no
   * difficulty scaling and no streak bonus, which yields
   * `XP_PER_CORRECT_GUESS` XP — identical to `awardGuessXp` for the same
   * normalized input.
   */
  async handleCorrectGuess(userId: string): Promise<XpResult> {
    const xpChange = calculateGuessReward({ outcome: 'correct' });
    return this.applyXpChange(userId, xpChange);
  }

  /**
   * Award XP for a scored guess using the single authoritative reward rule and
   * persist the updated level/levelTitle. Returns the XP change and whether
   * the player leveled up so callers can emit `user.leveled_up`.
   *
   * Legacy behavior: callers pass `pointsAwarded` and `isCorrect`; these are
   * adapted to the normalized reward input (a correct guess awards
   * `floor(pointsAwarded / POINTS_PER_XP)` plus the streak bonus, an incorrect
   * guess awards 0). New callers should prefer passing a normalized
   * {@link GuessRewardInput} so partial and timed-out outcomes are handled
   * consistently.
   *
   * @param userId        - The player's user id.
   * @param pointsAwarded - Points scored for the guess.
   * @param isCorrect     - Whether the guess was correct.
   * @param streak        - Current consecutive-correct streak.
   */
  async awardGuessXp(
    userId: string,
    pointsAwarded: number,
    isCorrect: boolean,
    streak = 0,
  ): Promise<XpResult> {
    const xpChange = this.calculateXpForGuess(pointsAwarded, isCorrect, streak);
    return this.applyXpChange(userId, xpChange);
  }
}
