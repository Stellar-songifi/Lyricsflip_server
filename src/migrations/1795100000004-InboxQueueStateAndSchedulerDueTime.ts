import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * R4-063: index for the invitation inbox.
 * R4-064: quick_match_pairings also records "expired" outcomes (no session).
 * R4-066: optional category on quick-match entries.
 * R4-071: tournaments.nextActionAt plus an index on the scheduler's due time.
 */
export class InboxQueueStateAndSchedulerDueTime1795100000004
  implements MigrationInterface
{
  name = 'InboxQueueStateAndSchedulerDueTime1795100000004';

  public async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_game_sessions_invitation_inbox"
        ON game_sessions ("playerTwoId", "createdAt", id)
        WHERE status = 'waiting_for_player';
      ALTER TABLE quick_match_pairings ALTER COLUMN "sessionId" DROP NOT NULL;
      ALTER TABLE quick_match_pairings
        ADD COLUMN IF NOT EXISTS outcome varchar(16) NOT NULL DEFAULT 'matched';
      ALTER TABLE quick_match_queue ADD COLUMN IF NOT EXISTS category varchar(32);
      ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS "nextActionAt" timestamptz;
      UPDATE tournaments SET "nextActionAt" = now() WHERE status = 'running';
      CREATE INDEX IF NOT EXISTS "IDX_tournaments_due"
        ON tournaments ((COALESCE("nextActionAt", "startsAt")), id)
        WHERE status IN ('registration', 'running');
    `);
  }

  public async down(runner: QueryRunner): Promise<void> {
    await runner.query(`
      DROP INDEX IF EXISTS "IDX_tournaments_due";
      ALTER TABLE tournaments DROP COLUMN IF EXISTS "nextActionAt";
      ALTER TABLE quick_match_queue DROP COLUMN IF EXISTS category;
      DELETE FROM quick_match_pairings WHERE "sessionId" IS NULL;
      ALTER TABLE quick_match_pairings DROP COLUMN IF EXISTS outcome;
      ALTER TABLE quick_match_pairings ALTER COLUMN "sessionId" SET NOT NULL;
      DROP INDEX IF EXISTS "IDX_game_sessions_invitation_inbox";
    `);
  }
}
