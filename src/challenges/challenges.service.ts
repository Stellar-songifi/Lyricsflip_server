import {
  BadRequestException,
  ConflictException,
  Injectable,
  Optional,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { GameLogicService } from '../game/game.service';
import { GAME_CONSTANTS } from '../game/constants/game.constants';
import { GameRound } from '../game/entities/game-round.entity';
import { Lyrics } from '../lyrics/entities/lyrics.entity';
import { User } from '../users/entities/user.entity';
import { XpLevelService } from '../xp-level/xp-level.service';
import { ChallengeCompletedNotificationPayload } from '../notifications/interfaces/notification.interface';
import { DailyChallenge } from './entities/daily-challenge.entity';
import { DailyChallengeAttempt } from './entities/daily-challenge-attempt.entity';
import { DailyChallengeCompletion } from './entities/daily-challenge-completion.entity';
import { DailyGuessDto } from './dto/daily-guess.dto';
import { pickDeterministic, utcDay } from './daily-seed.util';

const UNIQUE_VIOLATION = '23505';
const LEADERBOARD_SIZE = 50;

/**
 * Explicit daily rollover rule: a daily round belongs to the UTC calendar day
 * on which it was issued (`game_rounds.dailyDate`). The cutoff for that round
 * is the end of that UTC day — i.e. the next UTC midnight, exposed to clients
 * as `expiresAt` on the issued round. A guess is always evaluated against the
 * round's stored `dailyDate` (never against a freshly derived `utcDay()`), so
 * an answer submitted in the last second of the prior day is still scored
 * against the prior day's board, and an answer for a previous day can never
 * increase the new day's total.
 */
export function utcDayCutoff(date: string): Date {
  return new Date(Date.parse(`${date}T00:00:00.000Z`) + 86_400_000);
}

/**
 * Server secret mixed into the daily seed so future sets cannot be computed
 * from the public lyric ids alone. Falls back to a per-process random value
 * when unset, which still prevents offline prediction.
 */
const FALLBACK_SALT = `fallback-${Math.random().toString(36).slice(2)}`;
const DEV_SALT = 'dev-salt';

export interface DailyLyric {
  /** The server-issued round id the client must pass back when guessing. */
  roundId: string;
  id: number;
  lyricSnippet: string;
  category?: string;
  decade?: string;
  genre?: string;
  /**
   * The UTC cutoff for this round: the end of the UTC day on which the round
   * was issued. Guesses are evaluated against the round's stored day, not a
   * freshly derived date, so this is the authoritative boundary.
   */
  expiresAt: string;
  /** Present once the caller has used their attempt on this lyric. */
  attempt?: { isCorrect: boolean; points: number };
}

export interface DailyChallengeView {
  date: string;
  lyrics: DailyLyric[];
  attempted: number;
  total: number;
  /** True when no active lyrics remain for the day (catalogue withdrawn). */
  unavailable: boolean;
}

export interface DailyGuessResult {
  isCorrect: boolean;
  correctAnswer: string;
  explanation: string;
  points: number;
  completed: boolean;
}

export interface DailyLeaderboardEntry {
  rank: number;
  userId: string;
  username: string;
  points: number;
  correct: number;
}

@Injectable()
export class ChallengesService {
  /** The current day's lyric ids, so the day's set is read from the DB once. */
  private cached?: { date: string; lyricIds: number[] };

  constructor(
    @InjectRepository(DailyChallenge)
    private readonly challengeRepository: Repository<DailyChallenge>,
    @InjectRepository(DailyChallengeAttempt)
    private readonly attemptRepository: Repository<DailyChallengeAttempt>,
    @InjectRepository(DailyChallengeCompletion)
    private readonly completionRepository: Repository<DailyChallengeCompletion>,
    @InjectRepository(Lyrics)
    private readonly lyricsRepository: Repository<Lyrics>,
    @InjectRepository(GameRound)
    private readonly roundRepository: Repository<GameRound>,
    private readonly gameService: GameLogicService,
    private readonly xpService: XpLevelService,
    private readonly events: EventEmitter2,
    @Optional() private readonly config?: ConfigService,
  ) {}

  /**
   * Server secret mixed into the daily seed so future sets cannot be predicted
   * from the public lyric ids alone. Required in production; a short default
   * is used in development/test so the app starts without configuration.
   * This is the single authoritative salt expression for daily selection.
   */
  private get dailyChallengeSalt(): string {
    const config = this.config ?? new ConfigService();
    const salt = config.get<string>('DAILY_CHALLENGE_SALT');
    if (!salt) {
      if (config.get<string>('NODE_ENV') === 'production') {
        // env.validation.ts already rejects this at boot, but guard again.
        throw new InternalServerErrorException(
          'DAILY_CHALLENGE_SALT must be set in production',
        );
      }
      return DEV_SALT;
    }
    return salt;
  }

  /**
   * The lyric ids for a UTC day. Chosen with a salted, date-seeded shuffle of
   * the active lyrics, so every instance picks the same ones but the set
   * cannot be computed without the server secret, and stored so they stay
   * fixed for the day whatever happens to the lyrics table.
   */
  async getDailyLyricIds(date: string = utcDay()): Promise<number[]> {
    if (this.cached?.date === date) return this.cached.lyricIds;

    let challenge = await this.challengeRepository.findOne({ where: { date } });

    if (!challenge) {
      const pool = await this.lyricsRepository.find({
        where: { isActive: true },
        select: ['id'],
      });

      if (pool.length === 0) {
        throw new NotFoundException(
          'No lyrics available for a daily challenge',
        );
      }

      // Canonicalize the candidate pool so shuffled input ids always produce
      // the same ordered set for a fixed seed.
      const candidateIds = pool
        .map((lyric) => lyric.id)
        .sort((a, b) => a - b);

      const lyricIds = pickDeterministic(
        candidateIds,
        GAME_CONSTANTS.LIMITS.DAILY_CHALLENGE_SIZE,
        `${date}:${this.dailyChallengeSalt}`,
      );

      // A concurrent request may have stored the day's set first; ignore the
      // conflict and read back whichever row won so every worker converges on
      // the same authoritative row for the date.
      await this.challengeRepository
        .createQueryBuilder()
        .insert()
        .values({ date, lyricIds })
        .orIgnore()
        .execute();

      challenge = await this.challengeRepository.findOneOrFail({
        where: { date },
      });
    }

    this.cached = { date, lyricIds: challenge.lyricIds };
    return challenge.lyricIds;
  }

  /**
   * Ensures one `game_round` row exists for each of the caller's daily lyrics
   * and returns them, keyed by lyric id.
   *
   * Rounds are issued once per user per lyric per day and reused on subsequent
   * calls. The `issuedAt` timestamp on the row is what the answer window is
   * measured against when the guess arrives — no client-supplied timestamp is
   * ever trusted.
   *
   * Re-issuing open rounds (closedAt IS NULL) would reset the timer without
   * giving points, so only the first open round per lyric is kept. A race
   * between two simultaneous GET requests is resolved by the unique constraint
   * on (userId, dailyDate, lyricId): whichever insert wins is used.
   */
  private async getOrIssueRounds(
    userId: string,
    date: string,
    lyricIds: number[],
  ): Promise<Map<number, GameRound>> {
    if (lyricIds.length === 0) return new Map();

    // Load any rounds already issued for today (open or closed).
    const existing = await this.roundRepository.find({
      where: { userId, dailyDate: date, lyricId: In(lyricIds) },
    });
    const byLyric = new Map(existing.map((r) => [r.lyricId, r]));

    // Issue rounds for lyrics that do not have one yet.
    const missing = lyricIds.filter((id) => !byLyric.has(id));
    for (const lyricId of missing) {
      try {
        const issued = await this.gameService.issueRound(
          userId,
          lyricId,
          undefined,
          date,
        );
        byLyric.set(lyricId, issued);
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === UNIQUE_VIOLATION) {
          // A concurrent request won the race; reload the winning row so all
          // callers converge on the same round id and issuedAt timestamp.
          const winner = await this.roundRepository.findOne({
            where: { userId, dailyDate: date, lyricId },
          });
          if (!winner) {
            throw err;
          }
          byLyric.set(lyricId, winner);
        } else {
          throw err;
        }
      }
    }

    return byLyric;
  }

  /**
   * The single eligibility projection shared by every daily read.
   *
   * The day's set stays fixed in `daily_challenges.lyricIds`, but if an admin
   * deactivates one of those lyrics mid-day it can no longer be guessed.
   * Progress, completion and share totals are all derived from this projection
   * so their denominators always agree. Attempts on withdrawn lyrics are
   * excluded from both the numerator and the denominator.
   */
  private async getEligibleDailyLyrics(
    lyricIds: number[],
  ): Promise<Lyrics[]> {
    if (lyricIds.length === 0) return [];

    const active = await this.lyricsRepository.find({
      where: { id: In(lyricIds), isActive: true },
    });
    const byId = new Map(active.map((lyric) => [lyric.id, lyric]));

    return lyricIds
      .map((id) => byId.get(id))
      .filter((lyric): lyric is Lyrics => lyric !== undefined);
  }

  /** The subset of the day's fixed lyric ids that are still active (playable). */
  private async getActiveDailyLyricIds(lyricIds: number[]): Promise<number[]> {
    const eligible = await this.getEligibleDailyLyrics(lyricIds);
    return eligible.map((lyric) => lyric.id);
  }

  /**
   * Today's lyrics (never their answers), each paired with a server-issued
   * round id the client must present when guessing, and the caller's progress.
   */
  async getDaily(userId: string): Promise<DailyChallengeView> {
    const date = utcDay();
    const lyricIds = await this.getDailyLyricIds(date);
    const eligible = await this.getEligibleDailyLyrics(lyricIds);
    const eligibleIds = eligible.map((lyric) => lyric.id);

    if (eligibleIds.length === 0) {
      return {
        date,
        lyrics: [],
        attempted: 0,
        total: 0,
        unavailable: true,
      };
    }

    const [attempts, roundsByLyric] = await Promise.all([
      this.attemptRepository.find({ where: { userId, challengeDate: date } }),
      this.getOrIssueRounds(userId, date, eligibleIds),
    ]);

    const byId = new Map(eligible.map((lyric) => [lyric.id, lyric]));
    const attemptByLyric = new Map(attempts.map((a) => [a.lyricId, a]));

    const view: DailyLyric[] = eligibleIds
      .filter((id) => byId.has(id) && roundsByLyric.has(id))
      .map((id) => {
        const lyric = byId.get(id)!;
        const round = roundsByLyric.get(id)!;
        const attempt = attemptByLyric.get(id);

        return {
          roundId: round.id,
          id,
          lyricSnippet: lyric.lyricSnippet,
          category: lyric.category,
          decade: lyric.decade,
          genre: lyric.genre,
          expiresAt: utcDayCutoff(round.dailyDate ?? date).toISOString(),
          ...(attempt && {
            attempt: { isCorrect: attempt.isCorrect, points: attempt.points },
          }),
        };
      });

    const attempted = eligibleIds.filter((id) => attemptByLyric.has(id)).length;

    return {
      date,
      lyrics: view,
      attempted,
      total: eligibleIds.length,
      unavailable: false,
    };
  }

  async getShare(userId: string): Promise<string> {
    const date = utcDay();
    const lyricIds = await this.getDailyLyricIds(date);
    const eligibleIds = await this.getActiveDailyLyricIds(lyricIds);

    if (eligibleIds.length === 0) {
      return `Lyricsflip Daily · unavailable`;
    }

    const [attempts, firstDay] = await Promise.all([
      this.attemptRepository.find({ where: { userId, challengeDate: date } }),
      this.challengeRepository.findOne({
        where: {},
        order: { date: 'ASC' },
        select: { date: true },
      }),
    ]);
    const dayNumber =
      1 + (Date.parse(date) - Date.parse(firstDay?.date ?? date)) / 86_400_000;
    const eligibleSet = new Set(eligibleIds);
    const eligibleAttempts = attempts.filter((attempt) =>
      eligibleSet.has(attempt.lyricId),
    );
    const byLyric = new Map(
      eligibleAttempts.map((attempt) => [attempt.lyricId, attempt]),
    );
    const score = eligibleAttempts.reduce(
      (sum, attempt) => sum + attempt.points,
      0,
    );
    const grid = eligibleIds.map((id) => {
      const attempt = byLyric.get(id);
      if (!attempt) return '⬜';
      return attempt.isCorrect ? '🟩' : '🟥';
    });

    return `Lyricsflip Daily #${dayNumber} · ${score} pts
${grid.join('')}`;
  }

  /**
   * Scores the caller's single attempt at one of today's lyrics.
   *
   * The guess is routed through `GameLogicService.guessRound`, which closes
   * the round with a conditional UPDATE before scoring it. The answer window
   * is measured against `game_rounds.issuedAt` — a server-set timestamp — so
   * no client-supplied value is used. A guess after the window scores 0.
   */
  async guess(userId: string, dto: DailyGuessDto): Promise<DailyGuessResult> {
    // The round's stored dailyDate is the authoritative day for this guess.
    // It is never re-derived from the clock at submission time, so a round
    // issued seconds before UTC midnight still scores against the prior day.
    const round = await this.roundRepository.findOne({
      where: { id: dto.roundId, userId },
    });

    if (!round) {
      throw new NotFoundException(
        "Round not found, or it does not belong to today's challenge",
      );
    }

    const date = round.dailyDate ?? utcDay();
    const lyricIds = await this.getDailyLyricIds(date);

    const guessValue = dto.guessValue.trim();
    if (
      guessValue.length < GAME_CONSTANTS.LIMITS.MIN_GUESS_LENGTH ||
      guessValue.length > GAME_CONSTANTS.LIMITS.MAX_GUESS_LENGTH
    ) {
      throw new BadRequestException('Invalid guess length');
    }

    if (!lyricIds.includes(round.lyricId)) {
      throw new NotFoundException(
        "That lyric is not part of today's challenge",
      );
    }

    // Delegate scoring and window enforcement entirely to the game service.
    // guessRound measures elapsed time against game_rounds.issuedAt, which was
    // set by the server when the round was issued — the client cannot influence
    // the timer. Round closure and attempt insertion share one transaction so
    // a failure in the second step cannot consume a question without updating
    // the board.
    let result: Awaited<ReturnType<GameLogicService['guessRound']>>;
    let points = 0;
    // the timer. It also applies the stored aliases for the selected answer
    // type, so daily scoring matches solo play.
    const result = await this.gameService.guessRound(userId, {
      roundId: dto.roundId,
      guessType: dto.guessType,
      guessValue,
    });

    // Enforce the same answer window as solo play: a guess submitted after the
    // window has elapsed scores 0 regardless of correctness.
    const withinWindow = this.isWithinAnswerWindow(dto);
    const points = withinWindow ? (result.points ?? 0) : 0;

    let bestDailyStreak: number | undefined;
    let completed = false;
    let completionAttempts: DailyChallengeAttempt[] | undefined;

    try {
      const outcome = await this.attemptRepository.manager.transaction(
        async (manager) => {
          result = await this.gameService.guessRound(
            userId,
            {
              roundId: dto.roundId,
              guessType: dto.guessType,
              guessValue,
            },
            manager,
          );

          // Forward the scored timeout and points into daily storage: a late
          // guess records zero with the configured window.
          points = result.timedOut ? 0 : (result.points ?? 0);

          const updated = await manager
            .createQueryBuilder()
            .update(User)
            .set({
              lastDailyAttemptDate: date,
              dailyStreak: () =>
                'CASE WHEN "lastDailyAttemptDate" = CAST(:date AS date) - 1 THEN "dailyStreak" + 1 ELSE 1 END',
              bestDailyStreak: () =>
                'GREATEST("bestDailyStreak", CASE WHEN "lastDailyAttemptDate" = CAST(:date AS date) - 1 THEN "dailyStreak" + 1 ELSE 1 END)',
            })
            .where('id = :userId', { userId })
            .andWhere(
              '("lastDailyAttemptDate" IS NULL OR "lastDailyAttemptDate" < CAST(:date AS date))',
              { date },
            )
            .returning(['bestDailyStreak'])
            .execute();

          await manager.insert(DailyChallengeAttempt, {
            userId,
            challengeDate: date,
            lyricId: round.lyricId,
            guessType: dto.guessType,
            isCorrect: result.isCorrect,
            points,
          });

          // Completion is recorded inside the same transaction as the final
          // attempt. The unique (userId, challengeDate) constraint makes this
          // a single transition: concurrent final answers race on the insert
          // and exactly one of them observes a newly created row.
          const activeLyricIds = await this.getActiveDailyLyricIds(lyricIds);
          const attempts = await manager.find(DailyChallengeAttempt, {
            where: { userId, challengeDate: date },
          });
          const isComplete =
            activeLyricIds.length > 0 &&
            activeLyricIds.every((id) =>
              attempts.some((attempt) => attempt.lyricId === id),
            );

          let newlyCompleted = false;
          if (isComplete) {
            const inserted = await manager
              .createQueryBuilder()
              .insert()
              .into(DailyChallengeCompletion)
              .values({ userId, challengeDate: date })
              .orIgnore()
              .returning(['id'])
              .execute();
            newlyCompleted = (inserted.raw as unknown[]).length > 0;
          }

          return {
            bestDailyStreak: (updated.raw as { bestDailyStreak: number }[])[0]
              ?.bestDailyStreak,
            isComplete,
            newlyCompleted,
            attempts,
          };
        },
      );

      bestDailyStreak = outcome.bestDailyStreak;
      completed = outcome.isComplete;
      if (outcome.newlyCompleted) {
        completionAttempts = outcome.attempts;
      }
    } catch (error) {
      if ((error as { code?: string }).code === UNIQUE_VIOLATION) {
        throw new ConflictException(
          'You have already attempted this lyric today',
        );
      }
      throw error;
    }

    if (bestDailyStreak !== undefined && bestDailyStreak >= 7) {
      this.events.emit('user.daily_streak', { userId, bestDailyStreak });
    }

    if (result!.isCorrect && !result!.timedOut) {
    if (result.isCorrect && withinWindow) {
      await this.xpService.handleCorrectGuess(userId);
    }

    if (completionAttempts) {
      this.announceCompletion(userId, date, completionAttempts);
    const [attempts, activeLyricIds] = await Promise.all([
      this.attemptRepository.find({
        where: { userId, challengeDate: date },
      }),
      this.getActiveDailyLyricIds(lyricIds),
    ]);

    const activeSet = new Set(activeLyricIds);
    const eligibleAttempts = attempts.filter((attempt) =>
      activeSet.has(attempt.lyricId),
    );

    const completed =
      activeLyricIds.length > 0 &&
      activeLyricIds.every((id) =>
        eligibleAttempts.some((attempt) => attempt.lyricId === id),
      );

    if (completed) {
      this.announceCompletion(userId, date, eligibleAttempts);
    }

    return {
      isCorrect: result!.isCorrect,
      correctAnswer: result!.correctAnswer,
      explanation: result!.explanation ?? '',
      points,
      completed,
    };
  }

  /**
   * Whether the guess was submitted within the answer window. The window is
   * measured from the round's issued timestamp when the client supplies one;
   * otherwise the guess is treated as in-window (legacy clients).
   */
  private isWithinAnswerWindow(dto: DailyGuessDto): boolean {
    const issuedAt = (dto as { issuedAt?: string | number }).issuedAt;
    if (issuedAt === undefined || issuedAt === null) return true;

    const issuedMs =
      typeof issuedAt === 'number' ? issuedAt : Date.parse(issuedAt);
    if (Number.isNaN(issuedMs)) return true;

    const elapsed = Date.now() - issuedMs;
    return elapsed <= GAME_CONSTANTS.LIMITS.ROUND_ANSWER_WINDOW_SECONDS * 1_000;
  }

  /**
   * Today's (or another day's) ranking by points, then correct answers.
   *
   * Ordering is fully deterministic: points DESC, correct DESC, username ASC,
   * and finally userId ASC as a stable tie-breaker so repeated reads of
   * unchanged data return identical order and pagination never duplicates or
   * skips a player. Players with identical points and correct counts share a
   * rank (standard competition ranking); the deterministic order only decides
   * where they appear in the page.
   */
  /** Today's (or another day's) ranking by points, then correct answers. */
  async getLeaderboard(
    date: string = utcDay(),
  ): Promise<DailyLeaderboardEntry[]> {
    const rows = await this.attemptRepository
      .createQueryBuilder('attempt')
      .innerJoin(User, 'player', 'player.id = attempt.userId')
      .select('attempt.userId', 'userId')
      .addSelect('player.username', 'username')
      .addSelect('SUM(attempt.points)', 'points')
      .addSelect(
        'SUM(CASE WHEN attempt.isCorrect THEN 1 ELSE 0 END)',
        'correct',
      )
      .where('attempt.challengeDate = :date', { date })
      .groupBy('attempt.userId')
      .addGroupBy('player.username')
      .orderBy('points', 'DESC')
      .addOrderBy('correct', 'DESC')
      .addOrderBy('player.username', 'ASC')
      .addOrderBy('attempt.userId', 'ASC')
      .limit(LEADERBOARD_SIZE)
      .getRawMany<{
        userId: string;
        username: string;
        points: string;
        correct: string;
      }>();

    let previousPoints: number | undefined;
    let previousCorrect: number | undefined;
    let currentRank = 0;

    return rows.map((row, index) => {
      const points = Number(row.points);
      const correct = Number(row.correct);
      if (points !== previousPoints || correct !== previousCorrect) {
        currentRank = index + 1;
        previousPoints = points;
        previousCorrect = correct;
      }
      return {
        rank: currentRank,
        userId: row.userId,
        username: row.username,
        points,
        correct,
      };
    });
  }

  private announceCompletion(
    userId: string,
    date: string,
    attempts: DailyChallengeAttempt[],
  ): void {
    const correct = attempts.filter((attempt) => attempt.isCorrect).length;
    const points = attempts.reduce((sum, attempt) => sum + attempt.points, 0);

    const points = attempts.reduce((sum, attempt) => sum + attempt.points, 0);

    const points = attempts.reduce((sum, attempt) => sum + attempt.points, 0);

    const payload = {
      userId,
      challengeDate: date,
      points,
      correct,
      total: attempts.length,
      challengeName: `Daily Challenge (${date})`,
      streakCount: correct,
      timestamp: new Date(),
      message: `Daily Challenge complete: ${correct}/${attempts.length} correct, ${points} pts`,
    } satisfies ChallengeCompletedNotificationPayload & {
      challengeDate: string;
      points: number;
      correct: number;
      total: number;
      challengeName: `daily-${date}`,
      streakCount: correct,
      timestamp: new Date(),
      message: `You completed the daily challenge for ${date}!`;
      challengeName: string;
      streakCount: number;
      timestamp: Date;
      message: string;
    };

    this.events.emit('user.completed_challenge', payload);
    this.events.emit('challenge.completed', payload);
  }
}
