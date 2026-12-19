import {
  arePlayersBlocked,
  assertPlayersCanInteract,
} from '../moderation/player-blocks';
import { RealtimeEvent } from '../realtime/realtime.events';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Cron } from '@nestjs/schedule';
import { DataSource, EntityManager } from 'typeorm';
import {
  GameCategory,
  GameMode,
  GameSession,
  GameSessionStatus,
} from '../game-sessions/entities/game-session.entity';
import { matchGuess } from '../game/guess-matcher';
import { createHash } from 'node:crypto';
import { Lyrics } from '../lyrics/entities/lyrics.entity';
import { Genre } from '../lyrics/entities/genre.enum';
import { lockPlayerPair } from '../social/player-pair';

const MATCH_WINDOW_MS = 60_000;

/**
 * R4-069: how long a ready match waits for an active lyric before it is
 * voided. While waiting the bracket shows `waitingForContentSince`; once the
 * wait runs out the match finishes with no winner and finishReason
 * `no_content` (the documented terminal state), so the scheduler stops
 * revisiting it and the bracket can still complete.
 */
export const CONTENT_WAIT_MS = 10 * 60_000;

/**
 * R4-070: kept for compatibility. Since R4-074 the pending marker is
 * persisted and retried every tick until delivery succeeds.
 */
export const MAX_NOTIFY_ATTEMPTS = 5;

/**
 * R4-071: the scheduler only loads tournaments whose next actionable time
 * (`nextActionAt`, or `startsAt` before the first run) has passed, in pages
 * of SCHEDULER_BATCH_SIZE ordered by (that time, id), at most
 * SCHEDULER_MAX_PAGES pages per tick. Each processed tournament moves its
 * time forward, and a failing one is pushed back by SCHEDULER_FAILURE_BACKOFF,
 * so a backlog drains in order without starving later ids.
 */
export const SCHEDULER_BATCH_SIZE = 50;
export const SCHEDULER_MAX_PAGES = 4;
export const SCHEDULER_FAILURE_BACKOFF_SECONDS = 60;
/** How often a match waiting for content is rechecked (R4-069 / R4-071). */
export const CONTENT_RECHECK_SECONDS = 30;

/**
 * R4-075: why a match finished. Null players alone can't tell a bye from a
 * void match, so the reason is stored and shown in the bracket.
 */
export type FinishReason =
  /** One slot was empty (power-of-two padding); the other player advanced automatically. */
  | 'bye'
  /** Both slots were empty; nobody advances. */
  | 'empty'
  /** Played out; the winner had more points, or the same points sooner. */
  | 'played'
  /** The deadline passed with no submission from either player; no winner. */
  | 'no_submissions'
  /** The players block each other; the pairing is void. */
  | 'blocked'
  /** One or both players' accounts are no longer active. */
  | 'withdrawn'
  /** No lyric became available within CONTENT_WAIT_MS; no winner. */
  | 'no_content';

/**
 * R4-072: how a played match was decided, shown in the bracket.
 * - `points`: more points.
 * - `earlier_answer`: equal points, the earlier submission wins.
 * - `exact_tie`: equal points in the same millisecond (or neither scored a
 *   time). Published rule: the player whose SHA-256 of
 *   `${matchId}:${userId}` is lower wins. That is fixed per match and
 *   player, so retries always agree, and it doesn't favour either bracket
 *   slot or seed.
 */
export type DecidedBy = 'points' | 'earlier_answer' | 'exact_tie';

export function exactTieWinner(
  matchId: string,
  firstId: string,
  secondId: string,
): string {
  const draw = (userId: string) =>
    createHash('sha256').update(`${matchId}:${userId}`).digest('hex');
  return draw(firstId) <= draw(secondId) ? firstId : secondId;
}

/**
 * R4-075: decide the outcome of a match whose deadline passed or whose
 * players both submitted. Pure so the rules can be tested without a DB.
 */
