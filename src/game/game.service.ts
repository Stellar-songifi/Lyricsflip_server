import { recordReferralRound } from '../referrals/referral-rewards.service';
import { XpLevelService } from '../xp-level/xp-level.service';
import {
  DomainException,
  ErrorCode,
} from '../common/exceptions/domain.exception';
import {
  HttpStatus,
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { JobLockService } from '../jobs/job-lock.service';
import { Lyrics } from '../lyrics/entities/lyrics.entity';
import { matchGuess } from './guess-matcher';
import { Genre, isGenre, toGenre } from '../lyrics/entities/genre.enum';
import {
  EntityManager,
  In,
  IsNull,
  LessThan,
  MoreThanOrEqual,
  Repository,
  SelectQueryBuilder,
} from 'typeorm';
import { GameRound } from './entities/game-round.entity';
import {
  GameSession,
  GameSessionStatus,
} from '../game-sessions/entities/game-session.entity';
import { GAME_CONSTANTS } from './constants/game.constants';
import { maxRoundPoints, scoreRound } from './round-scoring.util';
import {
  RealtimeEvent,
  RoundEndedPayload,
  RoundStartedPayload,
} from '../realtime/realtime.events';

export interface RandomLyricOptions {
  category?: string;
  decade?: string;
  genre?: string;
  excludeIds?: number[];
  /** Session the round belongs to, when started from a multiplayer game. */
  sessionId?: string;
  /**
   * When set, lyrics this player has already been served within the last
   * `seenWindowDays` days are excluded from the pool.
   */
  userId?: string;
  seenWindowDays?: number;
  /**
   * Genre to fall back to when no explicit genre filter was given (sourced from
   * the player's preferredGenre). Ignored when `ignorePreferences` is true.
   */
  preferredGenre?: string;
  /**
   * Decade to fall back to when no explicit decade filter was given (sourced
   * from the player's preferredDecade). Ignored when `ignorePreferences` is
   * true.
   */
  preferredDecade?: string;
  /**
   * When true, preferredGenre / preferredDecade are not applied even if they
   * are set.
   */
  ignorePreferences?: boolean;
  /**
   * Exact difficulty level (1–5) the lyric must match. When omitted all levels
   * are accepted.
   */
  difficulty?: number;
}

export interface RoundGuessDto {
  roundId: string;
  guessType: 'artist' | 'songTitle';
  guessValue: string;
}

/** Internal shape used by the legacy {@link GameLogicService.checkGuess} method. */
export interface LyricGuessDto {
  lyricId: number;
  guessType: 'artist' | 'songTitle';
  guessValue: string;
}

export interface GuessResult {
  isCorrect: boolean;
  correctAnswer: string;
  explanation?: string;
  points?: number;
  /** Part of `points` that came from answering quickly. */
  speedBonus?: number;
  /** The answer window had closed, so the guess earned nothing. */
  timedOut?: boolean;
  hintsUsed?: number;
  /** Points awarded for the raw answer before any modifiers. */
  basePoints?: number;
  /** Bonus awarded for a streak, if any. */
  streakBonus?: number;
  /** Multiplier applied for the lyric's difficulty. */
  difficultyMultiplier?: number;
  /** Points deducted for hints taken on the round. */
  hintPenalty?: number;
  /** Score before the final integer rounding. */
  grossPoints?: number;
  /** Final integer score awarded for the round. */
  finalPoints?: number;
}

/** Persisted score breakdown for a finished round, keyed by round and player. */
export interface RoundResultBreakdown {
  roundId: string;
  userId: string;
  isCorrect: boolean;
  correctAnswer: string;
  explanation?: string;
  points: number;
  speedBonus: number;
  timedOut: boolean;
  hintsUsed: number;
  difficulty: number;
  closedAt: Date;
}

/** Everything revealed so far by the hints taken on a round. */
export interface RoundHints {
  level: number;
  hintsRemaining: number;
  /** The most this round can now score. */
  maxPoints: number;
  genre?: string | null;
  wordCount?: { songTitle: number; artist: number };
  firstLetter?: { songTitle: string; artist: string };
}

export interface GameLyric {
  id: number;
  lyricSnippet: string;
  songTitle: string;
  artist: string;
  category?: string;
  decade?: string;
  genre?: string;
}

/** Session states in which a player is still in a game. */
const ACTIVE_SESSION_STATUSES = [
  GameSessionStatus.WAITING_FOR_PLAYER,
  GameSessionStatus.IN_PROGRESS,
];

@Injectable()
export class GameLogicService {
  private readonly logger = new Logger(GameLogicService.name);

  constructor(
    @InjectRepository(Lyrics)
    private lyricsRepository: Repository<Lyrics>,
    @InjectRepository(GameRound)
    private roundRepository: Repository<GameRound>,
    @InjectRepository(GameSession)
    private sessionRepository: Repository<GameSession>,
    private readonly configService: ConfigService,
    private readonly events: EventEmitter2,
    private readonly jobLockService: JobLockService,
    private readonly xpLevelService: XpLevelService,
  ) {}

  /** Seconds a player has to answer, configurable per deployment. */
  private get answerWindowSeconds(): number {
    const configured =
      this.configService.get<number>('ROUND_ANSWER_WINDOW_SECONDS') ??
      GAME_CONSTANTS.LIMITS.ROUND_ANSWER_WINDOW_SECONDS;
    const roundLifetime = GAME_CONSTANTS.LIMITS.ROUND_TIMEOUT_SECONDS;

    if (!Number.isFinite(configured) || configured <= 0) {
      throw new Error(
        `ROUND_ANSWER_WINDOW_SECONDS must be a positive number, got ${configured}`,
      );
    }

    if (configured > roundLifetime) {
      throw new Error(
        `ROUND_ANSWER_WINDOW_SECONDS (${configured}s) cannot exceed the round lifetime ` +
          `(${roundLifetime}s)`,
      );
    }

    return configured;
  }

  /**
   * Single source of truth for round timing: the issued timestamp, the hard
   * expiry deadline and the answer window advertised to clients.
   */
  private computeRoundTiming(issuedAt: Date): {
    issuedAt: Date;
    expiresAt: Date;
    answerWindowSeconds: number;
  } {
    const answerWindowSeconds = this.answerWindowSeconds;
    const expiresAt = new Date(
      issuedAt.getTime() + GAME_CONSTANTS.LIMITS.ROUND_TIMEOUT_SECONDS * 1000,
    );
    return { issuedAt, expiresAt, answerWindowSeconds };
  }

  /** Days a served lyric is excluded from a player's pool (the seen window). */
  private get seenWindowDays(): number {
    return (
      this.configService.get<number>('GAME_SEEN_WINDOW_DAYS') ??
      GAME_CONSTANTS.LIMITS.SEEN_WINDOW_DAYS
    );
  }

  /** Days a guessed round is kept before it is archived or deleted. */
  private get roundRetentionDays(): number {
    return (
      this.configService.get<number>('GAME_ROUND_RETENTION_DAYS') ??
      GAME_CONSTANTS.LIMITS.ROUND_RETENTION_DAYS
    );
  }

  /**
   * Picks a lyric for this player and opens the round they can guess it in.
   *
   * This is the single entry point shared by the HTTP controller and the
   * `/game` socket gateway, so both surfaces serve identical payloads.
   */
  async startRound(
    userId: string,
    options: RandomLyricOptions = {},
  ): Promise<{ round: GameRound; lyric: GameLyric }> {
    const lyric = await this.getRandomLyric({
      ...options,
      userId,
      seenWindowDays: options.seenWindowDays ?? this.seenWindowDays,
    });

    const round = await this.issueRound(userId, lyric.id, options.sessionId);

    return { round, lyric };
  }

  /**
   * Records that a lyric has been served to a player, opening the one round
   * that player can guess it in.
   *
   * `issuedAt` is set here, from the server clock, and is what the answer
   * window is measured against when the guess arrives.
   *
   * Pass `dailyDate` (a `YYYY-MM-DD` string) to tag the round as belonging to
   * the daily challenge for that date. Daily rounds are looked up by
   * `(userId, dailyDate, lyricId)` so they can be reused across requests.
   */
  async issueRound(
    userId: string,
    lyricId: number,
    sessionId?: string,
    dailyDate?: string,
  ): Promise<GameRound> {
    const issuedAt = new Date();
    const expiresAt = new Date(
      issuedAt.getTime() + GAME_CONSTANTS.LIMITS.ROUND_TIMEOUT_SECONDS * 1000,
    );

    const issuedDifficulty = await this.resolveIssuedDifficulty(lyricId);
    // The session check, the round insert and the session activity bump all
    // happen in one transaction so a session that expires or finishes
    // concurrently can never be left with an orphan round.
    const round = await this.roundRepository.manager.transaction(
      async (manager) => {
        if (sessionId) {
          await this.assertActiveParticipant(userId, sessionId, manager);
          await manager.update(
            GameSession,
            { id: sessionId },
            { lastActivityAt: issuedAt },
          );
        }

        return manager.save(
          manager.create(GameRound, {
            userId,
            lyricId,
            sessionId: sessionId ?? null,
            dailyDate: dailyDate ?? null,
            issuedAt,
            expiresAt,
            answerWindowSeconds: this.answerWindowSeconds,
            hintsUsed: 0,
            closedAt: null,
          }),
        );
      },
    if (sessionId) {
      await this.assertActiveParticipant(userId, sessionId);
    }

    const { issuedAt, expiresAt, answerWindowSeconds } =
      this.computeRoundTiming(new Date());

    const round = await this.roundRepository.save(
      this.roundRepository.create({
        userId,
        lyricId,
        sessionId: sessionId ?? null,
        dailyDate: dailyDate ?? null,
        issuedAt,
        expiresAt,
        answerWindowSeconds: this.answerWindowSeconds,
        issuedDifficulty,
        answerWindowSeconds,
        hintsUsed: 0,
        closedAt: null,
      }),
    );

    if (sessionId) {
      await this.touchSession(sessionId);
    }

    this.emitRoundStarted(round);
    const payload: RoundStartedPayload = {
      roundId: round.id,
      sessionId: round.sessionId ?? null,
      userId,
      issuedAt: round.issuedAt,
      expiresAt: round.expiresAt,
      answerWindowSeconds: round.answerWindowSeconds,
    };
    this.safeEmit(RealtimeEvent.ROUND_STARTED, payload);

    return round;
  }

  /**
   * Daily retention job for `game_rounds`.
   *
   * - Unguessed rounds older than the seen window are deleted: they no longer
   *   affect the seen-window query and were never scored.
   * - Guessed rounds older than `roundRetentionDays` are deleted once
   *   `game_history` holds the record; otherwise they are moved into the
   *   `game_rounds_archive` table.
   *
   * A Postgres advisory lock (via {@link JobLockService}) ensures only one
   * instance runs the job at a time.
   */
  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  async pruneGameRounds(): Promise<void> {
    await this.jobLockService.runExclusive('game-rounds-prune', async () => {
      try {
        const now = Date.now();
        const seenCutoff = new Date(
          now - this.seenWindowDays * 24 * 60 * 60 * 1000,
        );
        const retentionCutoff = new Date(
          now - this.roundRetentionDays * 24 * 60 * 60 * 1000,
        );

        const unguessed = await this.roundRepository.delete({
          closedAt: IsNull(),
          issuedAt: LessThan(seenCutoff),
        });

        const archived = await this.archiveGuessedRounds(retentionCutoff);

        const deleted = await this.roundRepository.delete({
          closedAt: LessThan(retentionCutoff),
          issuedAt: LessThan(retentionCutoff),
        });

        this.logger.log(
          `game_rounds retention: deleted ${unguessed.affected ?? 0} unguessed, ` +
            `archived ${archived} guessed, deleted ${deleted.affected ?? 0} archived`,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.error(
          `game_rounds retention job failed: ${message}`,
          error instanceof Error ? error.stack : undefined,
        );
      }
    });
  }

  /**
   * Moves guessed rounds older than `cutoff` into `game_rounds_archive` when
   * `game_history` does not already hold the record, then deletes the moved
   * rows from `game_rounds`. Returns the number of rows archived.
   */
  private async archiveGuessedRounds(cutoff: Date): Promise<number> {
    const result = await this.roundRepository.query(
      `WITH moved AS (
         DELETE FROM game_rounds gr
         WHERE gr.closed_at IS NOT NULL
           AND gr.issued_at < $1
           AND NOT EXISTS (
             SELECT 1 FROM game_history gh
             WHERE gh.user_id = gr.user_id
               AND gh.lyric_id = gr.lyric_id
               AND gh.created_at >= gr.issued_at
           )
         RETURNING gr.*
       )
       INSERT INTO game_rounds_archive
       SELECT * FROM moved`,
      [cutoff],
    );

    return Array.isArray(result) ? result.length : 0;
  }

  /**
   * Scores a guess against a round served to this player, and closes it.
   *
   * The round is closed with a conditional update before the answer is revealed,
   * so two concurrent guesses cannot both be scored and the answer the
   * first one reveals cannot be replayed.
   *
   * A guess that arrives after the answer window is still evaluated, but earns
   * no points, so looking the answer up elsewhere gains nothing.
   */
  async guessRound(userId: string, dto: RoundGuessDto): Promise<GuessResult> {
    const round = await this.roundRepository.findOne({
      where: { id: dto.roundId, userId },
    });

    // Someone else's round is reported the same as a missing one, so round IDs
    // cannot be probed.
    if (!round) {
      throw new NotFoundException('Round not found');
    }

    if (round.closedAt) {
      throw new DomainException(
        ErrorCode.ROUND_ALREADY_GUESSED,
        HttpStatus.CONFLICT,
        'This round has already been guessed',
      );
    }

    const now = new Date();

    if (round.expiresAt.getTime() <= now.getTime()) {
      const lyric = await this.lyricsRepository.findOne({
        where: { id: round.lyricId },
      });
      const correctAnswer =
        dto.guessType === 'artist'
          ? (lyric?.artist ?? '')
          : (lyric?.songTitle ?? '');

      await this.roundRepository.manager.transaction(async (manager) => {
        const closed = await manager.update(
          GameRound,
          { id: round.id, closedAt: IsNull() },
          { closedAt: now },
        );
        if (closed.affected) {
          await this.persistRoundResult(manager, {
            roundId: round.id,
            userId,
            isCorrect: false,
            correctAnswer,
            explanation: 'This round has expired',
            points: 0,
            speedBonus: 0,
            timedOut: true,
            hintsUsed: round.hintsUsed,
            difficulty: lyric?.difficulty ?? 1,
            closedAt: now,
          });
          if (round.sessionId) {
            await manager.update(
              GameSession,
              { id: round.sessionId },
              { lastActivityAt: now },
            );
          }
        }
      });

      await this.invalidateStatsCacheAfterCommit(userId);

      this.emitRoundEnded(round, {
        isCorrect: false,
        points: 0,
        speedBonus: 0,
        timedOut: true,
        basePoints: 0,
        streakBonus: 0,
        difficultyMultiplier: 1,
        hintPenalty: 0,
        grossPoints: 0,
        finalPoints: 0,
      });

      // Expired rounds follow the documented zero-reward policy: even a
      // correct answer arriving after the window awards no XP.
      await this.awardRoundXp({
        userId,
        roundId: round.id,
        isCorrect: false,
        timedOut: true,
        points: 0,
        hintsUsed: round.hintsUsed,
        difficulty: lyric?.difficulty ?? 1,
      });

      throw new DomainException(
        ErrorCode.ROUND_EXPIRED,
        HttpStatus.GONE,
        'This round has expired',
      );
    }

    const result = await this.checkGuess({
      lyricId: round.lyricId,
      guessType: dto.guessType,
      guessValue: dto.guessValue,
    });

    const lyric = await this.lyricsRepository.findOne({ where: { id: round.lyricId } });

    // Difficulty is frozen at issuance so calibration edits made while the
    // round is in play cannot change the multiplier for an identical answer.
    // Pre-migration rows have no `issuedDifficulty`; fall back to the lyric's
    // current difficulty (or 1 when the lyric is gone).
    const difficulty =
      round.issuedDifficulty ?? lyric?.difficulty ?? 1;

    const score = scoreRound({
      basePoints: result.points ?? 0,
      isCorrect: result.isCorrect,
      elapsedMs: now.getTime() - round.issuedAt.getTime(),
      windowMs: round.answerWindowSeconds * 1000,
      hintsUsed: round.hintsUsed,
      difficulty,
    });
    const scored: GuessResult = {
      ...result,
      points: score.points,
      speedBonus: score.speedBonus,
      timedOut: score.timedOut,
      hintsUsed: round.hintsUsed,
    };

    if (score.timedOut) {
      scored.explanation = `Too late, no points awarded. ${result.explanation}`;
    }

    await this.roundRepository.manager.transaction(async (manager) => {
      const closed = await manager.update(
        GameRound,
        { id: round.id, closedAt: IsNull() },
        { closedAt: now },
      );
      if (!closed.affected) {
        throw new ConflictException('This round has already been guessed');
      }
      await this.persistRoundResult(manager, {
        roundId: round.id,
        userId,
        isCorrect: result.isCorrect && !score.timedOut,
        correctAnswer: result.correctAnswer,
        explanation: scored.explanation,
        points: score.points,
        speedBonus: score.speedBonus,
        timedOut: score.timedOut,
        hintsUsed: round.hintsUsed,
        difficulty: lyric?.difficulty ?? 1,
        closedAt: now,
      });
      if (lyric) {
        await recordReferralRound(manager, {
          roundId: round.id,
          userId,
          lyricId: round.lyricId,
          correctInTime: result.isCorrect && !score.timedOut,
    // Claim the round, read its final hint count under a row lock, and record
    // the referral in a single transaction. If any step fails the claim is
    // rolled back so the round stays retryable.
    const { score, hintsUsed } = await this.roundRepository.manager.transaction(
      async (manager) => {
        const locked = await manager.findOne(GameRound, {
          where: { id: round.id, userId },
          lock: { mode: 'pessimistic_write' },
        });

        if (!locked) {
          throw new NotFoundException('Round not found');
        }

        if (locked.closedAt) {
          throw new DomainException(
            ErrorCode.ROUND_ALREADY_GUESSED,
            HttpStatus.CONFLICT,
            'This round has already been guessed',
          );
        }

        const closed = await manager.update(
          GameRound,
          { id: round.id, closedAt: IsNull() },
          { closedAt: now },
        );
        if (!closed.affected) {
          throw new DomainException(
            ErrorCode.ROUND_ALREADY_GUESSED,
            HttpStatus.CONFLICT,
            'This round has already been guessed',
          );
        }

        const computedScore = scoreRound({
          basePoints: result.points ?? 0,
          isCorrect: result.isCorrect,
          elapsedMs: now.getTime() - round.issuedAt.getTime(),
          windowMs: round.answerWindowSeconds * 1000,
          hintsUsed: locked.hintsUsed,
          difficulty: lyric?.difficulty ?? 1,
        });
      }
      if (round.sessionId) {
        await manager.update(
          GameSession,
          { id: round.sessionId },
          { lastActivityAt: now },
        );
      }
    });


        if (lyric) {
          await recordReferralRound(manager, {
            roundId: round.id,
            userId,
            lyricId: round.lyricId,
            correctInTime: result.isCorrect && !computedScore.timedOut,
            elapsedMs: now.getTime() - round.issuedAt.getTime(),
            snippet: lyric.lyricSnippet,
          });
        }

        return { score: computedScore, hintsUsed: locked.hintsUsed };
      },
    );

    await this.invalidateStatsCacheAfterCommit(userId);

    const scored: GuessResult = {
      ...result,
      points: score.points,
      speedBonus: score.speedBonus,
      timedOut: score.timedOut,
      hintsUsed: round.hintsUsed,
      basePoints: score.basePoints,
      streakBonus: score.streakBonus,
      difficultyMultiplier: score.difficultyMultiplier,
      hintPenalty: score.hintPenalty,
      grossPoints: score.grossPoints,
      finalPoints: score.finalPoints,
      hintsUsed,
    };

    if (score.timedOut) {
      scored.explanation = `Too late, no points awarded. ${result.explanation}`;
    }

    this.emitRoundEnded(round, {
      isCorrect: result.isCorrect && !score.timedOut,
      points: score.points,
      speedBonus: score.speedBonus,
      timedOut: score.timedOut,
      basePoints: score.basePoints,
      streakBonus: score.streakBonus,
      difficultyMultiplier: score.difficultyMultiplier,
      hintPenalty: score.hintPenalty,
      grossPoints: score.grossPoints,
      finalPoints: score.finalPoints,
    });

    // Route XP through the single authoritative reward path so equivalent
    // correct / partial / timed-out outcomes award identical XP regardless of
    // which entry point (handleCorrectGuess vs awardGuessXp) is used.
    await this.awardRoundXp({
      userId,
      roundId: round.id,
      isCorrect: result.isCorrect && !score.timedOut,
      timedOut: score.timedOut,
      points: score.points,
      hintsUsed,
      difficulty,
    });

    return scored;
  }

  /**
   * Adapts a scored round outcome onto the unified XP reward function.
   *
   * Legacy behaviour: callers that previously invoked `awardGuessXp` directly
   * with a raw point total now receive the same XP as `handleCorrectGuess`
   * for an equivalent play. Timed-out rounds (including expired correct
   * answers) always award zero XP.
   */
  private async awardRoundXp(input: {
    userId: string;
    roundId: string;
    isCorrect: boolean;
    timedOut: boolean;
    points: number;
    hintsUsed: number;
    difficulty: number;
  }): Promise<void> {
    const award = input.timedOut
      ? 0
      : input.isCorrect
        ? input.points
        : Math.max(0, Math.floor(input.points));

    if (award <= 0) {
      return;
    }

    await this.xpLevelService.awardGuessXp({
      userId: input.userId,
      roundId: input.roundId,
      points: award,
      isCorrect: input.isCorrect,
      timedOut: input.timedOut,
      hintsUsed: input.hintsUsed,
      difficulty: input.difficulty,
    });
  }

  /**
   * Read-only lookup of the stored score breakdown for a finished round.
   *
   * Reproduces the original result (including timeouts) for a reconnecting
   * player without mutating progression or emitting any events.
   */
  async getRoundResult(
    userId: string,
    roundId: string,
  ): Promise<RoundResultBreakdown> {
    const round = await this.roundRepository.findOne({
      where: { id: roundId, userId },
    });

    if (!round) {
      throw new NotFoundException('Round not found');
    }

    if (!round.closedAt) {
      throw new ConflictException('This round has not finished yet');
    }

    const stored = await this.roundRepository.manager.query(
      `SELECT * FROM game_round_results
       WHERE round_id = $1 AND user_id = $2
       LIMIT 1`,
      [roundId, userId],
    );

    const row = Array.isArray(stored) ? stored[0] : undefined;
    if (!row) {
      throw new NotFoundException('Round result not found');
    }

    return {
      roundId: row.round_id,
      userId: row.user_id,
      isCorrect: Boolean(row.is_correct),
      correctAnswer: row.correct_answer,
      explanation: row.explanation ?? undefined,
      points: Number(row.points),
      speedBonus: Number(row.speed_bonus),
      timedOut: Boolean(row.timed_out),
      hintsUsed: Number(row.hints_used),
      difficulty: Number(row.difficulty),
      closedAt: new Date(row.closed_at),
    };
  }

  /** Persists the score breakdown for a finished round, keyed by round and player. */
  private async persistRoundResult(
    manager: EntityManager,
    breakdown: RoundResultBreakdown,
  ): Promise<void> {
    await manager.query(
      `INSERT INTO game_round_results
         (round_id, user_id, is_correct, correct_answer, explanation, points,
          speed_bonus, timed_out, hints_used, difficulty, closed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (round_id, user_id) DO NOTHING`,
      [
        breakdown.roundId,
        breakdown.userId,
        breakdown.isCorrect,
        breakdown.correctAnswer,
        breakdown.explanation ?? null,
        breakdown.points,
        breakdown.speedBonus,
        breakdown.timedOut,
        breakdown.hintsUsed,
        breakdown.difficulty,
        breakdown.closedAt,
      ],
    );

    // Carry the round's unique id into history persistence so the history row
    // and the scored round share one idempotency key. A repeated result for
    // the same round is ignored rather than double-counted.
    await manager.query(
      `INSERT INTO game_history
         (user_id, lyric_id, round_id, is_correct, points, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (round_id) DO NOTHING`,
      [
        breakdown.userId,
        await this.resolveLyricIdForRound(manager, breakdown.roundId),
        breakdown.roundId,
        breakdown.isCorrect,
        breakdown.points,
        breakdown.closedAt,
      ],
    );
  }

  /** Resolves the lyric id belonging to a round, for history persistence. */
  private async resolveLyricIdForRound(
    manager: EntityManager,
    roundId: string,
  ): Promise<number | null> {
    const rows = await manager.query(
      `SELECT lyric_id FROM game_rounds WHERE id = $1 LIMIT 1`,
      [roundId],
    );
    const row = Array.isArray(rows) ? rows[0] : undefined;
    return row ? Number(row.lyric_id) : null;
  }

  /**
   * Invalidates the cached user statistics after a round result has been
   * committed. Called only once the transaction has succeeded so a rolled-back
   * result never evicts a warm cache entry.
   */
  private async invalidateStatsCacheAfterCommit(userId: string): Promise<void> {
    try {
      this.events.emit('user.stats.invalidate', { userId });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `Failed to invalidate stats cache for ${userId}: ${message}`,
        error instanceof Error ? error.stack : undefined,
      );
    }
  }

  /**
   * Reveals the next hint for an open round: the genre plus the
   * word counts, then the first letters, up to the configured maximum.
   *
   * Each hint lowers the maximum this round can still score; the reduction is
   * applied when the guess is scored, from `round.hintsUsed`.
   */
  async useHint(userId: string, roundId: string): Promise<RoundHints> {
    const round = await this.roundRepository.findOne({
      where: { id: roundId, userId },
    });

    if (!round) {
      throw new NotFoundException('Round not found');
    }

    if (round.closedAt) {
      throw new DomainException(
        ErrorCode.ROUND_ALREADY_GUESSED,
        HttpStatus.CONFLICT,
        'This round has already been guessed',
      );
    }

    if (round.expiresAt.getTime() <= Date.now()) {
      throw new DomainException(
        ErrorCode.ROUND_EXPIRED,
        HttpStatus.GONE,
        'This round has expired',
      );
    }

    const maxHints = GAME_CONSTANTS.LIMITS.MAX_HINTS_PER_ROUND;
    if (round.hintsUsed >= maxHints) {
      throw new ConflictException('No hints remaining for this round');
    }

    // Load the lyric and increment the hint counter in one transaction so a
    // missing lyric or failed lookup rolls the increment back, leaving the
    // round's hint count untouched and retryable.
    const { level, lyric } = await this.roundRepository.manager.transaction(
      async (manager) => {
        const locked = await manager.findOne(GameRound, {
          where: { id: round.id, userId },
          lock: { mode: 'pessimistic_write' },
        });

        if (!locked) {
          throw new NotFoundException('Round not found');
        }

        if (locked.closedAt) {
          throw new DomainException(
            ErrorCode.ROUND_ALREADY_GUESSED,
            HttpStatus.CONFLICT,
            'This round has already been guessed',
          );
        }

        if (locked.expiresAt.getTime() <= Date.now()) {
          throw new DomainException(
            ErrorCode.ROUND_EXPIRED,
            HttpStatus.GONE,
            'This round has expired',
          );
        }

        if (locked.hintsUsed >= maxHints) {
          throw new ConflictException('No hints remaining for this round');
        }

        const nextLevel = locked.hintsUsed + 1;

        const lyricRow = await manager.findOne(Lyrics, {
          where: { id: locked.lyricId },
        });

        if (!lyricRow) {
          throw new NotFoundException('Lyric not found');
        }

        const updated = await manager.update(
          GameRound,
          { id: locked.id, closedAt: IsNull(), hintsUsed: locked.hintsUsed },
          { hintsUsed: nextLevel },
        );

        if (!updated.affected) {
          throw new ConflictException('Hint already taken, please retry');
        }

        return { level: nextLevel, lyric: lyricRow };
      },
    );

    const hints: RoundHints = {
      level,
      hintsRemaining: maxHints - level,
      maxPoints: maxRoundPoints(level, lyric.difficulty ?? 1),
    };

    if (level >= 1) {
      hints.genre = lyric.genre ?? null;
      hints.wordCount = {
        songTitle: countWords(lyric.songTitle),
        artist: countWords(lyric.artist),
      };
    }

    if (level >= 2) {
      hints.firstLetter = {
        songTitle: firstLetter(lyric.songTitle),
        artist: firstLetter(lyric.artist),
      };
    }

    return hints;
  }

  /** Alias kept for callers that still use the pre-R3 name. */
  async revealHint(userId: string, roundId: string): Promise<RoundHints> {
    return this.useHint(userId, roundId);
  }

  /**
   * Scores a guess against a lyric without any round bookkeeping. Used by
   * {@link guessRound}; exposed for callers that only need the comparison.
   *
   * Stored aliases for the selected answer type are passed into the shared
   * matcher so solo and daily guesses score exactly like tournament guesses.
   * Only the aliases belonging to the answer type being guessed are passed:
   * an artist alias can never earn title points, and vice versa.
   */
  async checkGuess(dto: LyricGuessDto): Promise<GuessResult> {
    const lyric = await this.lyricsRepository.findOne({
      where: { id: dto.lyricId },
    });

    if (!lyric) {
      throw new NotFoundException('Lyric not found');
    }

    const correctAnswer =
      dto.guessType === 'artist' ? lyric.artist : lyric.songTitle;

    const aliases = this.resolveAliasesForGuessType(lyric, dto.guessType);

    const { isCorrect, points } = matchGuess(
      dto.guessValue,
      correctAnswer,
      aliases,
    );

    return {
      isCorrect,
      correctAnswer,
      explanation: isCorrect
        ? 'Correct!'
        : `The correct answer was "${correctAnswer}".`,
      points,
    };
  }

  /**
   * Returns the stored aliases that apply to the answer type being guessed.
   * Title guesses only ever see `titleAliases`; artist guesses only ever see
   * `artistAliases`.
   */
  private resolveAliasesForGuessType(
    lyric: Lyrics,
    guessType: 'artist' | 'songTitle',
  ): string[] {
    const raw =
      guessType === 'artist'
        ? (lyric as unknown as { artistAliases?: unknown }).artistAliases
        : (lyric as unknown as { titleAliases?: unknown }).titleAliases;

    if (!Array.isArray(raw)) {
      return [];
    }

    return raw
      .filter((alias): alias is string => typeof alias === 'string')
      .map((alias) => alias.trim())
      .filter((alias) => alias.length > 0);
  }

  /**
   * Validates a guess against a round without closing it. Returns the same
   * shape as {@link guessRound} but performs no scoring or state change.
   */
  async validateGuess(
    userId: string,
    dto: RoundGuessDto,
  ): Promise<GuessResult> {
    const round = await this.roundRepository.findOne({
      where: { id: dto.roundId, userId },
    });

    if (!round) {
      throw new NotFoundException('Round not found');
    }

    return this.checkGuess({
      lyricId: round.lyricId,
      guessType: dto.guessType,
      guessValue: dto.guessValue,
    });
  }

  /**
   * Issues rounds for several lyrics at once, in order. Used when a session
   * starts and every player needs their first lyric.
   *
   * All rounds are written through a single transaction: if any item fails,
   * nothing is persisted and no start events are published. Start events are
   * emitted only after the transaction commits, and the returned rounds are
   * in the same order as `lyricIds`.
   */
  async issueRounds(
    userId: string,
    lyricIds: number[],
    sessionId?: string,
  ): Promise<GameRound[]> {
    if (!lyricIds.length) {
      throw new BadRequestException('At least one lyric is required');
    }

    if (sessionId) {
      await this.assertActiveParticipant(userId, sessionId);
    }

    const issuedAt = new Date();
    const expiresAt = new Date(
      issuedAt.getTime() + GAME_CONSTANTS.LIMITS.ROUND_TIMEOUT_SECONDS * 1000,
    );
    const answerWindowSeconds = this.answerWindowSeconds;

    const difficulties = await this.resolveIssuedDifficulties(lyricIds);

    const rounds = await this.roundRepository.manager.transaction(
      async (manager) => {
        const created: GameRound[] = [];

        for (let i = 0; i < lyricIds.length; i += 1) {
          const lyricId = lyricIds[i];
          const entity = manager.create(GameRound, {
            userId,
            lyricId,
            sessionId: sessionId ?? null,
            dailyDate: null,
            issuedAt,
            expiresAt,
            answerWindowSeconds,
            issuedDifficulty: difficulties.get(lyricId) ?? 1,
            hintsUsed: 0,
            closedAt: null,
          });

          created.push(await manager.save(entity));
        }

        if (sessionId) {
          await manager.update(
            GameSession,
            { id: sessionId },
            { lastActivityAt: new Date() },
          );
        }

        return created;
      },
    );

    for (const round of rounds) {
      this.emitRoundStarted(round);
    }

    return rounds;
  }

  /**
   * Picks a random lyric for a player, honouring the category, decade, genre
   * and difficulty filters and excluding lyrics the player has seen recently.
   */
  async getRandomLyric(
    options: RandomLyricOptions = {},
  ): Promise<GameLyric> {
    const lyric = await this.pickRandomLyric(options);
    if (!lyric) {
      throw new NotFoundException('No lyrics available for these filters');
    }
    return toGameLyric(lyric);
  }

  /**
   * Picks `count` distinct random lyrics for a player.
   *
   * The whole batch is fetched with a single bounded query (the same filters
   * applied once, `ORDER BY RANDOM() LIMIT count`), so the number of queries
   * does not grow with the requested size. When the pool is smaller than
   * `count`, every available lyric is returned once.
   */
  async getMultipleRandomLyrics(
    count: number,
    options: RandomLyricOptions = {},
  ): Promise<GameLyric[]> {
    if (count <= 0) {
      throw new BadRequestException('count must be greater than zero');
    }

    const qb = this.buildFilteredLyricQuery(options);
    qb.orderBy('RANDOM()').limit(count);

    const rows = await qb.getMany();

    const seen = new Set<number>();
    const picked: GameLyric[] = [];
    for (const lyric of rows) {
      if (seen.has(lyric.id)) {
        continue;
      }
      seen.add(lyric.id);
      picked.push(toGameLyric(lyric));
    }

    if (!picked.length) {
      throw new NotFoundException('No lyrics available for these filters');
    }

    return picked;
  }

  /** Aggregate counts used by the challenges and stats screens. */
  async getLyricStats(): Promise<{
    total: number;
    byGenre: Record<string, number>;
    byDecade: Record<string, number>;
  }> {
    const total = await this.lyricsRepository.count();

    const genreRows: Array<{ genre: string | null; count: string }> =
      await this.lyricsRepository
        .createQueryBuilder('lyric')
        .select('lyric.genre', 'genre')
        .addSelect('COUNT(*)', 'count')
        .groupBy('lyric.genre')
        .getRawMany();

    const decadeRows: Array<{ decade: string | null; count: string }> =
      await this.lyricsRepository
        .createQueryBuilder('lyric')
        .select('lyric.decade', 'decade')
        .addSelect('COUNT(*)', 'count')
        .groupBy('lyric.decade')
        .getRawMany();

    const byGenre: Record<string, number> = {};
    for (const row of genreRows) {
      if (row.genre) {
        byGenre[row.genre] = Number(row.count);
      }
    }

    const byDecade: Record<string, number> = {};
    for (const row of decadeRows) {
      if (row.decade) {
        byDecade[row.decade] = Number(row.count);
      }
    }

    return { total, byGenre, byDecade };
  }

  /** Builds the filtered query used by the random-lyric pickers. */
  private buildLyricQuery(
    options: RandomLyricOptions,
  ): SelectQueryBuilder<Lyrics> {
    const qb = this.lyricsRepository.createQueryBuilder('lyric');

    if (options.category) {
      qb.andWhere('lyric.category = :category', {
        category: options.category,
      });
    }

    if (options.decade) {
      qb.andWhere('lyric.decade = :decade', { decade: options.decade });
    }

    const genre = this.resolveGenre(options);
    if (genre) {
      qb.andWhere('lyric.genre = :genre', { genre });
    }

    if (options.difficulty !== undefined) {
      qb.andWhere('lyric.difficulty = :difficulty', {
        difficulty: options.difficulty,
      });
    }

    if (options.excludeIds?.length) {
      qb.andWhere('lyric.id NOT IN (:...excludeIds)', {
        excludeIds: options.excludeIds,
      });
    }

    return qb;
  }

  /**
   * Builds the filtered query including the player's seen-window exclusion.
   * Shared by the single and batch pickers so both apply identical filters.
   */
  private buildFilteredLyricQuery(
    options: RandomLyricOptions,
  ): SelectQueryBuilder<Lyrics> {
    const qb = this.buildLyricQuery(options);

    if (options.userId) {
      const windowDays = options.seenWindowDays ?? this.seenWindowDays;
      const cutoff = new Date(
        Date.now() - windowDays * 24 * 60 * 60 * 1000,
      );
      qb.andWhere(
        `lyric.id NOT IN (
           SELECT gr.lyric_id FROM game_rounds gr
           WHERE gr.user_id = :seenUserId AND gr.issued_at >= :seenCutoff
         )`,
        { seenUserId: options.userId, seenCutoff: cutoff },
      );
    }

    return qb;
  }

  /** Resolves the genre filter, applying the player's preference if allowed. */
  private resolveGenre(options: RandomLyricOptions): string | undefined {
    if (options.genre) {
      return isGenre(options.genre) ? toGenre(options.genre) : undefined;
    }

    if (options.ignorePreferences || !options.preferredGenre) {
      return undefined;
    }

    return isGenre(options.preferredGenre)
      ? toGenre(options.preferredGenre)
      : undefined;
  }

  /** Picks one random lyric, excluding those the player has seen recently. */
  private async pickRandomLyric(
    options: RandomLyricOptions,
  ): Promise<Lyrics | null> {
    const qb = this.buildFilteredLyricQuery(options);
    qb.orderBy('RANDOM()').limit(1);
    return (await qb.getOne()) ?? null;
  }

  /**
   * Reads the current difficulty of a lyric so it can be frozen on the round
   * at issuance. Falls back to 1 when the lyric cannot be found.
   */
  private async resolveIssuedDifficulty(lyricId: number): Promise<number> {
    const lyric = await this.lyricsRepository.findOne({
      where: { id: lyricId },
      select: ['id', 'difficulty'],
    });
    return lyric?.difficulty ?? 1;
  }

  /**
   * Batch variant of {@link resolveIssuedDifficulty}: loads the difficulties
   * for all requested lyrics in a single query.
   */
  private async resolveIssuedDifficulties(
    lyricIds: number[],
  ): Promise<Map<number, number>> {
    const uniqueIds = [...new Set(lyricIds)];
    const map = new Map<number, number>();

    if (!uniqueIds.length) {
      return map;
    if (options.userId) {
      const windowDays = options.seenWindowDays ?? this.seenWindowDays;
      const cutoff = new Date(
        Date.now() - windowDays * 24 * 60 * 60 * 1000,
      );
      const roundMeta = this.roundRepository.metadata;
      const tableName = roundMeta.tableName;
      const userIdColumn = roundMeta.findColumnWithPropertyName('userId')?.databaseName ?? 'userId';
      const lyricIdColumn = roundMeta.findColumnWithPropertyName('lyricId')?.databaseName ?? 'lyricId';
      const issuedAtColumn = roundMeta.findColumnWithPropertyName('issuedAt')?.databaseName ?? 'issuedAt';

      qb.andWhere(
        `lyric.id NOT IN (
           SELECT gr."${lyricIdColumn}" FROM "${tableName}" gr
           WHERE gr."${userIdColumn}" = :seenUserId AND gr."${issuedAtColumn}" >= :seenCutoff
         )`,
        { seenUserId: options.userId, seenCutoff: cutoff },
      );
    }

    const lyrics = await this.lyricsRepository.find({
      where: { id: In(uniqueIds) },
      select: ['id', 'difficulty'],
    });

    for (const lyric of lyrics) {
      map.set(lyric.id, lyric.difficulty ?? 1);
    }

    return map;
  }

  /**
   * Ensures the player is an active participant of the session, throwing when
   * the session is missing, finished, or the player is not in it.
   */
  async assertActiveParticipant(
    userId: string,
    sessionId: string,
    manager?: EntityManager,
  ): Promise<void> {
    const repo = manager
      ? manager.getRepository(GameSession)
      : this.sessionRepository;

    const session = await repo.findOne({
      where: { id: sessionId },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    if (!ACTIVE_SESSION_STATUSES.includes(session.status)) {
      throw new ConflictException('This session is no longer active');
    }

    const participants = await (manager ?? this.sessionRepository.manager)
      .createQueryBuilder()
      .select('1')
      .from('game_session_players', 'p')
      .where('p.session_id = :sessionId', { sessionId })
      .andWhere('p.user_id = :userId', { userId })
      .getRawOne();

    if (!participants) {
      throw new ConflictException('You are not a participant of this session');
    }
  }

  /** Bumps the session's last-activity timestamp. */
  async touchSession(sessionId: string): Promise<void> {
    await this.sessionRepository.update(
      { id: sessionId },
      { lastActivityAt: new Date() },
    );
  }

  /** Emits the round-started realtime event for an issued round. */
  private emitRoundStarted(round: GameRound): void {
    const payload: RoundStartedPayload = {
      roundId: round.id,
      sessionId: round.sessionId ?? null,
      userId: round.userId,
      issuedAt: round.issuedAt,
      expiresAt: round.expiresAt,
      answerWindowSeconds: round.answerWindowSeconds,
    };
    this.events.emit(RealtimeEvent.ROUND_STARTED, payload);
  }

  /** Emits a realtime event, isolating downstream delivery failures. */
  private safeEmit(event: RealtimeEvent, payload: unknown): void {
    try {
      this.events.emit(event, payload);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `Failed to emit ${event}: ${message}`,
        error instanceof Error ? error.stack : undefined,
      );
    }
  }

  /** Emits the round-ended realtime event for a closed round. */
  private emitRoundEnded(
    round: GameRound,
    outcome: {
      isCorrect: boolean;
      points: number;
      speedBonus: number;
      timedOut: boolean;
      basePoints: number;
      streakBonus: number;
      difficultyMultiplier: number;
      hintPenalty: number;
      grossPoints: number;
      finalPoints: number;
    },
  ): void {
    const payload: RoundEndedPayload = {
      roundId: round.id,
      sessionId: round.sessionId ?? null,
      userId: round.userId,
      lyricId: round.lyricId,
      isCorrect: outcome.isCorrect,
      points: outcome.points,
      speedBonus: outcome.speedBonus,
      timedOut: outcome.timedOut,
      hintsUsed: round.hintsUsed,
      basePoints: outcome.basePoints,
      streakBonus: outcome.streakBonus,
      difficultyMultiplier: outcome.difficultyMultiplier,
      hintPenalty: outcome.hintPenalty,
      grossPoints: outcome.grossPoints,
      finalPoints: outcome.finalPoints,
      closedAt: new Date(),
    };
    this.safeEmit(RealtimeEvent.ROUND_ENDED, payload);
  }
}

/** Counts the words in a title or artist name. */
function countWords(value: string): number {
  return value.trim().split(/\s+/).filter(Boolean).length;
}

/** First letter of a title or artist name, upper-cased. */
function firstLetter(value: string): string {
  return value.trim().charAt(0).toUpperCase();
}

/** Maps a lyric entity onto the public {@link GameLyric} shape. */
function toGameLyric(lyric: Lyrics): GameLyric {
  return {
    id: lyric.id,
    lyricSnippet: lyric.lyricSnippet,
    songTitle: lyric.songTitle,
    artist: lyric.artist,
    category: lyric.category ?? undefined,
    decade: lyric.decade ?? undefined,
    genre: lyric.genre ?? undefined,
  };
}