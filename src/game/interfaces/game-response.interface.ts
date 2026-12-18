export interface GameLyricResponse {
  /** The round to guess against with `POST /game/guess`. */
  roundId: string;
  issuedAt: Date;
  /** Hard expiry: the round cannot be guessed after this. */
  expiresAt: Date;
  /** Seconds after `issuedAt` in which a guess still earns points. */
  answerWindowSeconds: number;
  id: number;
  lyricSnippet: string;
  // Note: We don't include songTitle and artist in the response to avoid spoilers
  category?: string;
  decade?: string;
  genre?: string;
}

/**
 * Explainable score breakdown shared by the HTTP guess response and the
 * socket round-completion payload, so both fixtures can be compared field by
 * field.
 *
 * Reconstruction of the final integer:
 *   grossPoints = basePoints + streakBonus + speedBonus
 *   finalPoints = Math.round(grossPoints * difficultyMultiplier) - hintPenalty
 *   points      = finalPoints
 *
 * `hintPenalty` is already an integer number of points (never a fraction), and
 * `difficultyMultiplier` is applied to the gross total before rounding, so a
 * partial hit with a hint reconciles exactly to `finalPoints`.
 */
export interface ScoreBreakdown {
  /** Points awarded for the answer itself, before any bonuses or penalties. */
  basePoints: number;
  /** Bonus earned for an active answer streak. */
  streakBonus: number;
  /** Bonus earned by answering quickly within the answer window. */
  speedBonus: number;
  /** Multiplier applied to the gross total (base + streak + speed). */
  difficultyMultiplier: number;
  /** Integer points deducted for hints used on this round. */
  hintPenalty: number;
  /** Pre-multiplier total: basePoints + streakBonus + speedBonus. */
  grossPoints: number;
  /** Final integer points awarded: Math.round(grossPoints * difficultyMultiplier) - hintPenalty. */
  finalPoints: number;
}

export interface GuessResultResponse extends ScoreBreakdown {
  isCorrect: boolean;
  correctAnswer: string;
  explanation: string;
  /** Final integer points awarded; always equals `finalPoints`. */
  points: number;
  /** Part of `points` earned by answering quickly. */
  speedBonus: number;
  /** The answer window had closed, so no points were awarded. */
  timedOut: boolean;
  hintsUsed: number;
  bonus?: {
    type: string;
    points: number;
    description: string;
  };
}

/**
 * Persisted score breakdown for a finished round, keyed by round and player.
 * Returned by the finished-round result lookup so a reconnecting player can
 * recover their original result (including timeouts) without guessing again.
 */
export interface RoundResultResponse {
  roundId: string;
  playerId: string;
  isCorrect: boolean;
  correctAnswer: string;
  explanation: string;
  /** Total points awarded for the round (0 when timed out). */
  points: number;
  /** Part of `points` earned by answering quickly. */
  speedBonus: number;
  /** Part of `points` earned from the player's streak. */
  streakBonus: number;
  /** Points deducted for hints used before answering. */
  hintPenalty: number;
  /** Multiplier applied based on the round's difficulty. */
  difficultyMultiplier: number;
  /** The answer window had closed, so no points were awarded. */
  timedOut: boolean;
  hintsUsed: number;
  /** When the result was committed. */
  completedAt: Date;
}

export interface RoundHintResponse {
  level: number;
  hintsRemaining: number;
  maxPoints: number;
  decade?: string | null;
  wordCount?: { songTitle: number; artist: number };
  firstLetter?: { songTitle: string; artist: string };
}

export interface GameStatsResponse {
  totalCount: number;
  availableCategories: string[];
  availableDecades: string[];
  availableGenres: string[];
}

export interface SessionStats {
  correctGuesses: number;
  totalGuesses: number;
  totalPoints: number;
  averagePoints: number;
  streak: number;
  bestStreak: number;
}