export function decidePlayedMatch(match: {
  id?: string;
  firstId: string | null;
  secondId: string | null;
  firstPoints: number | null;
  secondPoints: number | null;
  firstAt: Date | null;
  secondAt: Date | null;
}): { winnerId: string | null; reason: FinishReason; decidedBy?: DecidedBy } {
  if (!match.firstAt && !match.secondAt) {
    return { winnerId: null, reason: 'no_submissions' };
  }
  const first = match.firstPoints ?? 0;
  const second = match.secondPoints ?? 0;
  if (first !== second) {
    return {
      winnerId: first > second ? match.firstId : match.secondId,
      reason: 'played',
      decidedBy: 'points',
    };
  }
  const firstTime = match.firstAt ? new Date(match.firstAt).getTime() : Infinity;
  const secondTime = match.secondAt ? new Date(match.secondAt).getTime() : Infinity;
  if (firstTime !== secondTime) {
    return {
      winnerId: firstTime < secondTime ? match.firstId : match.secondId,
      reason: 'played',
      decidedBy: 'earlier_answer',
    };
  }
  const winnerId =
    match.firstId && match.secondId
      ? exactTieWinner(match.id ?? '', match.firstId, match.secondId)
      : (match.firstId ?? match.secondId);
  return { winnerId, reason: 'played', decidedBy: 'exact_tie' };
}

/**
 * R4-073: the session category for a tournament lyric. The lyric's genre
 * maps directly where the catalogue has one; for "Other" the free-text
 * lyric category is used when it names a game category ("Rock",
 * "90s R&B"); anything else falls back to Pop, the default catalogue.
 */
const GENRE_TO_CATEGORY: Record<string, GameCategory> = {
  [Genre.Afrobeats]: GameCategory.AFROBEATS,
  [Genre.HipHop]: GameCategory.HIP_HOP,
  [Genre.Pop]: GameCategory.POP,
};
export const FALLBACK_SESSION_CATEGORY = GameCategory.POP;

export function sessionCategoryForLyric(lyric: {
  genre?: string | null;
  category?: string | null;
}): GameCategory {
  const mapped = lyric.genre ? GENRE_TO_CATEGORY[lyric.genre] : undefined;
  if (mapped) return mapped;
  const needle = lyric.category?.trim().toLowerCase();
  const byCategory = Object.values(GameCategory).find(
    (c) => c.toLowerCase() === needle,
  );
  return byCategory ?? FALLBACK_SESSION_CATEGORY;
}

/** R4-075: outcome when at least one slot is empty. */
export function decideUnpairedMatch(match: {
  firstId: string | null;
  secondId: string | null;
}): { winnerId: string | null; reason: FinishReason } {
  const winnerId = match.firstId ?? match.secondId;
  return { winnerId, reason: winnerId ? 'bye' : 'empty' };
}

export interface Tournament {
  id: string;
  name: string;
  format: string;
  maxPlayers: number;
  startsAt: Date;
  status: 'registration' | 'running' | 'completed' | 'cancelled';
  winnerId: string | null;
  bracketRevision?: number;
  notifiedRevision?: number;
  nextActionAt?: Date | null;
}

interface Match {
  id: string;
  round: number;
  slot: number;
  firstId: string | null;
  secondId: string | null;
  winnerId: string | null;
  sessionId: string | null;
  lyricId: number | null;
  deadline: Date | null;
  firstPoints: number | null;
  secondPoints: number | null;
  firstAt: Date | null;
  secondAt: Date | null;
  finishedAt: Date | null;
  finishReason: FinishReason | null;
  waitingForContentSince: Date | null;
  decidedBy: DecidedBy | null;
}

@Injectable()
export class TournamentsService {
  private readonly logger = new Logger(TournamentsService.name);


  constructor(
    private readonly db: DataSource,
    private readonly events: EventEmitter2,
  ) {}

