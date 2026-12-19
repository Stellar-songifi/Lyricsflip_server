import { runtimeEnv } from '../config/runtime-env';
/**
 * Seed script — run with:  npm run seed
 *
 * Reads SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD from the environment.
 * Refuses to run when NODE_ENV=production unless both variables are set.
 *
 * Connects via a slim TypeORM DataSource (no full NestJS app boot, no
 * Stellar config, no cache layer).
 *
 * Idempotent: keyed on the (artist, songTitle) unique constraint — safe to
 * run multiple times on the same database. Existing rows have their
 * category and aliases upserted so re-running updates older databases.
 *
 * Sample players (development only) are created with known passwords and
 * printed at the end. They are refused when NODE_ENV=production.
 */

import 'reflect-metadata';
import * as path from 'path';
import * as bcrypt from 'bcrypt';
import { DataSource } from 'typeorm';
import { config } from 'dotenv';

// Load .env from project root so env vars are available when running via
// ts-node without a running NestJS process.
config({ path: path.resolve(__dirname, '../../.env') });

import { User } from '../users/entities/user.entity';
import { Lyrics, Genre } from '../lyrics/entities/lyrics.entity';
import {
  buildDataSourceOptions,
  envFromRecord,
} from '../config/database.config';

// Role values as stored in the database (see users entity / role enum).
const ROLE_USER = 'user';
const ROLE_ADMIN = 'admin';

// ---------------------------------------------------------------------------
// Fixture data
// ---------------------------------------------------------------------------
// eslint-disable-next-line @typescript-eslint/no-var-requires
const seedData: Array<{
  artist: string;
  songTitle: string;
  genre: string;
  category?: string;
  artistAliases?: string[];
  titleAliases?: string[];
  decade: string;
  difficulty: number;
  content: string;
  lyricSnippet: string;
}> = require('./seed-data.json');

// Load-test volume (issue R2-117). Opt-in: only seeded when
// LOAD_SEED_LYRICS or LOAD_SEED_USERS is set to a positive integer, so the
// default fixture seed is unaffected.
function parseNonNegativeInt(raw: string | undefined, name: string): number {
  if (raw === undefined || raw.trim() === '') {
    return 0;
  }
  if (!/^\d+$/.test(raw.trim())) {
    console.error(
      `ERROR: ${name} must be a nonnegative integer, got "${raw}".`,
    );
    process.exit(1);
  }
  return parseInt(raw.trim(), 10);
}

const LOAD_SEED_LYRICS = parseNonNegativeInt(
  runtimeEnv().LOAD_SEED_LYRICS,
  'LOAD_SEED_LYRICS',
);
const LOAD_SEED_USERS = parseNonNegativeInt(
  runtimeEnv().LOAD_SEED_USERS,
  'LOAD_SEED_USERS',
);
const GENRES = [Genre.Afrobeats, Genre.HipHop, Genre.Pop, Genre.Other];

// Sample players used for local head-to-head / wager testing.
const samplePlayers: Array<{
  email: string;
  username: string;
  name: string;
  password: string;
  testnetAddress: string;
}> = [
  {
    email: 'player1@lyricflip.local',
    username: 'player1',
    name: 'Sample Player One',
    password: 'player1_local_pass',
    testnetAddress: 'GTESTNETPLACEHOLDERPLAYER1000000000000000000000000000000',
  },
  {
    email: 'player2@lyricflip.local',
    username: 'player2',
    name: 'Sample Player Two',
    password: 'player2_local_pass',
    testnetAddress: 'GTESTNETPLACEHOLDERPLAYER2000000000000000000000000000000',
  },
  {
    email: 'player3@lyricflip.local',
    username: 'player3',
    name: 'Sample Player Three',
    password: 'player3_local_pass',
    testnetAddress: 'GTESTNETPLACEHOLDERPLAYER3000000000000000000000000000000',
  },
];

