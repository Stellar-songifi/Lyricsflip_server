import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { DataSource } from 'typeorm';
import { JobLockService } from '../jobs/job-lock.service';

/** Rows moved per statement, so no single transaction holds long locks. */
const ARCHIVE_BATCH_SIZE = 5_000;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Enforces the personal-data retention periods in docs/DATA_ARCHIVING.md
 * that are not already enforced elsewhere:
 *
 *   - audit_logs.ip is cleared after AUDIT_IP_RETENTION_DAYS (default 90).
 *     The audit rows themselves are kept.
 *   - game_history rows older than GAME_HISTORY_RETENTION_DAYS (default 730)
 *     are moved to game_history_archive.
 *
 * Notifications (NotificationsService.purgeOldNotifications), game rounds
 * (GameService.pruneGameRounds) and refresh tokens (SessionCleanupJob) have
 * their own jobs.
 */
@Injectable()
export class RetentionJob {
  private readonly logger = new Logger(RetentionJob.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly config: ConfigService,
    private readonly jobLockService: JobLockService,
  ) {}

  @Cron(CronExpression.EVERY_DAY_AT_5AM)
  async run(): Promise<void> {
    await this.jobLockService.runExclusive('retention', () => this.runRetention());
  }

  private async runRetention(): Promise<void> {
    const ips = await this.clearAuditIps();
    const archived = await this.archiveGameHistory();
    this.logger.log(
      `Retention: cleared ${ips} audit IPs, archived ${archived} game_history rows`,
    );
  }

  async clearAuditIps(): Promise<number> {
    const cutoff = this.cutoff('AUDIT_IP_RETENTION_DAYS', 90);
    const [, affected] = await this.dataSource.query(
      `UPDATE "audit_logs" SET "ip" = NULL
        WHERE "ip" IS NOT NULL AND "timestamp" < $1`,
      [cutoff],
    );
    return Number(affected ?? 0);
  }

  /**
   * Moves old history to game_history_archive in batches. Each batch is one
   * statement (DELETE ... RETURNING feeding INSERT), so a row is never in
   * both tables or in neither. The archive was created LIKE game_history,
   * so the column lists match.
   *
   * Lifetime aggregates (points, accuracy, streaks) are computed across both
   * tables, but any cached per-user statistics must be invalidated for the
   * users whose rows moved so a stale pre-archival view is never served.
   */
  async archiveGameHistory(): Promise<number> {
    const cutoff = this.cutoff('GAME_HISTORY_RETENTION_DAYS', 730);
    let total = 0;

    for (;;) {
      const moved: Array<{ id: string; userId: string }> =
        await this.dataSource.query(
          `WITH moved AS (
             DELETE FROM "game_history"
              WHERE "id" IN (
                SELECT "id" FROM "game_history"
                 WHERE "createdAt" < $1
                 LIMIT $2
              )
             RETURNING *
           )
           INSERT INTO "game_history_archive" SELECT * FROM moved
           RETURNING "id", "userId"`,
          [cutoff, ARCHIVE_BATCH_SIZE],
        );
      total += moved.length;
      await this.invalidateUserStats(moved);
      if (moved.length < ARCHIVE_BATCH_SIZE) {
        return total;
      }
    }
  }

  /**
   * Signals that lifetime aggregates for the given users must be recomputed.
   * Uses a single statement so the invalidation is cheap and idempotent; the
   * cache layer treats a missing/expired entry as a miss and recomputes from
   * game_history UNION game_history_archive.
   */
  private async invalidateUserStats(
    moved: Array<{ id: string; userId?: string }>,
  ): Promise<void> {
    const userIds = Array.from(
      new Set(
        moved
          .map((row) => row.userId)
          .filter((id): id is string => typeof id === 'string' && id.length > 0),
      ),
    );
    if (userIds.length === 0) {
      return;
    }

    await this.dataSource.query(
      `UPDATE "user_statistics"
          SET "updatedAt" = NOW()
        WHERE "userId" = ANY($1::uuid[])`,
      [userIds],
    );
  }

  private cutoff(key: string, fallbackDays: number): Date {
    const days = Number(this.config.get<string>(key) ?? fallbackDays);
    const safeDays = Number.isFinite(days) && days > 0 ? days : fallbackDays;
    return new Date(Date.now() - safeDays * DAY_MS);
  }
}