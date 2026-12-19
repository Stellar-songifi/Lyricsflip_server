import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Cron, CronExpression } from '@nestjs/schedule';
import { DataSource, EntityManager } from 'typeorm';
import {
  GameCategory,
  GameMode,
  GameSession,
  GameSessionStatus,
} from '../game-sessions/entities/game-session.entity';
import {
  arePlayersBlocked,
  assertPlayersCanInteract,
} from '../moderation/player-blocks';
import { RealtimeEvent } from '../realtime/realtime.events';
import { lockPlayerPair, orderedPlayers } from './player-pair';

/**
 * How long a quick-match entry waits for an opponent (R4-067). Entries older
 * than this are purged by purgeExpiredQueue every 30 seconds, so a lone entry
 * is gone at most QUICK_MATCH_TTL_SECONDS + 30s after it joined, whether or
 * not anyone else joins.
 */
export const QUICK_MATCH_TTL_SECONDS = 300;

/**
 * R4-065: how long a finished pairing stays answerable for a retried enqueue
 * with the same operation id.
 */
export const PAIRING_RETENTION_SECONDS = 600;

/**
 * R4-064: what GET matchmaking/queue reports. `matched` and `expired` are
 * remembered for PAIRING_RETENTION_SECONDS so a reconnecting client still
 * learns what happened while it was away.
 */
export type QueueState = 'idle' | 'waiting' | 'matched' | 'expired';

/** R4-066: optional quick-match catalogue, null meaning "any". */
export function parseQueueCategory(value: unknown): GameCategory | null {
  if (value === undefined || value === null || value === '') return null;
  const needle = typeof value === 'string' ? value.trim().toLowerCase() : '';
  const match = Object.values(GameCategory).find(
    (c) => c.toLowerCase() === needle,
  );
  if (!match) {
    throw new BadRequestException(
      `category must be one of: ${Object.values(GameCategory).join(', ')}`,
    );
  }
  return match;
}

const OPERATION_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;

/** Validate a client operation id (Idempotency-Key); undefined when absent. */
export function parseOperationId(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !OPERATION_ID_RE.test(value)) {
    throw new BadRequestException(
      'operationId must be 1-64 characters of letters, digits, . _ : -',
    );
  }
  return value;
}

export type FriendStatus = 'pending' | 'accepted';
export type FriendDirection = 'incoming' | 'outgoing';

export interface FriendListQuery {
  status?: FriendStatus;
  direction?: FriendDirection;
  cursor?: string;
  limit?: number;
}

export interface FriendRow {
  id: string;
  username: string;
  status: string;
  incoming: boolean;
  createdAt: string;
}

export const DEFAULT_FRIENDS_PAGE = 50;
export const MAX_FRIENDS_PAGE = 100;

const FRIEND_STATUSES: FriendStatus[] = ['pending', 'accepted'];
const FRIEND_DIRECTIONS: FriendDirection[] = ['incoming', 'outgoing'];
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Opaque keyset cursor: the last row's createdAt (as Postgres text, so the
 * microseconds survive the round trip) and the friend's id as the tie key.
 */
export function encodeFriendCursor(createdAt: string, id: string): string {
  return Buffer.from(JSON.stringify([createdAt, id])).toString('base64url');
}

export function decodeFriendCursor(cursor: string): [string, string] {
  try {
    const value: unknown = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8'),
    );
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === 'string' &&
      !Number.isNaN(Date.parse(value[0])) &&
      typeof value[1] === 'string' &&
      UUID_RE.test(value[1])
    ) {
      return [value[0], value[1]];
    }
  } catch {
    // fall through
  }
  throw new BadRequestException('Invalid cursor');
}

@Injectable()
export class SocialService {
  constructor(
    private readonly db: DataSource,
    private readonly events: EventEmitter2,
  ) {}

