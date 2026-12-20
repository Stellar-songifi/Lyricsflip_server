import { randomUUID } from 'node:crypto';
import { DataSource, QueryRunner } from 'typeorm';
import { AddReferralAttribution1794300000001 } from '../../src/migrations/1794300000001-AddReferralAttribution';
import { AddReferralRewards1794300000003 } from '../../src/migrations/1794300000003-AddReferralRewards';
import {
  recordReferralRound,
  ReferralRewardsService,
} from '../../src/referrals/referral-rewards.service';

describe('Referral reward persistence', () => {
  const schema = `referral_test_${randomUUID().replaceAll('-', '')}`;
  let db: DataSource;
  let runner: QueryRunner;
  let service: ReferralRewardsService;
  let referrerId: string;
  let referredId: string;

  beforeAll(async () => {
    db = await new DataSource({
      type: 'postgres',
      url:
        process.env.DATABASE_URL ??
        'postgres://postgres:postgres@localhost:5432/test',
      extra: { options: `-c search_path=${schema},public` },
    }).initialize();
    runner = db.createQueryRunner();
    await runner.query(`CREATE SCHEMA "${schema}"`);
    await runner.query(`
      CREATE TABLE users (
        id uuid PRIMARY KEY,
        "isActive" boolean NOT NULL DEFAULT true,
        "emailVerifiedAt" timestamptz
      )
    `);
    await new AddReferralAttribution1794300000001().up(runner);
    await new AddReferralRewards1794300000003().up(runner);
    service = new ReferralRewardsService(db);
  });

  afterAll(async () => {
    if (!runner) return;
    await runner.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await runner.release();
    await db.destroy();
  });

  beforeEach(async () => {
    await runner.query('TRUNCATE users CASCADE');
    referrerId = randomUUID();
    referredId = randomUUID();
    await runner.query(
      'INSERT INTO users (id, "referredBy") VALUES ($1, NULL), ($2, $1)',
      [referrerId, referredId],
    );
  });

  const play = (lyricId: number, elapsedMs = 2000, roundId = randomUUID()) =>
    recordReferralRound(db.manager, {
      userId: referredId,
      roundId,
      lyricId,
      correctInTime: true,
      elapsedMs,
      snippet: 'The quick brown fox jumps over the lazy dog in the field',
    });

  const verify = () =>
    runner.query('UPDATE users SET "emailVerifiedAt" = now() WHERE id = $1', [
      referredId,
    ]);

  const awards = (): Promise<
    Array<{ referredId: string; referrerId: string }>
  > => runner.query('SELECT "referredId", "referrerId" FROM referral_rewards');

  it('awards once to both accounts only after email verification and qualifying rounds', async () => {
    const firstId = randomUUID();
    await play(1, 2000, firstId);
    await play(1, 2000, firstId);
    for (let lyric = 1; lyric < 10; lyric++) await play(lyric);
    await service.awardEligibleReferrals();
    expect(await awards()).toEqual([]);

    await play(10);
    await service.awardEligibleReferrals();
    expect(await awards()).toEqual([]);

    await verify();
    await Promise.all([
      service.awardEligibleReferrals(),
      service.awardEligibleReferrals(),
    ]);
    expect(await awards()).toEqual([{ referredId, referrerId }]);
  });

  it('withholds the award when three correct answers fall below the reading floor', async () => {
    await verify();
    for (let lyric = 1; lyric <= 10; lyric++) await play(lyric);
    for (let lyric = 11; lyric <= 13; lyric++) await play(lyric, 300);
    await service.awardEligibleReferrals();
    expect(await awards()).toEqual([]);
  });

  it('reuses the same referral fixture identifiers across consecutive runs and preserves migration bookkeeping', async () => {
    const fixedReferrerId = '00000000-0000-4000-8000-000000000001';
    const fixedReferredId = '00000000-0000-4000-8000-000000000002';

    const seedFixture = async () => {
      await runner.query('TRUNCATE users CASCADE');
      await runner.query(
        'INSERT INTO users (id, "referredBy") VALUES ($1, NULL), ($2, $1)',
        [fixedReferrerId, fixedReferredId],
      );
      referrerId = fixedReferrerId;
      referredId = fixedReferredId;
    };

    const runFixture = async () => {
      await seedFixture();
      await runner.query(
        'UPDATE users SET "emailVerifiedAt" = now() WHERE id = $1',
        [fixedReferredId],
      );
      for (let lyric = 1; lyric <= 10; lyric++) await play(lyric);
      await service.awardEligibleReferrals();
      return awards();
    };

    const migrationsBefore = await runner.query(
      'SELECT name FROM migrations ORDER BY name',
    );

    const firstRun = await runFixture();
    expect(firstRun).toEqual([
      { referredId: fixedReferredId, referrerId: fixedReferrerId },
    ]);

    const secondRun = await runFixture();
    expect(secondRun).toEqual([
      { referredId: fixedReferredId, referrerId: fixedReferrerId },
    ]);

    const migrationsAfter = await runner.query(
      'SELECT name FROM migrations ORDER BY name',
    );
    expect(migrationsAfter).toEqual(migrationsBefore);
  });
  it('produces the same reward whether verification happens before or after play', async () => {
    const verifyFirstReferrer = randomUUID();
    const verifyFirstReferred = randomUUID();
    await runner.query(
      'INSERT INTO users (id, "referredBy") VALUES ($1, NULL), ($2, $1)',
      [verifyFirstReferrer, verifyFirstReferred],
    );
    await runner.query(
      'UPDATE users SET "emailVerifiedAt" = now() WHERE id = $1',
      [verifyFirstReferred],
    );
    for (let lyric = 1; lyric <= 10; lyric++) {
      await recordReferralRound(db.manager, {
        userId: verifyFirstReferred,
        roundId: randomUUID(),
        lyricId: lyric,
        correctInTime: true,
        elapsedMs: 2000,
        snippet: 'The quick brown fox jumps over the lazy dog in the field',
      });
    }
    await service.awardEligibleReferrals();

    await verify();
    for (let lyric = 1; lyric <= 10; lyric++) await play(lyric);
    await service.awardEligibleReferrals();

    const rows = await awards();
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        { referredId, referrerId },
        { referredId: verifyFirstReferred, referrerId: verifyFirstReferrer },
      ]),
    );
  });

  it('skips unchanged awarded accounts on the next tick', async () => {
    await verify();
    for (let lyric = 1; lyric <= 10; lyric++) await play(lyric);
    await service.awardEligibleReferrals();
    expect(await awards()).toEqual([{ referredId, referrerId }]);

    const querySpy = jest.spyOn(db.manager, 'query');
    await service.awardEligibleReferrals();
    const candidateQueries = querySpy.mock.calls.filter(([sql]) =>
      String(sql).includes('referral_rewards'),
    );
    expect(candidateQueries.length).toBeGreaterThan(0);
    querySpy.mockRestore();

    expect(await awards()).toEqual([{ referredId, referrerId }]);
  });

  it('benchmarks the candidate query with many settled referrals', async () => {
    const settledCount = 200;
    const settledReferrers: string[] = [];
    const settledReferred: string[] = [];
    for (let i = 0; i < settledCount; i++) {
      const referrer = randomUUID();
      const referred = randomUUID();
      settledReferrers.push(referrer);
      settledReferred.push(referred);
      await runner.query(
        'INSERT INTO users (id, "referredBy", "emailVerifiedAt") VALUES ($1, NULL, now()), ($2, $1, now())',
        [referrer, referred],
      );
    }
    await runner.query(
      `INSERT INTO referral_rewards ("referredId", "referrerId")
       SELECT unnest($1::uuid[]), unnest($2::uuid[])`,
      [settledReferred, settledReferrers],
    );

    await verify();
    for (let lyric = 1; lyric <= 10; lyric++) await play(lyric);

    const startedAt = Date.now();
    await service.awardEligibleReferrals();
    const elapsedMs = Date.now() - startedAt;

    const rows = await awards();
    expect(rows).toHaveLength(settledCount + 1);
    expect(rows).toEqual(
      expect.arrayContaining([{ referredId, referrerId }]),
    );
    expect(elapsedMs).toBeLessThan(5000);
  });

  it('counts repeated wins on one song as a single distinct qualifying lyric', async () => {
    await verify();
    const repeatedRoundId = randomUUID();
    await play(1, 2000, repeatedRoundId);
    await play(1, 2000, repeatedRoundId);
    await play(1, 2000, repeatedRoundId);

    const progress = await service.getProgress(referredId);
    expect(progress.distinctQualifyingLyrics).toBe(1);
    expect(progress.requiredDistinctLyrics).toBe(10);
    expect(progress.state).toBe('pending');
    expect(progress.emailVerified).toBe(true);
  });

  it('reports pending progress with verification state before eligibility', async () => {
    await play(1);
    await play(2);

    const progress = await service.getProgress(referredId);
    expect(progress.state).toBe('pending');
    expect(progress.emailVerified).toBe(false);
    expect(progress.distinctQualifyingLyrics).toBe(2);
    expect(progress.requiredDistinctLyrics).toBe(10);
    expect(progress.awarded).toBe(false);
  });

  it('changes a verified eligible fixture to awarded after reconciliation', async () => {
    await verify();
    for (let lyric = 1; lyric <= 10; lyric++) await play(lyric);

    const before = await service.getProgress(referredId);
    expect(before.state).toBe('pending');
    expect(before.emailVerified).toBe(true);
    expect(before.distinctQualifyingLyrics).toBe(10);

    await service.awardEligibleReferrals();

    const after = await service.getProgress(referredId);
    expect(after.state).toBe('awarded');
    expect(after.awarded).toBe(true);
    expect(after.emailVerified).toBe(true);
    expect(await awards()).toEqual([{ referredId, referrerId }]);
  });
});
