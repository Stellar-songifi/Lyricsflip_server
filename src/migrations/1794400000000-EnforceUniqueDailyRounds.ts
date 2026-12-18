import { MigrationInterface, QueryRunner } from 'typeorm';

export class EnforceUniqueDailyRounds1794400000000 implements MigrationInterface {
  name = 'EnforceUniqueDailyRounds1794400000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_game_rounds_user_daily_date_lyric" ON "game_rounds" ("user_id", "daily_date", "lyric_id") WHERE "daily_date" IS NOT NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "UQ_game_rounds_user_daily_date_lyric"`,
    );
  }
}