  /**
   * One page of the player's relationships (R4-068), filtered by status and
   * by who sent the request, ordered by (createdAt, friend id) so rows
   * created in the same instant still page without duplicates or gaps.
   */
  async listFriends(
    userId: string,
    query: FriendListQuery = {},
  ): Promise<{ items: FriendRow[]; nextCursor: string | null }> {
    if (query.status && !FRIEND_STATUSES.includes(query.status)) {
      throw new BadRequestException(
        `status must be one of: ${FRIEND_STATUSES.join(', ')}`,
      );
    }
    if (query.direction && !FRIEND_DIRECTIONS.includes(query.direction)) {
      throw new BadRequestException(
        `direction must be one of: ${FRIEND_DIRECTIONS.join(', ')}`,
      );
    }
    const requested = Number(query.limit ?? DEFAULT_FRIENDS_PAGE);
    const limit = Number.isFinite(requested)
      ? Math.min(Math.max(Math.trunc(requested), 1), MAX_FRIENDS_PAGE)
      : DEFAULT_FRIENDS_PAGE;

    const params: unknown[] = [userId];
    const where = ['$1 IN (f."firstId", f."secondId")', 'u."isActive"'];
    if (query.status) {
      params.push(query.status);
      where.push(`f.status = $${params.length}`);
    }
    if (query.direction === 'incoming') where.push('f."requesterId" <> $1');
    if (query.direction === 'outgoing') where.push('f."requesterId" = $1');
    if (query.cursor) {
      const [createdAt, id] = decodeFriendCursor(query.cursor);
      params.push(createdAt, id);
      where.push(
        `(f."createdAt", u.id) > ($${params.length - 1}::timestamptz, $${params.length}::uuid)`,
      );
    }
    params.push(limit + 1);

    const rows = await this.db.query<FriendRow[]>(
      `SELECT u.id, u.username, f.status, f."requesterId" <> $1 AS incoming,
              f."createdAt"::text AS "createdAt"
       FROM friendships f JOIN users u ON u.id =
         CASE WHEN f."firstId" = $1 THEN f."secondId" ELSE f."firstId" END
       WHERE ${where.join(' AND ')}
       ORDER BY f."createdAt", u.id
       LIMIT $${params.length}`,
      params,
    );
    const items = rows.slice(0, limit);
    const last = items[items.length - 1];
    return {
      items,
      nextCursor:
        rows.length > limit && last
          ? encodeFriendCursor(last.createdAt, last.id)
          : null,
    };
  }

  async removeFriend(userId: string, otherId: string): Promise<void> {
    const [first, second] = orderedPlayers(userId, otherId);
    await this.db.transaction(async (manager) => {
      await lockPlayerPair(manager, first, second);
      await manager.query(
        'DELETE FROM friendships WHERE "firstId" = $1 AND "secondId" = $2',
        [first, second],
      );
    });
  }

