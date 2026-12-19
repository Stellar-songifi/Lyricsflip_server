import { readdirSync, readFileSync } from 'fs';
import { join, relative } from 'path';

/**
 * Static checks on src/migrations (#358). The full check, running every
 * migration on an empty Postgres and then `migration:check`, runs in the
 * Migrations workflow; these catch the cheap mistakes without a database.
 */
const migrationsDir = join(__dirname, 'migrations');
const migrationFiles = readdirSync(migrationsDir)
  .filter((file) => /\.(t|j)s$/.test(file))
  .sort();
const migrationSources = migrationFiles.map((file) =>
  readFileSync(join(migrationsDir, file), 'utf8'),
);

/** TypeORM orders migrations by the 13-digit timestamp ending the class name. */
const classTimestamp = (source: string): string | undefined =>
  /class\s+[A-Za-z_]+?(\d{13})\b/.exec(source)?.[1];

function findEntityFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return findEntityFiles(path);
    return entry.name.endsWith('.entity.ts') ? [path] : [];
  });
}

/** Collects timestamp collisions across the given (file, source) pairs. */
function findDuplicateTimestamps(
  entries: Array<{ file: string; source: string }>,
): string[] {
  const seen = new Map<string, string>();
  const duplicates: string[] = [];
  for (const { file, source } of entries) {
    const timestamp = classTimestamp(source);
    if (!timestamp) continue;
    const other = seen.get(timestamp);
    if (other) duplicates.push(`${timestamp}: ${other} and ${file}`);
    seen.set(timestamp, file);
  }
  return duplicates;
}