  async create(
    name: string,
    maxPlayers: number,
    startsAt: Date,
  ): Promise<Tournament> {
    if (startsAt <= new Date())
      throw new BadRequestException('Start time must be in the future');
    const [row] = await this.db.query<Tournament[]>(
      'INSERT INTO tournaments (name, "maxPlayers", "startsAt") VALUES ($1, $2, $3) RETURNING *',
      [name, maxPlayers, startsAt],
    );
    return row;
  }

  async register(id: string, userId: string): Promise<void> {
    await this.db.transaction(async (manager) => {
      const tournament = await this.load(manager, id, true);
      if (
        tournament.status !== 'registration' ||
        tournament.startsAt <= new Date()
      ) {
        throw new ConflictException('Registration is closed');
      }
      const entries = await this.entries(manager, id);
      if (entries.some((entry) => entry.userId === userId)) return;
      if (entries.length >= tournament.maxPlayers)
        throw new ConflictException('Tournament is full');
      await manager.query(
        'INSERT INTO tournament_entries ("tournamentId", "userId", seed) VALUES ($1, $2, $3)',
        [id, userId, entries.length + 1],
      );
    });
  }

  async bracket(id: string) {
    const tournament = await this.load(this.db.manager, id);
    const matches = await this.matches(this.db.manager, id);
    // R4-073: report each match's category from its game session row, so the
    // bracket and session statistics read the same value.
    const sessionIds = matches.map((m) => m.sessionId).filter(Boolean);
    const categories = new Map<string, string>(
      sessionIds.length
        ? (
            await this.db.query<Array<{ id: string; category: string }>>(
              'SELECT id, category FROM game_sessions WHERE id = ANY($1)',
              [sessionIds],
            )
          ).map((row) => [row.id, row.category])
        : [],
    );
    return {
      ...tournament,
      // R4-074: clients compare this to the revision in bracket_updated
      // events and refetch when they are behind.
      revision: Number(tournament.bracketRevision ?? 0),
      matches: matches.map((match) => ({
        id: match.id,
        round: match.round,
        slot: match.slot,
        firstId: match.firstId,
        secondId: match.secondId,
        sessionId: match.sessionId,
        deadline: match.deadline,
        finishedAt: match.finishedAt,
        winnerId: match.winnerId,
        // R4-075 / R4-069: explain progression and content waits.
        finishReason: match.finishReason ?? null,
        // R4-072: points / earlier_answer / exact_tie for played matches.
        decidedBy: match.decidedBy ?? null,
        category: match.sessionId
          ? (categories.get(match.sessionId) ?? null)
          : null,
        status: match.finishedAt
          ? 'finished'
          : match.waitingForContentSince
            ? 'waiting_for_content'
            : match.deadline
              ? 'open'
              : 'pending',
        waitingForContentSince: match.waitingForContentSince ?? null,
        ...(match.finishedAt && {
          firstPoints: match.firstPoints ?? 0,
          secondPoints: match.secondPoints ?? 0,
        }),
      })),
    };
  }

  async question(id: string, matchId: string, userId: string) {
    const match = await this.activeMatch(this.db.manager, id, matchId, userId);
    const lyric = await this.db
      .getRepository(Lyrics)
      .findOneByOrFail({ id: match.lyricId! });
    return { lyricSnippet: lyric.lyricSnippet, deadline: match.deadline };
  }

  async guess(
    id: string,
    matchId: string,
    userId: string,
    guess: string,
  ): Promise<void> {
    const receivedAt = new Date();
    await this.db.transaction(async (manager) => {
      const tournament = await this.load(manager, id, true);
      const match = await this.activeMatch(
        manager,
        id,
        matchId,
        userId,
        receivedAt,
      );
      const lyric = await manager
        .getRepository(Lyrics)
        .findOneByOrFail({ id: match.lyricId! });
      const first = match.firstId === userId;
      if (first ? match.firstAt : match.secondAt)
        throw new ConflictException('Guess already submitted');
      const result = matchGuess(guess, lyric.songTitle, lyric.titleAliases);
      if (first) {
        await manager.query(
          'UPDATE tournament_matches SET "firstPoints" = $2, "firstAt" = $3 WHERE id = $1',
          [matchId, result.points, receivedAt],
        );
      } else {
        await manager.query(
          'UPDATE tournament_matches SET "secondPoints" = $2, "secondAt" = $3 WHERE id = $1',
          [matchId, result.points, receivedAt],
        );
      }
      await this.advance(manager, tournament);
      await this.bumpRevision(manager, id);
      await this.scheduleNext(manager, id);
    });
    await this.notifySafely(id);
  }

