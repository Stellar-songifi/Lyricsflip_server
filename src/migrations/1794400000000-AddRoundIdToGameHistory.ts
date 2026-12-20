import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddRoundIdToGameHistory1794400000000 implements MigrationInterface {
  name = 'AddRoundIdToGameHistory1794400000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "game_history" ADD COLUMN IF NOT EXISTS "roundId" uuid`,
    );

    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_game_history_roundId" ON "game_history" ("roundId") WHERE "roundId" IS NOT NULL`,
    );

    const archiveTableExists = await queryRunner.hasTable('game_history_archive');
    if (archiveTableExists) {
      await queryRunner.query(
        `ALTER TABLE "game_history_archive" ADD COLUMN IF NOT EXISTS "roundId" uuid`,
      );

      await queryRunner.query(
        `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_game_history_archive_roundId" ON "game_history_archive" ("roundId") WHERE "roundId" IS NOT NULL`,
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const archiveTableExists = await queryRunner.hasTable('game_history_archive');
    if (archiveTableExists) {
      await queryRunner.query(
        `DROP INDEX IF EXISTS "UQ_game_history_archive_roundId"`,
      );
      await queryRunner.query(
        `ALTER TABLE "game_history_archive" DROP COLUMN IF EXISTS "roundId"`,
      );
    }

    await queryRunner.query(`DROP INDEX IF EXISTS "UQ_game_history_roundId"`);
    await queryRunner.query(
      `ALTER TABLE "game_history" DROP COLUMN IF EXISTS "roundId"`,
    );
  }
}