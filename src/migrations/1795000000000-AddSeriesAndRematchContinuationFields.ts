import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddSeriesAndRematchContinuationFields1795000000000
  implements MigrationInterface
{
  name = 'AddSeriesAndRematchContinuationFields1795000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "game_sessions"
        ADD COLUMN IF NOT EXISTS "seriesId" uuid,
        ADD COLUMN IF NOT EXISTS "seriesLength" integer,
        ADD COLUMN IF NOT EXISTS "previousMatchId" uuid,
        ADD COLUMN IF NOT EXISTS "successorId" uuid
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UQ_game_sessions_pending_continuation"
      ON "game_sessions" ("previousMatchId")
      WHERE "status" = 'waiting_for_player'
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'DROP INDEX IF EXISTS "UQ_game_sessions_pending_continuation"',
    );
    await queryRunner.query(`
      ALTER TABLE "game_sessions"
        DROP COLUMN IF EXISTS "successorId",
        DROP COLUMN IF EXISTS "previousMatchId",
        DROP COLUMN IF EXISTS "seriesLength",
        DROP COLUMN IF EXISTS "seriesId"
    `);
  }
}