  @Cron('*/5 * * * * *', { waitForCompletion: true })
  async processDue(): Promise<void> {
    // R4-070 / R4-074: retry notifications that failed after an earlier
    // commit. The pending marker is persisted (notifiedRevision behind
    // bracketRevision), so it survives a restart. This only re-emits the
    // latest revision; it never re-runs seeding, advancing or guesses.
    const pending = await this.db.query<Array<{ id: string }>>(
      `SELECT id FROM tournaments WHERE "notifiedRevision" < "bracketRevision"
       ORDER BY id LIMIT 100`,
    );
    for (const { id } of pending) {
      await this.notifySafely(id);
    }

    // R4-071: page through due ids only, via the indexed due time.
    let after: { at: string; id: string } | null = null;
    for (let page = 0; page < SCHEDULER_MAX_PAGES; page++) {
      const due: Array<{ id: string; at: string }> = await this.db.query(
        `SELECT id, COALESCE("nextActionAt", "startsAt")::text AS at
         FROM tournaments
         WHERE status IN ('registration', 'running')
           AND COALESCE("nextActionAt", "startsAt") <= now()
           AND ($1::timestamptz IS NULL
                OR (COALESCE("nextActionAt", "startsAt"), id) > ($1::timestamptz, $2::uuid))
         ORDER BY COALESCE("nextActionAt", "startsAt"), id
         LIMIT $3`,
        [after?.at ?? null, after?.id ?? null, SCHEDULER_BATCH_SIZE],
      );
      for (const { id } of due) {
        // R4-070: one bracket's failure must not stop the others advancing.
        let changed = false;
        try {
          changed = await this.processOne(id);
        } catch (err) {
          this.logger.error(
            `Tournament ${id}: scheduler step failed, continuing with the next one: ${(err as Error).message}`,
            (err as Error).stack,
          );
          await this.backOff(id);
          continue;
        }
        if (changed) await this.notifySafely(id);
      }
      if (due.length < SCHEDULER_BATCH_SIZE) break;
      const last = due[due.length - 1];
      after = { at: last.at, id: last.id };
    }
  }

  /** R4-071: push a failing tournament back so it can't hog every batch. */
  private async backOff(id: string): Promise<void> {
    try {
      await this.db.query(
        `UPDATE tournaments SET "nextActionAt" = now() + make_interval(secs => $2)
         WHERE id = $1`,
        [id, SCHEDULER_FAILURE_BACKOFF_SECONDS],
      );
    } catch (err) {
      this.logger.warn(`Tournament ${id}: could not back off: ${(err as Error).message}`);
    }
  }

  /**
   * R4-071: derive the next time this tournament needs the scheduler: the
   * earliest open-match deadline, or a short recheck while a match waits for
   * content. Future matches are skipped until then. Finished tournaments
   * get NULL and drop out of the due index.
   */
  private async scheduleNext(manager: EntityManager, id: string): Promise<void> {
    await manager.query(
      `UPDATE tournaments t SET "nextActionAt" = CASE
         WHEN t.status IN ('registration', 'running') THEN COALESCE(
           (SELECT LEAST(
              MIN(m.deadline) FILTER (WHERE m."finishedAt" IS NULL AND m.deadline IS NOT NULL),
              MIN(now() + make_interval(secs => $2))
                FILTER (WHERE m."finishedAt" IS NULL AND m."waitingForContentSince" IS NOT NULL))
            FROM tournament_matches m WHERE m."tournamentId" = t.id),
           now() + make_interval(secs => $3))
         ELSE NULL END
       WHERE t.id = $1`,
      [id, CONTENT_RECHECK_SECONDS, SCHEDULER_FAILURE_BACKOFF_SECONDS],
    );
  }

