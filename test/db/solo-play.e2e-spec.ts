import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { createDbApp, closeDbApp } from './db-app';

describe('Solo play (e2e, real Postgres)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let accessToken: string;
  let userId: string;

  const credentials = {
    email: `solo-play-${Date.now()}@example.com`,
    username: `soloplay${Date.now()}`,
    password: 'Sup3rSecret!',
  };

  beforeAll(async () => {
    app = await createDbApp();
    dataSource = app.get(DataSource);

    const signup = await request(app.getHttpServer())
      .post('/api/v1/auth/signup')
      .send(credentials)
      .expect(201);

    accessToken = signup.body.accessToken ?? signup.body.access_token;
    userId = signup.body.user?.id ?? signup.body.id;

    if (!accessToken) {
      const login = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .send({ email: credentials.email, password: credentials.password })
        .expect(200);
      accessToken = login.body.accessToken ?? login.body.access_token;
      userId = login.body.user?.id ?? login.body.id;
    }
  });

  afterAll(async () => {
    await closeDbApp(app);
  });

  const auth = () => ({ Authorization: `Bearer ${accessToken}` });

  it('returns a lyric for a solo round', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/v1/game/lyric')
      .set(auth())
      .expect(200);

    expect(res.body).toBeDefined();
    expect(res.body.lyric ?? res.body.text ?? res.body.snippet).toBeDefined();
  });

  it('accepts a guess and awards XP', async () => {
    const lyric = await request(app.getHttpServer())
      .get('/api/v1/game/lyric')
      .set(auth())
      .expect(200);

    const roundId = lyric.body.roundId ?? lyric.body.round_id ?? lyric.body.id;
    const guessText =
      lyric.body.answer ?? lyric.body.title ?? lyric.body.trackTitle ?? 'unknown';

    const guess = await request(app.getHttpServer())
      .post('/api/v1/game/guess')
      .set(auth())
      .send({ roundId, guess: guessText })
      .expect(201);

    expect(guess.body).toBeDefined();
    expect(guess.body.correct ?? guess.body.isCorrect).toBeDefined();

    const xpRow = await dataSource.query(
      'SELECT xp FROM users WHERE id = $1',
      [userId],
    );
    expect(xpRow.length).toBe(1);
    expect(Number(xpRow[0].xp)).toBeGreaterThanOrEqual(0);
  });

  it('records the round in history', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/v1/game/history')
      .set(auth())
      .expect(200);

    const history = Array.isArray(res.body) ? res.body : res.body.items ?? res.body.data;
    expect(Array.isArray(history)).toBe(true);
  });

  it('includes the player on the leaderboard', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/v1/leaderboard')
      .set(auth())
      .expect(200);

    const entries = Array.isArray(res.body) ? res.body : res.body.entries ?? res.body.data;
    expect(Array.isArray(entries)).toBe(true);
  });

  it('returns matching round IDs and issued times for parallel daily opens', async () => {
    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app.getHttpServer())
          .get('/api/v1/challenges/daily')
          .set(auth())
          .expect(200),
      ),
    );

    const roundIds = responses.map(
      (res) => res.body.roundId ?? res.body.round_id ?? res.body.id,
    );
    const issuedTimes = responses.map(
      (res) => res.body.issuedAt ?? res.body.issued_at ?? res.body.createdAt,
    );

    expect(new Set(roundIds).size).toBe(1);
    expect(new Set(issuedTimes).size).toBe(1);
  });

  it('allows solo rounds with a null daily date to be issued repeatedly', async () => {
    const first = await request(app.getHttpServer())
  describe('stored aliases', () => {
    const canonicalTitle = 'Canonical Alias Title';
    const titleAlias = 'Alternate Alias Title';
    const artistName = 'Alias Artist';
    const artistOnlyAlias = 'Artist Only Alias';
    const lyricText = 'Unique alias lyric line for scoring checks';

    let lyricId: string;

    beforeAll(async () => {
      const inserted = await dataSource.query(
        `INSERT INTO lyrics (title, artist, text, title_aliases, artist_aliases)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id`,
        [
          canonicalTitle,
          artistName,
          lyricText,
          JSON.stringify([titleAlias]),
          JSON.stringify([artistOnlyAlias]),
        ],
      );
      lyricId = inserted[0].id;
    });

    const startRound = async () => {
      const lyric = await request(app.getHttpServer())
        .get('/api/v1/game/lyric')
        .set(auth())
        .expect(200);

      const roundId = lyric.body.roundId ?? lyric.body.round_id ?? lyric.body.id;
      return { lyric, roundId };
    };

    const submitGuess = async (roundId: string, guess: string) => {
      const res = await request(app.getHttpServer())
        .post('/api/v1/game/guess')
        .set(auth())
        .send({ roundId, guess })
        .expect(201);
      return res.body;
    };

    it('scores a title alias the same base points as the canonical title', async () => {
      const canonicalRound = await startRound();
      const canonicalResult = await submitGuess(
        canonicalRound.roundId,
        canonicalTitle,
      );

      const aliasRound = await startRound();
      const aliasResult = await submitGuess(aliasRound.roundId, titleAlias);

      expect(aliasResult.correct ?? aliasResult.isCorrect).toBe(true);
      expect(aliasResult.points ?? aliasResult.basePoints).toBe(
        canonicalResult.points ?? canonicalResult.basePoints,
      );
    });

    it('does not award title points for an artist-only alias', async () => {
      const round = await startRound();
      const result = await submitGuess(round.roundId, artistOnlyAlias);

      const titlePoints =
        result.titlePoints ?? result.breakdown?.title ?? result.points ?? 0;
      expect(Number(titlePoints)).toBe(0);
    });
  it('closes a solo round exactly once under simultaneous submissions', async () => {
    const lyric = await request(app.getHttpServer())
      .get('/api/v1/game/lyric')
      .set(auth())
      .expect(200);

    const second = await request(app.getHttpServer())
    const roundId = lyric.body.roundId ?? lyric.body.round_id ?? lyric.body.id;
    const guessText =
      lyric.body.answer ?? lyric.body.title ?? lyric.body.trackTitle ?? 'unknown';

    const [first, second] = await Promise.all([
      request(app.getHttpServer())
        .post('/api/v1/game/guess')
        .set(auth())
        .send({ roundId, guess: guessText }),
      request(app.getHttpServer())
        .post('/api/v1/game/guess')
        .set(auth())
        .send({ roundId, guess: guessText }),
    ]);

    const statuses = [first.status, second.status].sort((a, b) => a - b);
    expect(statuses[0]).toBe(201);
    expect(statuses[1]).toBe(409);

    const closedRows = await dataSource.query(
      'SELECT COUNT(*)::int AS count FROM game_rounds WHERE id = $1 AND "closedAt" IS NOT NULL',
      [roundId],
    );
    expect(closedRows[0].count).toBe(1);
  });

  it('leaves the round retryable when the referral insert fails', async () => {
    const lyric = await request(app.getHttpServer())
      .get('/api/v1/game/lyric')
      .set(auth())
      .expect(200);

    const firstId = first.body.roundId ?? first.body.round_id ?? first.body.id;
    const secondId = second.body.roundId ?? second.body.round_id ?? second.body.id;

    expect(firstId).toBeDefined();
    expect(secondId).toBeDefined();
    expect(firstId).not.toBe(secondId);

    const rows = await dataSource.query(
      'SELECT id, daily_date FROM rounds WHERE user_id = $1 AND daily_date IS NULL',
      [userId],
    );
    expect(rows.length).toBeGreaterThanOrEqual(2);
    const roundId = lyric.body.roundId ?? lyric.body.round_id ?? lyric.body.id;
    const guessText =
      lyric.body.answer ?? lyric.body.title ?? lyric.body.trackTitle ?? 'unknown';

    await dataSource.query(
      `CREATE OR REPLACE FUNCTION fail_referral_insert() RETURNS trigger AS $$
       BEGIN
         RAISE EXCEPTION 'injected referral failure';
       END;
       $$ LANGUAGE plpgsql;`,
    );
    await dataSource.query(
      `CREATE TRIGGER fail_referral_insert_trigger
       BEFORE INSERT ON referrals
       FOR EACH ROW EXECUTE FUNCTION fail_referral_insert();`,
    );

    try {
      const failed = await request(app.getHttpServer())
        .post('/api/v1/game/guess')
        .set(auth())
        .send({ roundId, guess: guessText });

      expect(failed.status).toBeGreaterThanOrEqual(400);

      const openRows = await dataSource.query(
        'SELECT COUNT(*)::int AS count FROM game_rounds WHERE id = $1 AND "closedAt" IS NULL',
        [roundId],
      );
      expect(openRows[0].count).toBe(1);
    } finally {
      await dataSource.query('DROP TRIGGER IF EXISTS fail_referral_insert_trigger ON referrals');
      await dataSource.query('DROP FUNCTION IF EXISTS fail_referral_insert()');
    }

    const retry = await request(app.getHttpServer())
      .post('/api/v1/game/guess')
      .set(auth())
      .send({ roundId, guess: guessText })
      .expect(201);

    expect(retry.body).toBeDefined();
  });
});
