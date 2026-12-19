import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * R4-079: a normalised catalogue identity for lyrics, so re-running or
 * overlapping imports update one row per song instead of inserting copies.
 *
 * Plan:
 * 1. Add a nullable "catalogKey" column and backfill it from artist and
 *    songTitle with the same rules as src/lyrics/catalog-key.ts.
 * 2. Index it. The index is deliberately not unique yet: the existing
 *    (artist, songTitle, lyricSnippet) constraint allows several snippets
 *    per song, so older catalogues may already hold more than one row per
 *    key. bulkUpsert serialises imports with an advisory lock and always
 *    matches the lowest id per key, so no new duplicates are created.
 * 3. Once production has been checked for duplicates and they've been
 *    merged, a follow-up migration can swap this for a unique index.
 */
export class AddLyricCatalogKey1795100000002 implements MigrationInterface {
  name = 'AddLyricCatalogKey1795100000002';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE lyrics ADD COLUMN IF NOT EXISTS "catalogKey" varchar(400)`,
    );
    await queryRunner.query(`
      UPDATE lyrics SET "catalogKey" =
        lower(btrim(regexp_replace(coalesce(artist, ''), '\\s+', ' ', 'g')))
        || chr(31) ||
        lower(btrim(regexp_replace(coalesce("songTitle", ''), '\\s+', ' ', 'g')))
      WHERE "catalogKey" IS NULL
    `);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_lyrics_catalog_key" ON lyrics ("catalogKey")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_lyrics_catalog_key"`);
    await queryRunner.query(`ALTER TABLE lyrics DROP COLUMN IF EXISTS "catalogKey"`);
  }
}