  /** Seed or advance one tournament in its own transaction. */
  private processOne(id: string): Promise<boolean> {
    return this.db.transaction(async (manager) => {
      const tournament = await this.load(manager, id, true);
      let changed = false;
      if (tournament.status === 'registration') {
        if (await this.seed(manager, tournament)) {
          await this.advance(manager, tournament);
        }
        changed = true;
      } else if (tournament.status === 'running') {
        changed = await this.advance(manager, tournament);
      }
      if (changed) await this.bumpRevision(manager, id);
      await this.scheduleNext(manager, id);
      return changed;
    });
  }

  /** R4-074: new bracket revision, committed with the change it describes. */
  private async bumpRevision(manager: EntityManager, id: string): Promise<void> {
    await manager.query(
      'UPDATE tournaments SET "bracketRevision" = "bracketRevision" + 1 WHERE id = $1',
      [id],
    );
  }

  /**
   * Emit the bracket update. A failure is logged, not thrown: the bracket
   * change has committed and stays readable, and the persisted marker
   * (notifiedRevision < bracketRevision) makes the next tick retry with the
   * then-latest revision (R4-074).
   */
  private async notifySafely(id: string): Promise<void> {
    try {
      await this.notify(id);
    } catch (err) {
      this.logger.warn(
        `Tournament ${id}: bracket notification failed, will retry next tick: ${(err as Error).message}`,
      );
    }
  }

  private async seed(
    manager: EntityManager,
    tournament: Tournament,
  ): Promise<boolean> {
    const entries = await this.entries(manager, tournament.id);
    if (entries.length < 2) {
      tournament.status = 'cancelled';
      await manager.query(
        "UPDATE tournaments SET status = 'cancelled' WHERE id = $1",
        [tournament.id],
      );
      return false;
    }
    const size = 2 ** Math.ceil(Math.log2(entries.length));
    let seeds = [1, 2];
    for (let count = 4; count <= size; count *= 2) {
      seeds = seeds.flatMap((seed) => [seed, count + 1 - seed]);
    }
    for (let count = size / 2, round = 1; count >= 1; count /= 2, round++) {
      for (let slot = 0; slot < count; slot++) {
        await manager.query(
          `INSERT INTO tournament_matches ("tournamentId", round, slot, "firstId", "secondId")
           VALUES ($1, $2, $3, $4, $5)`,
          [
            tournament.id,
            round,
            slot,
            round === 1 ? (entries[seeds[2 * slot] - 1]?.userId ?? null) : null,
            round === 1
              ? (entries[seeds[2 * slot + 1] - 1]?.userId ?? null)
              : null,
          ],
        );
      }
    }
    await manager.query(
      "UPDATE tournaments SET status = 'running' WHERE id = $1",
      [tournament.id],
    );
    tournament.status = 'running';
    return true;
  }

