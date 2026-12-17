import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddGameSessionSeries1794300000006 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      ALTER TABLE game_sessions
        ADD COLUMN IF NOT EXISTS "seriesId" uuid,
        ADD COLUMN IF NOT EXISTS "seriesLength" int;
      CREATE INDEX IF NOT EXISTS "IDX_game_sessions_seriesId"
        ON game_sessions ("seriesId");
    `);
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query(`
      DROP INDEX IF EXISTS "IDX_game_sessions_seriesId";
      ALTER TABLE game_sessions
        DROP COLUMN IF EXISTS "seriesLength",
        DROP COLUMN IF EXISTS "seriesId";
    `);
  }
}
