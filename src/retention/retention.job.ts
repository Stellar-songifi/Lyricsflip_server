import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { DataSource } from 'typeorm';
import { JobLockService } from '../jobs/job-lock.service';

/** Rows moved per statement, so no single transaction holds long locks. */
const ARCHIVE_BATCH_SIZE = 5_000;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Explicit, ordered column list shared by the source and archive tables.
 * Keeping this list explicit (instead of SELECT *) makes the archive copy
 * resilient to column additions and reordering in the live schema.
 */
const ARCHIVE_COLUMNS = [
  'id',
  'playerId',
  'lyricId',
  'gameSessionId',
  'guessType',
  'guessValue',
  'isCorrect',
  'pointsAwarded',
  'xpChange',
  'wagerAmount',
  'createdAt',
] as const;

interface TableColumnInfo {
  column_name: string;
  data_type: string;
  udt_name: string;
  is_nullable: string;
}

/**
 * Enforces the personal-data retention periods in docs/DATA_ARCHIVING.md
 * that are not already enforced elsewhere:
 *
 *   - audit_logs.ip is expired after AUDIT_IP_RETENTION_DAYS (default 90).
 *     audit_logs is append-only (enforced by a trigger), so the IP is stored
 *     in the mutable audit_log_ips side table and deleted there; the audit
 *     event itself is kept intact.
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
    // audit_logs is append-only, so the identifying IP lives in the mutable
    // audit_log_ips side table. Deleting the side-table row expires the IP
    // while leaving the audit event untouched.
    const [, affected] = await this.dataSource.query(
      `DELETE FROM "audit_log_ips"
        WHERE "audit_log_id" IN (
          SELECT "id" FROM "audit_logs" WHERE "timestamp" < $1
        )`,
      [cutoff],
    );
    return Number(affected ?? 0);
  }

  /**
   * Verifies that game_history_archive can accept every column the archive
   * copy writes. Throws before any row is moved when the archive is missing a
   * source column or has an incompatible column type, so the scheduled job
   * fails fast instead of corrupting data.
   */
  async verifyArchiveCompatibility(): Promise<void> {
    const [sourceColumns, archiveColumns]: [TableColumnInfo[], TableColumnInfo[]] =
      await Promise.all([
        this.describeTable('game_history'),
        this.describeTable('game_history_archive'),
      ]);

    if (sourceColumns.length === 0) {
      throw new Error(
        'Archive compatibility check failed: source table "game_history" has no columns',
      );
    }
    if (archiveColumns.length === 0) {
      throw new Error(
        'Archive compatibility check failed: destination table "game_history_archive" has no columns',
      );
    }

    const archiveByName = new Map(
      archiveColumns.map((column) => [column.column_name, column]),
    );

    const problems: string[] = [];
    for (const name of ARCHIVE_COLUMNS) {
      const source = sourceColumns.find((column) => column.column_name === name);
      if (!source) {
        problems.push(`source column "${name}" is missing from game_history`);
        continue;
      }
      const destination = archiveByName.get(name);
      if (!destination) {
        problems.push(`archive column "${name}" is missing from game_history_archive`);
        continue;
      }
      if (destination.udt_name !== source.udt_name) {
        problems.push(
          `column "${name}" type mismatch: game_history is ${source.udt_name}, ` +
            `game_history_archive is ${destination.udt_name}`,
        );
      }
    }

    if (problems.length > 0) {
      throw new Error(
        `Archive compatibility check failed for game_history_archive: ${problems.join('; ')}`,
      );
    }
  }

  private async describeTable(table: string): Promise<TableColumnInfo[]> {
    return this.dataSource.query(
      `SELECT column_name, data_type, udt_name, is_nullable
         FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = $1
        ORDER BY ordinal_position`,
      [table],
    );
  }

  /**
   * Moves old history to game_history_archive in batches. Each batch is one
   * statement (DELETE ... RETURNING feeding INSERT), so a row is never in
   * both tables or in neither. Columns are listed explicitly so schema
   * evolution (added or reordered columns) cannot break the copy.
   */
  async archiveGameHistory(): Promise<number> {
    await this.verifyArchiveCompatibility();

    const cutoff = this.cutoff('GAME_HISTORY_RETENTION_DAYS', 730);
    const columnList = ARCHIVE_COLUMNS.map((column) => `"${column}"`).join(', ');
    let total = 0;

    for (;;) {
      const moved: Array<{ id: string; userId: string }> = await this.dataSource.query(
        `WITH moved AS (
           DELETE FROM "game_history"
            WHERE "id" IN (
              SELECT "id" FROM "game_history"
               WHERE "createdAt" < $1
               LIMIT $2
            )
           RETURNING ${columnList}
         )
         INSERT INTO "game_history_archive" (${columnList})
         SELECT ${columnList} FROM moved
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