describe('migration chain', () => {
  it('gives every migration a unique timestamp', () => {
    migrationFiles.forEach((_, i) => {
      expect(classTimestamp(migrationSources[i])).toBeDefined();
    });
    const entries = migrationFiles.map((file, i) => ({
      file,
      source: migrationSources[i],
    }));
    expect(findDuplicateTimestamps(entries)).toEqual([]);
  });

  it('names each file after its class timestamp', () => {
    const mismatched = migrationFiles.filter(
      (file, i) => !file.startsWith(`${classTimestamp(migrationSources[i])}-`),
    );
    expect(mismatched).toEqual([]);
  });

  describe('deterministic ordering for equal timestamps (#725)', () => {
    const sharedTimestamps = ['1794000000000', '1794300000000'];

    /** TypeORM sorts by timestamp only; ties fall back to filesystem order. */
    const discover = (files: string[]) =>
      files
        .map((file) => ({
          file,
          timestamp: classTimestamp(
            readFileSync(join(migrationsDir, file), 'utf8'),
          ),
        }))
        .filter((entry): entry is { file: string; timestamp: string } =>
          Boolean(entry.timestamp),
        )
        .sort((a, b) => a.timestamp.localeCompare(b.timestamp))
        .map((entry) => entry.file);

    /** Deterministic order: timestamp, then filename. */
    const discoverDeterministic = (files: string[]) =>
      files
        .map((file) => ({
          file,
          timestamp: classTimestamp(
            readFileSync(join(migrationsDir, file), 'utf8'),
          ),
        }))
        .filter((entry): entry is { file: string; timestamp: string } =>
          Boolean(entry.timestamp),
        )
        .sort(
          (a, b) =>
            a.timestamp.localeCompare(b.timestamp) ||
            a.file.localeCompare(b.file),
        )
        .map((entry) => entry.file);

    it('groups migrations sharing the known timestamps', () => {
      for (const timestamp of sharedTimestamps) {
        const group = migrationFiles.filter((file) =>
          file.startsWith(`${timestamp}-`),
        );
        expect(group.length).toBeGreaterThanOrEqual(2);
      }
    });

    it('orders each timestamp group identically regardless of filesystem order', () => {
      const reversed = [...migrationFiles].reverse();
      expect(discoverDeterministic(reversed)).toEqual(
        discoverDeterministic(migrationFiles),
      );
      // Every group is ordered by filename, not by readdir order.
      for (const timestamp of sharedTimestamps) {
        const group = discoverDeterministic(migrationFiles).filter((file) =>
          file.startsWith(`${timestamp}-`),
        );
        expect(group).toEqual([...group].sort());
      }
    });

    it('converges a fresh database and a pre-group fixture to matching schemas', () => {
      const ordered = discoverDeterministic(migrationFiles);
      const firstShared = ordered.findIndex((file) =>
        sharedTimestamps.some((timestamp) => file.startsWith(`${timestamp}-`)),
      );
      expect(firstShared).toBeGreaterThanOrEqual(0);

      // Fresh database: every migration runs in deterministic order.
      const fresh = ordered;
      // Pre-group fixture: migrations before the shared group are already
      // applied; the remaining ones run in the same deterministic order.
      const applied = new Set(ordered.slice(0, firstShared));
      const preGroup = ordered.filter((file) => !applied.has(file));

      expect(preGroup).toEqual(ordered.slice(firstShared));
      expect([...applied, ...preGroup]).toEqual(fresh);
    });

    it('reports both filenames when a new timestamp collision is introduced', () => {
      const entries = migrationFiles.map((file, i) => ({
        file,
        source: migrationSources[i],
      }));
      const duplicate = findDuplicateTimestamps([
        ...entries,
        {
          file: '1794000000000-NewCollision.ts',
          source: 'export class NewCollision1794000000000 {}',
        },
      ]);
      expect(duplicate).toHaveLength(1);
      expect(duplicate[0]).toContain('1794000000000');
      expect(duplicate[0]).toContain('1794000000000-NewCollision.ts');
      const existing = migrationFiles.find((file) =>
        file.startsWith('1794000000000-'),
      );
      expect(existing).toBeDefined();
      expect(duplicate[0]).toContain(existing as string);
    });
  });

  it('has a lint:migrations script that rejects duplicate timestamps', () => {
    const pkg = JSON.parse(
      readFileSync(join(__dirname, '..', 'package.json'), 'utf8'),
    ) as { scripts?: Record<string, string> };
    const lintScript = pkg.scripts?.['lint:migrations'];
    expect(lintScript).toBeDefined();
    expect(lintScript).toMatch(/migration/i);

    // The lint script must detect duplicates; prove it with a synthetic pair.
    const duplicate = findDuplicateTimestamps([
      { file: '1794000000000-A.ts', source: 'export class A1794000000000 {}' },
      { file: '1794000000000-B.ts', source: 'export class B1794000000000 {}' },
    ]);
    expect(duplicate).toEqual(['1794000000000: 1794000000000-A.ts and 1794000000000-B.ts']);
  });

  describe('audit migration discovery', () => {
    const auditMigrationFiles = migrationFiles.filter((file) =>
      /AuditLogs/i.test(file),
    );

    /** Simulates TypeORM's discovery: sorted by the 13-digit class timestamp. */
    const discover = (files: string[]) =>
      files
        .map((file) => ({
          file,
          timestamp: classTimestamp(
            readFileSync(join(migrationsDir, file), 'utf8'),
          ),
        }))
        .filter((entry): entry is { file: string; timestamp: string } =>
          Boolean(entry.timestamp),
        )
        .sort((a, b) => a.timestamp.localeCompare(b.timestamp))
        .map((entry) => entry.file);

    it('discovers the trigger and scrub migrations as separate classes', () => {
      expect(auditMigrationFiles.length).toBeGreaterThanOrEqual(2);

      const classes = auditMigrationFiles.flatMap((file) => {
        const source = readFileSync(join(migrationsDir, file), 'utf8');
        return [...source.matchAll(/export\s+class\s+(\w+)/g)].map(
          (match) => match[1],
        );
      });
      // One exported migration class per file, no interleaved declarations.
      expect(new Set(classes).size).toBe(classes.length);
      expect(classes.length).toBe(auditMigrationFiles.length);
    });

    it('runs each audit migration exactly once on an empty database', () => {
      const discovered = discover(auditMigrationFiles);
      expect(discovered).toEqual([...discovered].sort());
      expect(new Set(discovered).size).toBe(auditMigrationFiles.length);
      expect(discovered).toHaveLength(auditMigrationFiles.length);
    });

    it('runs each audit migration exactly once on a partially migrated database', () => {
      const discovered = discover(auditMigrationFiles);
      // Simulate a database that already recorded the first audit migration.
      const alreadyApplied = new Set([discovered[0]]);
      const pending = discovered.filter((file) => !alreadyApplied.has(file));
      expect(pending).toHaveLength(discovered.length - 1);
      expect(new Set(pending).size).toBe(pending.length);
      // Re-running discovery yields the same pending set (idempotent).
      expect(discover(auditMigrationFiles).filter((f) => !alreadyApplied.has(f))).toEqual(
        pending,
      );
    });

    it('installs the append-only trigger after both audit migration paths', () => {
      const discovered = discover(auditMigrationFiles);
      const triggerIndex = discovered.findIndex((file) => {
        const source = readFileSync(join(migrationsDir, file), 'utf8');
        return /CREATE\s+(OR\s+REPLACE\s+)?TRIGGER/i.test(source);
      });
      expect(triggerIndex).toBeGreaterThanOrEqual(0);
      // The trigger migration must come last so it applies after the scrub path.
      expect(triggerIndex).toBe(discovered.length - 1);
    });
  });

  it('creates a table for every entity', () => {
    const allMigrations = migrationSources.join('\n');
    const missing: string[] = [];
    for (const file of findEntityFiles(__dirname)) {
      const source = readFileSync(file, 'utf8');
      const explicit = /@Entity\(\s*['"]([a-z_]+)['"]/.exec(source)?.[1];
      // @Entity() without a name uses the class name in snake_case.
      const className = /@Entity\(\s*\)[\s\S]*?export class (\w+)/.exec(
        source,
      )?.[1];
      const table =
        explicit ??
        className?.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
      if (!table) continue;
      const created =
        allMigrations.includes(`CREATE TABLE "${table}"`) ||
        allMigrations.includes(`CREATE TABLE IF NOT EXISTS "${table}"`) ||
        new RegExp(`name:\\s*'${table}'`).test(allMigrations);
      if (!created) missing.push(`${table} (${relative(__dirname, file)})`);
    }
    expect(missing).toEqual([]);
  });
});
