import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * R4-065: quick-match operation ids and remembered pairings, so a retried
 * enqueue returns its original session.
 * R4-072: how a played tournament match was decided.
 * R4-074: bracket revisions with a persisted "not yet notified" marker.
 */
export class QuickMatchOperationsAndBracketRevisions1795100000003
  implements MigrationInterface
{
  name = 'QuickMatchOperationsAndBracketRevisions1795100000003';

  public async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      ALTER TABLE quick_match_queue ADD COLUMN IF NOT EXISTS "operationId" varchar(64);
      CREATE TABLE IF NOT EXISTS quick_match_pairings (
        "userId" uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        "operationId" varchar(64),
        "sessionId" uuid NOT NULL REFERENCES game_sessions(id) ON DELETE CASCADE,
        "pairedAt" timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS "IDX_quick_match_pairings_pairedAt"
        ON quick_match_pairings ("pairedAt");
      ALTER TABLE tournament_matches ADD COLUMN IF NOT EXISTS "decidedBy" varchar(24);
      ALTER TABLE tournaments
        ADD COLUMN IF NOT EXISTS "bracketRevision" integer NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS "notifiedRevision" integer NOT NULL DEFAULT 0;
      CREATE INDEX IF NOT EXISTS "IDX_tournaments_unnotified"
        ON tournaments (id) WHERE "notifiedRevision" < "bracketRevision";
    `);
  }

  public async down(runner: QueryRunner): Promise<void> {
    await runner.query(`
      DROP INDEX IF EXISTS "IDX_tournaments_unnotified";
      ALTER TABLE tournaments DROP COLUMN IF EXISTS "notifiedRevision",
        DROP COLUMN IF EXISTS "bracketRevision";
      ALTER TABLE tournament_matches DROP COLUMN IF EXISTS "decidedBy";
      DROP TABLE IF EXISTS quick_match_pairings;
      ALTER TABLE quick_match_queue DROP COLUMN IF EXISTS "operationId";
    `);
  }
}