  private async advance(
    manager: EntityManager,
    tournament: Tournament,
  ): Promise<boolean> {
    const matches = await this.matches(manager, tournament.id);
    const rounds = new Map(
      matches.map((match) => [`${match.round}:${match.slot}`, match]),
    );
    let changed = false;
    for (const match of matches) {
      if (match.finishedAt) continue;
      if (match.round > 1) {
        const first = rounds.get(`${match.round - 1}:${2 * match.slot}`);
        const second = rounds.get(`${match.round - 1}:${2 * match.slot + 1}`);
        if (!first?.finishedAt || !second?.finishedAt) continue;
        match.firstId = first.winnerId;
        match.secondId = second.winnerId;
      }

      if (!match.firstId || !match.secondId) {
        const outcome = decideUnpairedMatch(match);
        await this.finish(manager, match, outcome.winnerId, outcome.reason);
      } else {
        await lockPlayerPair(manager, match.firstId, match.secondId);
        const blocked = await arePlayersBlocked(
          manager,
          match.firstId,
          match.secondId,
        );
        const active = await manager.query<Array<{ id: string }>>(
          'SELECT id FROM users WHERE id IN ($1, $2) AND "isActive"',
          [match.firstId, match.secondId],
        );
        if (blocked || active.length < 2) {
          // A block voids the pairing. Neither player advances because of a block.
          await this.finish(
            manager,
            match,
            blocked ? null : (active[0]?.id ?? null),
            blocked ? 'blocked' : 'withdrawn',
          );
        } else if (!match.deadline) {
          const opened = await this.openMatch(manager, tournament.id, match);
          if (opened === 'opened') {
            changed = true;
            continue;
          }
          if (opened === 'waiting') continue;
          // 'timed_out': fall through and record the voided match.
          await this.finish(manager, match, null, 'no_content');
        } else if (
          (match.firstAt && match.secondAt) ||
          match.deadline <= new Date()
        ) {
          const outcome = decidePlayedMatch(match);
          await this.finish(
            manager,
            match,
            outcome.winnerId,
            outcome.reason,
            outcome.decidedBy,
          );
        } else {
          continue;
        }
      }

      changed = true;
      if (match === matches.at(-1)) {
        await manager.query(
          'UPDATE tournaments SET status = \'completed\', "winnerId" = $2 WHERE id = $1',
          [tournament.id, match.winnerId],
        );
      }
    }
    return changed;
  }

  /**
   * Open a ready match with a lyric. Returns 'waiting' while no lyric is
   * available and the content wait hasn't run out (R4-069), 'timed_out'
   * once it has, and 'opened' on success. Restoring content during the wait
   * opens the match exactly once on the next tick.
   */
  private async openMatch(
    manager: EntityManager,
    tournamentId: string,
    match: Match,
    now = new Date(),
  ): Promise<'opened' | 'waiting' | 'timed_out'> {
    const lyric = await manager
      .getRepository(Lyrics)
      .createQueryBuilder('lyric')
      .where('lyric.isActive = true')
      .addSelect(
        `CASE WHEN lyric.id IN (
         SELECT "lyricId" FROM tournament_matches WHERE "tournamentId" = :tournamentId
       ) THEN 1 ELSE 0 END`,
        'previously_used',
      )
      .setParameter('tournamentId', tournamentId)
      .orderBy('previously_used', 'ASC')
      .addOrderBy('random()')
      .limit(1)
      .getOne();
    if (!lyric) {
      if (!match.waitingForContentSince) {
        match.waitingForContentSince = now;
        await manager.query(
          'UPDATE tournament_matches SET "waitingForContentSince" = $2 WHERE id = $1',
          [match.id, now],
        );
        this.logger.warn(
          `Tournament ${tournamentId}: no active lyric for match ${match.id}; waiting up to ${CONTENT_WAIT_MS / 60_000} min`,
        );
        return 'waiting';
      }
      return contentWaitExpired(match.waitingForContentSince, now) ? 'timed_out' : 'waiting';
    }

    const sessions = manager.getRepository(GameSession);
    const session = await sessions.save(
      sessions.create({
        player: { id: match.firstId! },
        playerTwoId: match.secondId!,
        mode: GameMode.MULTIPLAYER,
        category: sessionCategoryForLyric(lyric),
        status: GameSessionStatus.IN_PROGRESS,
      }),
    );
    await manager.query(
      `UPDATE tournament_matches SET "firstId" = $2, "secondId" = $3,
       "sessionId" = $4, "lyricId" = $5, "deadline" = $6,
       "waitingForContentSince" = NULL WHERE id = $1`,
      [
        match.id,
        match.firstId,
        match.secondId,
        session.id,
        lyric.id,
        new Date(Date.now() + MATCH_WINDOW_MS),
      ],
    );
    match.waitingForContentSince = null;
    return 'opened';
  }