  async requestFriend(userId: string, otherId: string): Promise<void> {
    if (userId === otherId)
      throw new ConflictException('This interaction is unavailable');
    const [first, second] = orderedPlayers(userId, otherId);
    await this.db.transaction(async (manager) => {
      await lockPlayerPair(manager, first, second);
      await assertPlayersCanInteract(manager, first, second);
      const [other] = await manager.query<unknown[]>(
        'SELECT id FROM users WHERE id = $1 AND "isActive"',
        [otherId],
      );
      if (!other) throw new NotFoundException('Player not found');
      await manager.query(
        `INSERT INTO friendships ("firstId", "secondId", "requesterId")
         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [first, second, userId],
      );
    });
  }

  async acceptFriend(userId: string, otherId: string): Promise<void> {
    const [first, second] = orderedPlayers(userId, otherId);
    await this.db.transaction(async (manager) => {
      await lockPlayerPair(manager, first, second);
      await assertPlayersCanInteract(manager, first, second);
      const rows = await manager.query<unknown[]>(
        `WITH accepted AS (
           UPDATE friendships SET status = 'accepted'
           WHERE "firstId" = $1 AND "secondId" = $2 AND "requesterId" = $3
             AND status = 'pending' RETURNING "firstId"
         ) SELECT * FROM accepted`,
        [first, second, otherId],
      );
      if (!rows.length) throw new NotFoundException('Friend request not found');
    });
  }

  async enqueue(
    userId: string,
    operationId?: string,
    category?: string | null,
  ): Promise<{ sessionId: string | null; expiresAt: string | null }> {
    operationId = parseOperationId(operationId);
    const wanted = parseQueueCategory(category);
    let expiresAt: string | null = null;
    let replayed: string | null = null;
    const paired = await this.db.transaction(async (manager) => {
      // Serialize queue changes so two requests cannot consume the same entry.
      await manager.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('quick-match', 0))",
      );
      await this.deleteExpiredEntries(manager);
      // R4-065: a retry of an operation that already paired gets the same
      // session back instead of re-entering the queue.
      if (operationId) {
        const [previous] = await manager.query<Array<{ sessionId: string }>>(
          `SELECT "sessionId" FROM quick_match_pairings
           WHERE "userId" = $1 AND "operationId" = $2 AND "sessionId" IS NOT NULL
             AND "pairedAt" >= now() - make_interval(secs => $3)`,
          [userId, operationId, PAIRING_RETENTION_SECONDS],
        );
        if (previous) {
          replayed = previous.sessionId;
          return null;
        }
      }
      // A repeat join keeps the original joinedAt, so the deadline reported
      // while waiting never moves (R4-067).
      const [entry] = await manager.query<Array<{ expiresAt: Date }>>(
        `INSERT INTO quick_match_queue ("userId", "operationId", category)
         VALUES ($1, $3, $4)
         ON CONFLICT ("userId") DO UPDATE SET
           "operationId" = COALESCE(EXCLUDED."operationId", quick_match_queue."operationId"),
           category = EXCLUDED.category
         RETURNING "joinedAt" + make_interval(secs => $2) AS "expiresAt"`,
        [userId, QUICK_MATCH_TTL_SECONDS, operationId ?? null, wanted],
      );
      expiresAt = new Date(entry.expiresAt).toISOString();
      // R4-066: earliest compatible entry (same category, or either side
      // open to any). Incompatible entries are skipped, not removed, so they
      // keep their place in line.
      const candidates = await manager.query<
        Array<{ userId: string; category: string | null }>
      >(
        `SELECT q."userId", q.category FROM quick_match_queue q
         JOIN users u ON u.id = q."userId" AND u."isActive"
         WHERE q."userId" <> $1
           AND ($2::varchar IS NULL OR q.category IS NULL OR q.category = $2)
           AND NOT EXISTS (
           SELECT 1 FROM user_blocks b
           WHERE (b."blockerId" = $1 AND b."blockedId" = q."userId")
              OR (b."blockerId" = q."userId" AND b."blockedId" = $1)
         ) ORDER BY q."joinedAt", q."userId" LIMIT 1`,
        [userId, wanted],
      );
      const candidate = candidates[0]?.userId;
      const sessionCategory =
        wanted ??
        (candidates[0]?.category as GameCategory | null) ??
        GameCategory.POP;
      if (!candidate) return null;
      await lockPlayerPair(manager, candidate, userId);
      if (await arePlayersBlocked(manager, candidate, userId)) return null;

      const sessions = manager.getRepository(GameSession);
      const session = await sessions.save(
        sessions.create({
          player: { id: candidate },
          playerTwoId: userId,
          mode: GameMode.MULTIPLAYER,
          category: sessionCategory,
          status: GameSessionStatus.WAITING_FOR_PLAYER,
        }),
      );
      // R4-065: remember the pairing per player and operation, so either
      // side retrying the call that paired them gets this session back.
      await manager.query(
        `INSERT INTO quick_match_pairings ("userId", "operationId", "sessionId", outcome)
         SELECT q."userId", q."operationId", $3, 'matched' FROM quick_match_queue q
         WHERE q."userId" IN ($1, $2)
         ON CONFLICT ("userId") DO UPDATE SET "operationId" = EXCLUDED."operationId",
           "sessionId" = EXCLUDED."sessionId", outcome = 'matched', "pairedAt" = now()`,
        [userId, candidate, session.id],
      );
      await manager.query(
        'DELETE FROM quick_match_queue WHERE "userId" IN ($1, $2)',
        [userId, candidate],
      );
      return { sessionId: session.id, players: [candidate, userId] };
    });
    if (paired) this.events.emit(RealtimeEvent.MATCH_FOUND, paired);
    if (replayed) return { sessionId: replayed, expiresAt: null };
    return {
      sessionId: paired?.sessionId ?? null,
      expiresAt: paired ? null : expiresAt,
    };
  }

  /**
   * Where the player stands in quick match (R4-067 / R4-064): waiting (with
   * its deadline), matched (with the session, for a client that missed
   * match.found while disconnected), expired, or idle. Read-only: polling
   * never creates or refreshes a queue entry.
   */
  async queueStatus(userId: string): Promise<{
    state: QueueState;
    queued: boolean;
    sessionId: string | null;
    expiresAt: string | null;
  }> {
    const [entry] = await this.db.query<Array<{ expiresAt: Date }>>(
      `SELECT "joinedAt" + make_interval(secs => $2) AS "expiresAt"
       FROM quick_match_queue
       WHERE "userId" = $1 AND "joinedAt" >= now() - make_interval(secs => $2)`,
      [userId, QUICK_MATCH_TTL_SECONDS],
    );
    if (entry) {
      return {
        state: 'waiting',
        queued: true,
        sessionId: null,
        expiresAt: new Date(entry.expiresAt).toISOString(),
      };
    }
    const [outcome] = await this.db.query<
      Array<{ outcome: 'matched' | 'expired'; sessionId: string | null }>
    >(
      `SELECT outcome, "sessionId" FROM quick_match_pairings
       WHERE "userId" = $1 AND "pairedAt" >= now() - make_interval(secs => $2)`,
      [userId, PAIRING_RETENTION_SECONDS],
    );
    if (outcome) {
      return {
        state: outcome.outcome,
        queued: false,
        sessionId: outcome.sessionId,
        expiresAt: null,
      };
    }
    return { state: 'idle', queued: false, sessionId: null, expiresAt: null };
  }

  /**
   * Purge expired entries on a timer instead of only when someone joins, so
   * an idle queue doesn't keep stale rows (R4-067). Uses the
   * ("joinedAt", "userId") index and the same lock as enqueue.
   */
  @Cron(CronExpression.EVERY_30_SECONDS)
  async purgeExpiredQueue(): Promise<void> {
    await this.db.transaction(async (manager) => {
      await manager.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('quick-match', 0))",
      );
      await this.deleteExpiredEntries(manager);
    });
  }

  private async deleteExpiredEntries(manager: EntityManager): Promise<void> {
    // R4-064: leave an "expired" marker so a reconnecting client can tell
    // its entry ran out instead of seeing a bare idle state.
    await manager.query(
      `WITH gone AS (
         DELETE FROM quick_match_queue
         WHERE "joinedAt" < now() - make_interval(secs => $1)
         RETURNING "userId", "operationId"
       )
       INSERT INTO quick_match_pairings ("userId", "operationId", "sessionId", outcome)
       SELECT "userId", "operationId", NULL, 'expired' FROM gone
       ON CONFLICT ("userId") DO UPDATE SET "operationId" = EXCLUDED."operationId",
         "sessionId" = NULL, outcome = 'expired', "pairedAt" = now()`,
      [QUICK_MATCH_TTL_SECONDS],
    );
    await manager.query(
      `DELETE FROM quick_match_pairings
       WHERE "pairedAt" < now() - make_interval(secs => $1)`,
      [PAIRING_RETENTION_SECONDS],
    );
  }

  async dequeue(userId: string): Promise<void> {
    await this.db.transaction(async (manager) => {
      await manager.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('quick-match', 0))",
      );
      await manager.query('DELETE FROM quick_match_queue WHERE "userId" = $1', [
        userId,
      ]);
    });
  }
}
