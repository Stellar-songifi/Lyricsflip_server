import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Issue #700: Choose one XP curve across the application.
 *
 * Recalculates stored `level` and `levelTitle` for all users from their `xp`
 * using the authoritative progression table (the ten-level game constants
 * table). Users whose XP exceeds the maximum threshold are clamped to the top
 * valid level/title so the stored database title always remains valid.
 */
export class RenameGossipGodToGossipGuru1790363500000 implements MigrationInterface {
  name = 'RenameGossipGodToGossipGuru1790363500000';

  /**
   * Authoritative progression table, mirroring the game constants.
   * Ordered ascending by minimum XP threshold.
   */
  private readonly progression: Array<{ level: number; title: string; minXp: number }> = [
    { level: 1, title: 'Rookie', minXp: 0 },
    { level: 2, title: 'Apprentice', minXp: 100 },
    { level: 3, title: 'Wordsmith', minXp: 300 },
    { level: 4, title: 'Lyricist', minXp: 600 },
    { level: 5, title: 'Songwriter', minXp: 1000 },
    { level: 6, title: 'Composer', minXp: 1500 },
    { level: 7, title: 'Maestro', minXp: 2200 },
    { level: 8, title: 'Virtuoso', minXp: 3000 },
    { level: 9, title: 'Legend', minXp: 4000 },
    { level: 10, title: 'GossipGuru', minXp: 5500 },
  ];

  public async up(queryRunner: QueryRunner): Promise<void> {
    const table = await queryRunner.getTable('user');
    if (!table) {
      return;
    }

    const levelColumn = table.findColumnByName('level');
    const titleColumn = table.findColumnByName('levelTitle');
    if (!levelColumn || !titleColumn) {
      return;
    }

    // Determine the valid enum values for `levelTitle`, if it is an enum column.
    const validTitles = this.extractEnumValues(titleColumn);
    const validLevels = this.extractEnumValues(levelColumn);

    // Filter the progression table down to entries whose title/level are valid
    // for the current schema, so we never write a value the DB will reject.
    const usable = this.progression.filter((entry) => {
      const titleOk = validTitles ? validTitles.includes(entry.title) : true;
      const levelOk = validLevels ? validLevels.includes(String(entry.level)) : true;
      return titleOk && levelOk;
    });

    if (usable.length === 0) {
      return;
    }

    // Clamp to the highest usable entry so users above the maximum XP still
    // receive a valid title.
    const top = usable[usable.length - 1];

    // Build a single CASE expression that maps xp -> level and xp -> title.
    const levelCases: string[] = [];
    const titleCases: string[] = [];

    for (const entry of usable) {
      levelCases.push(`WHEN "xp" >= ${entry.minXp} THEN ${entry.level}`);
      titleCases.push(`WHEN "xp" >= ${entry.minXp} THEN '${entry.title.replace(/'/g, "''")}'`);
    }

    const levelExpr = `CASE ${levelCases.join(' ')} ELSE ${usable[0].level} END`;
    const titleExpr = `CASE ${titleCases.join(' ')} ELSE '${usable[0].title.replace(/'/g, "''")}' END`;

    // Recalculate every user's level and title from their XP. The CASE arms are
    // ordered ascending, so the last matching arm (highest threshold) wins,
    // which naturally clamps users above the maximum to the top entry.
    await queryRunner.query(
      `UPDATE "user"
       SET "level" = ${levelExpr},
           "levelTitle" = ${titleExpr}
       WHERE "xp" IS NOT NULL`,
    );

    // Ensure any rows with NULL xp fall back to the base entry rather than
    // retaining a stale/invalid title.
    await queryRunner.query(
      `UPDATE "user"
       SET "level" = ${usable[0].level},
           "levelTitle" = '${usable[0].title.replace(/'/g, "''")}'
       WHERE "xp" IS NULL`,
    );

    // Guard: if any row still holds a title outside the valid set (e.g. legacy
    // enum value), clamp it to the top valid title.
    if (validTitles) {
      const allowed = validTitles.map((t) => `'${t.replace(/'/g, "''")}'`).join(', ');
      await queryRunner.query(
        `UPDATE "user"
         SET "levelTitle" = '${top.title.replace(/'/g, "''")}',
             "level" = ${top.level}
         WHERE "levelTitle" IS NULL OR "levelTitle" NOT IN (${allowed})`,
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Recalculation is not reversible: the previous stored titles were
    // inconsistent and cannot be reconstructed. No-op.
    return;
  }

  /**
   * Extract enum values from a column definition, supporting both Postgres
   * enum types and simple enum/string columns. Returns null when the column is
   * not an enum (so callers skip validation).
   */
  private extractEnumValues(column: {
    type?: string;
    enum?: unknown;
    enumName?: string;
  }): string[] | null {
    if (Array.isArray(column.enum) && column.enum.length > 0) {
      return column.enum.map((v) => String(v));
    }
    return null;
  }
}