  private async finish(
    manager: EntityManager,
    match: Match,
    winnerId: string | null,
    reason: FinishReason,
    decidedBy: DecidedBy | null = null,
  ): Promise<void> {
    match.winnerId = winnerId;
    match.finishedAt = new Date();
    match.finishReason = reason;
    match.decidedBy = decidedBy;
    await manager.query(
      `UPDATE tournament_matches SET "firstId" = $2, "secondId" = $3,
       "winnerId" = $4, "finishedAt" = $5, "finishReason" = $6,
       "decidedBy" = $7 WHERE id = $1`,
      [match.id, match.firstId, match.secondId, winnerId, match.finishedAt, reason, decidedBy],
    );
    if (!match.sessionId) return;
    const sessions = manager.getRepository(GameSession);
    const session = await sessions.findOneBy({ id: match.sessionId });
    if (session)
      await sessions.save(
        Object.assign(session, {
          score: match.firstPoints ?? 0,
          playerTwoScore: match.secondPoints ?? 0,
          winnerId,
          completedAt: match.finishedAt,
          status: winnerId
            ? GameSessionStatus.COMPLETED
            : GameSessionStatus.ABANDONED,
        }),
      );
  }

  private async load(
    manager: EntityManager,
    id: string,
    lock = false,
  ): Promise<Tournament> {
    const [row] = await manager.query<Tournament[]>(
      lock
        ? 'SELECT * FROM tournaments WHERE id = $1 FOR UPDATE'
        : 'SELECT * FROM tournaments WHERE id = $1',
      [id],
    );
    if (!row) throw new NotFoundException('Tournament not found');
    return row;
  }

  private entries(
    manager: EntityManager,
    id: string,
  ): Promise<Array<{ userId: string }>> {
    return manager.query(
      'SELECT "userId" FROM tournament_entries WHERE "tournamentId" = $1 ORDER BY seed',
      [id],
    );
  }

  private matches(manager: EntityManager, id: string): Promise<Match[]> {
    return manager.query(
      'SELECT * FROM tournament_matches WHERE "tournamentId" = $1 ORDER BY round, slot',
      [id],
    );
  }

  private async activeMatch(
    manager: EntityManager,
    id: string,
    matchId: string,
    userId: string,
    at = new Date(),
  ): Promise<Match> {
    const [match] = await manager.query<Match[]>(
      `SELECT * FROM tournament_matches WHERE "tournamentId" = $1 AND id = $2
       AND $3 IN ("firstId", "secondId")`,
      [id, matchId, userId],
    );
    if (!match) throw new NotFoundException('Match not found');
    if (match.firstId && match.secondId) {
      await assertPlayersCanInteract(manager, match.firstId, match.secondId);
    }
    if (!match.deadline || at >= match.deadline || match.finishedAt)
      throw new ConflictException('Match is closed');
    return match;
  }

  private async notify(id: string): Promise<void> {
    const entries = await this.entries(this.db.manager, id);
    const [{ revision }] = await this.db.query<Array<{ revision: number }>>(
      'SELECT "bracketRevision" AS revision FROM tournaments WHERE id = $1',
      [id],
    );
    // R4-074: the stable revision lets clients drop stale or duplicate
    // events and refetch the bracket when they're behind.
    this.events.emit(RealtimeEvent.TOURNAMENT_BRACKET_UPDATED, {
      tournamentId: id,
      revision: Number(revision),
      players: entries.map((entry) => entry.userId),
    });
    await this.db.query(
      `UPDATE tournaments SET "notifiedRevision" = GREATEST("notifiedRevision", $2)
       WHERE id = $1`,
      [id, revision],
    );
  }
}

/** R4-069: whether a content wait that started at `since` has run out. */
export function contentWaitExpired(since: Date, now: Date = new Date()): boolean {
  return now.getTime() - new Date(since).getTime() >= CONTENT_WAIT_MS;
}
