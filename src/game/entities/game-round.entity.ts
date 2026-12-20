import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  Index,
} from 'typeorm';

/**
 * One lyric served to one player, and the only thing a guess can be made
 * against.
 *
 * Guesses reference a round rather than a lyric so that the server decides
 * what is being guessed: a player cannot guess a lyric they were never served,
 * and closing the round on the first guess stops the answer that guess reveals
 * from being replayed for points.
 */
@Entity('game_rounds')
@Index('IDX_game_rounds_user_issued', ['userId', 'issuedAt'])
export class GameRound {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index()
  @Column({ type: 'uuid' })
  userId: string;

  @Column({ type: 'int' })
  lyricId: number;

  @CreateDateColumn({ type: 'timestamptz' })
  issuedAt: Date;

  @Column({ type: 'timestamptz' })
  expiresAt: Date;

  /** Seconds after `issuedAt` in which a correct guess still scores. */
  @Column({ type: 'int', default: 20 })
  answerWindowSeconds: number;

  /**
   * Difficulty level in effect when the round was issued. Frozen at issuance so
   * calibration changes during the answer window cannot alter the reward for
   * an identical answer. Nullable for rows created before this column existed;
   * readers fall back to the current difficulty for those.
   */
  @Column({ type: 'int', nullable: true })
  issuedDifficulty: number | null;

  /** Hints revealed so far; each one lowers the points this round can score. */
  @Column({ type: 'int', default: 0 })
  hintsUsed: number;

  /** The multiplayer session this round was played in, if any. */
  @Column({ type: 'uuid', nullable: true })
  sessionId: string | null;

  /**
   * When set, this round belongs to the daily challenge for that UTC day
   * (`YYYY-MM-DD`). Used to reuse the same round across the day and to
   * distinguish daily rounds from solo ones in queries.
   */
  @Column({ type: 'date', nullable: true })
  dailyDate: string | null;

  /** Set when the round's guess is taken; a closed round accepts no more. */
  @Column({ type: 'timestamptz', nullable: true })
  closedAt: Date | null;

  /**
   * Persisted score breakdown for the finished round, keyed by round and
   * player. Written once when the round closes so a reconnecting player can
   * recover the exact result (including timeouts) without another attempt.
   *
   * `id` plus `result` form the unique round reference carried into history
   * persistence and achievement replay, so a committed result is applied at
   * most once.
   */
  @Column({ type: 'jsonb', nullable: true })
  result: GameRoundResult | null;
}

/**
 * The committed outcome of a closed round. Stored on the round so repeated
 * reads reproduce the original result and never re-run scoring or events.
 */
export interface GameRoundResult {
  /** Player the result belongs to (mirrors `GameRound.userId`). */
  userId: string;
  /**
   * Unique reference for the committed round (mirrors `GameRound.id`). Used to
   * deduplicate history persistence and achievement replay.
   */
  roundId?: string;
  /** Total points awarded for the round. */
  points: number;
  /** Portion of `points` earned from answering quickly. */
  speedBonus: number;
  /** Portion of `points` earned from the player's streak. */
  streakBonus: number;
  /** Difficulty multiplier applied to the base score. */
  difficultyMultiplier: number;
  /** Points deducted for hints revealed during the round. */
  hintPenalty: number;
  /** True when the round closed without a guess in time. */
  timedOut: boolean;
  /** True when the submitted guess matched the served lyric. */
  isCorrect: boolean;
  /** The lyric's answer, revealed once the round is closed. */
  correctAnswer: string;
  /** Explanation for the answer, revealed once the round is closed. */
  explanation: string | null;
  /** When the result was committed. */
  recordedAt: Date;
}