// ---------------------------------------------------------------------------
// Guard: refuse to run in production without explicit credentials
// ---------------------------------------------------------------------------
function resolveCredentials(): { email: string; password: string } {
  const email = runtimeEnv().SEED_ADMIN_EMAIL;
  const password = runtimeEnv().SEED_ADMIN_PASSWORD;

  if (runtimeEnv().NODE_ENV === 'production') {
    if (!email || !password) {
      console.error(
        'ERROR: SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD must be set ' +
          'when running the seed in production.',
      );
      process.exit(1);
    }
  }

  return {
    email: email ?? 'admin@lyricflip.local',
    password: password ?? 'changeme_local_seed',
  };
}

// ---------------------------------------------------------------------------
// Slim DataSource — only the entities and connection we actually need
// ---------------------------------------------------------------------------
function buildDataSource(): DataSource {
  try {
    return new DataSource({
      ...buildDataSourceOptions(envFromRecord(runtimeEnv()), {
        entities: [User, Lyrics],
      }),
      logging: false,
    });
  } catch (error) {
    console.error(`ERROR: ${(error as Error).message}`);
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// Map genre string from fixture to the Genre enum
// ---------------------------------------------------------------------------
function toGenre(raw: string): Genre {
  const map: Record<string, Genre> = {
    Afrobeats: Genre.Afrobeats,
    'Hip-Hop': Genre.HipHop,
    Pop: Genre.Pop,
    Other: Genre.Other,
  };
  return map[raw] ?? Genre.Other;
}

// ---------------------------------------------------------------------------
// Load-test seeding (issue R2-117): bulk users and lyrics in batches.
// bcrypt cost 4 is used only for load fixtures, never for real accounts.
// ---------------------------------------------------------------------------
async function seedLoadData(dataSource: DataSource, adminId: string): Promise<void> {
  const userRepo = dataSource.getRepository(User);
  const lyricsRepo = dataSource.getRepository(Lyrics);
  const BATCH = 1000;
  const passwordHash = await bcrypt.hash('loadtest_password', 4);

  for (let start = 0; start < LOAD_SEED_USERS; start += BATCH) {
    const rows = [];
    for (let i = start; i < Math.min(start + BATCH, LOAD_SEED_USERS); i++) {
      rows.push({
        email: `load${i}@lyricflip.local`,
        username: `load_user_${i}`,
        name: `Load User ${i}`,
        passwordHash,
        role: ROLE_USER,
      });
    }
    await userRepo.createQueryBuilder().insert().values(rows).orIgnore().execute();
  }

  for (let start = 0; start < LOAD_SEED_LYRICS; start += BATCH) {
    const rows = [];
    for (let i = start; i < Math.min(start + BATCH, LOAD_SEED_LYRICS); i++) {
      rows.push({
        content: `Load lyric line ${i} ${'la '.repeat(20)}`,
        lyricSnippet: `Load lyric ${i}`,
        songTitle: `Load Song ${i}`,
        artist: `Load Artist ${i % 500}`,
        genre: GENRES[i % GENRES.length],
        decade: '2010s',
        difficulty: (i % 5) + 1,
        source: 'seed',
        addedBy: 'seed',
        createdBy: { id: adminId },
      });
    }
    await lyricsRepo.createQueryBuilder().insert().values(rows).orIgnore().execute();
  }
}

// ---------------------------------------------------------------------------
// Main bootstrap
// ---------------------------------------------------------------------------
export async function bootstrap() {
  const { email, password } = resolveCredentials();
  const dataSource = buildDataSource();

  await dataSource.initialize();

  const userRepo = dataSource.getRepository(User);
  const lyricsRepo = dataSource.getRepository(Lyrics);

  // ------------------------------------------------------------------
  // 1. Upsert admin user
  // ------------------------------------------------------------------
  let admin = await userRepo.findOne({ where: { email } });
  if (!admin) {
    const hashedPassword = await bcrypt.hash(password, 12);
    admin = userRepo.create({
      email,
      username: 'seedadmin',
      name: 'Seed Admin',
      passwordHash: hashedPassword,
      role: ROLE_ADMIN,
    });
    admin = await userRepo.save(admin);
    console.log(`Created admin user: ${email}`);
  } else {
    // Ensure role is set even if the row already existed without it
    if (admin.role !== ROLE_ADMIN) {
      admin.role = ROLE_ADMIN;
      await userRepo.save(admin);
      console.log(`Updated existing user to admin role: ${email}`);
    } else {
      console.log(`Admin user already exists: ${email}`);
    }
  }

  // ------------------------------------------------------------------
  // 2. Upsert lyrics — keyed on (artist, songTitle) unique constraint.
  //    Existing rows get category/aliases refreshed from the fixture.
  // ------------------------------------------------------------------
  let created = 0;
  let updated = 0;

  for (const entry of seedData) {
    const exists = await lyricsRepo.findOne({
      where: { artist: entry.artist, songTitle: entry.songTitle },
    });

    if (exists) {
      let changed = false;
      if (entry.category !== undefined && exists.category !== entry.category) {
        exists.category = entry.category;
        changed = true;
      }
      if (entry.artistAliases !== undefined) {
        const current = JSON.stringify(exists.artistAliases ?? []);
        const next = JSON.stringify(entry.artistAliases);
        if (current !== next) {
          exists.artistAliases = entry.artistAliases;
          changed = true;
        }
      }
      if (entry.titleAliases !== undefined) {
        const current = JSON.stringify(exists.titleAliases ?? []);
        const next = JSON.stringify(entry.titleAliases);
        if (current !== next) {
          exists.titleAliases = entry.titleAliases;
          changed = true;
        }
      }
      if (exists.source !== 'seed') {
        exists.source = 'seed';
        changed = true;
      }
      if (changed) {
        await lyricsRepo.save(exists);
        updated++;
      }
      continue;
    }

    await lyricsRepo.save(
      lyricsRepo.create({
        // Only the snippet is stored; see CONTENT_POLICY.md.
        lyricSnippet: entry.lyricSnippet,
        source: 'seed',
        addedBy: 'seed',
        songTitle: entry.songTitle,
        artist: entry.artist,
        genre: toGenre(entry.genre),
        category: entry.category,
        artistAliases: entry.artistAliases ?? [],
        titleAliases: entry.titleAliases ?? [],
        decade: entry.decade,
        difficulty: entry.difficulty,
        createdBy: { id: admin.id },
      }),
    );
    created++;
  }

  console.log(
    `Lyrics: ${created} created, ${updated} updated, ${seedData.length} total in fixture.`,
  );

  // ------------------------------------------------------------------
  // 3. Upsert sample players (development only)
  // ------------------------------------------------------------------
  if (runtimeEnv().NODE_ENV === 'production') {
    console.log('Skipping sample players: NODE_ENV=production.');
  } else {
    for (const p of samplePlayers) {
      let player = await userRepo.findOne({ where: { email: p.email } });
      if (!player) {
        player = userRepo.create({
          email: p.email,
          username: p.username,
          name: p.name,
          passwordHash: await bcrypt.hash(p.password, 12),
          role: ROLE_USER,
          walletAddress: p.testnetAddress,
        });
        await userRepo.save(player);
        console.log(`Created sample player: ${p.email}`);
      } else {
        console.log(`Sample player already exists: ${p.email}`);
      }
    }

    console.log('Sample players (development only):');
    for (const p of samplePlayers) {
      console.log(
        `  ${p.email}  password=${p.password}  testnet=${p.testnetAddress}`,
      );
    }
  }

  if (LOAD_SEED_LYRICS > 0 || LOAD_SEED_USERS > 0) {
    await seedLoadData(dataSource, admin.id);
  }
  console.log('Seeding complete.');

  await dataSource.destroy();
}

// Only execute when invoked directly (npm run seed), not when imported by specs.
if (require.main === module) {
  bootstrap().catch((err) => {
    console.error('Seed failed:', err);
    process.exit(1);
  });
}
