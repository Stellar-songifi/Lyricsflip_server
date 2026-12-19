import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Archive table for game_history rows past their retention period (issue
 * R2-95). RetentionJob moves rows here with an explicit column list (issue
 * R4-114), so the archive table must keep the same column set and types as
 * game_history.
 *
 * Any column later added to game_history must be added here too. The
 * retention job verifies archive compatibility before archiving, and this
 * migration verifies it right after creating the archive table, so an
 * incompatible schema change fails verification before the scheduled job
 * runs.
 *
 * Only the playerId index is kept: the archive is read for data export and
 * erasure by player, not for gameplay.
 */
export class CreateGameHistoryArchive1794200000000 implements MigrationInterface {
  name = 'CreateGameHistoryArchive1794200000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "game_history_archive"
        (LIKE "game_history" INCLUDING DEFAULTS INCLUDING CONSTRAINTS)
    `);
    await queryRunner.query(`
      ALTER TABLE "game_history_archive"
        ADD CONSTRAINT "PK_game_history_archive" PRIMARY KEY ("id")
    `);
    await queryRunner.query(`
      CREATE INDEX "IDX_game_history_archive_playerId"
        ON "game_history_archive" ("playerId")
    `);

    await this.assertArchiveCompatible(queryRunner);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Put archived rows back so rolling back loses no history. Use an
    // explicit column list (the archive's columns) so the rollback stays
    // safe if game_history has gained columns since the archive was created.
    const columns = await this.getColumns(queryRunner, 'game_history_archive');
    const columnList = columns.map((c) => `"${c.column_name}"`).join(', ');
    await queryRunner.query(
      `INSERT INTO "game_history" (${columnList}) SELECT ${columnList} FROM "game_history_archive"`,
    );
    await queryRunner.query(`DROP TABLE "game_history_archive"`);
  }

  private async getColumns(
    queryRunner: QueryRunner,
    table: string,
  ): Promise<Array<{ column_name: string; data_type: string; udt_name: string }>> {
    return queryRunner.query(
      `SELECT column_name, data_type, udt_name
         FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = $1
        ORDER BY ordinal_position`,
      [table],
    );
  }

  /**
   * Verify that game_history_archive has exactly the same column set and
   * types as game_history. Fails the migration if they diverge.
   */
  private async assertArchiveCompatible(queryRunner: QueryRunner): Promise<void> {
    const source = await this.getColumns(queryRunner, 'game_history');
    const archive = await this.getColumns(queryRunner, 'game_history_archive');

    const sourceMap = new Map(source.map((c) => [c.column_name, c]));
    const archiveMap = new Map(archive.map((c) => [c.column_name, c]));

    const missingInArchive = source
      .filter((c) => !archiveMap.has(c.column_name))
      .map((c) => c.column_name);
    const extraInArchive = archive
      .filter((c) => !sourceMap.has(c.column_name))
      .map((c) => c.column_name);
    const typeMismatches = source
      .filter((c) => {
        const a = archiveMap.get(c.column_name);
        return a && (a.data_type !== c.data_type || a.udt_name !== c.udt_name);
      })
      .map((c) => {
        const a = archiveMap.get(c.column_name)!;
        return `${c.column_name} (game_history: ${c.data_type}/${c.udt_name}, archive: ${a.data_type}/${a.udt_name})`;
      });

    if (missingInArchive.length || extraInArchive.length || typeMismatches.length) {
      const details: string[] = [];
      if (missingInArchive.length) {
        details.push(`missing in archive: ${missingInArchive.join(', ')}`);
      }
      if (extraInArchive.length) {
        details.push(`extra in archive: ${extraInArchive.join(', ')}`);
      }
      if (typeMismatches.length) {
        details.push(`type mismatches: ${typeMismatches.join('; ')}`);
      }
      throw new Error(
        `game_history_archive is incompatible with game_history (${details.join(' | ')}). ` +
          'Update the archive table to match game_history before archiving.',
      );
    }
  }
}