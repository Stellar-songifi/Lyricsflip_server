import { randomUUID } from 'node:crypto';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DataSource, QueryRunner } from 'typeorm';
import {
  GameSession,
  GameSessionStatus,
} from '../../src/game-sessions/entities/game-session.entity';
import { Lyrics } from '../../src/lyrics/entities/lyrics.entity';
import { CreateTournamentsAndSocialQueue1794300000005 } from '../../src/migrations/1794300000005-CreateTournamentsAndSocialQueue';
import { AddTournamentMatchFinishReason1795100000001 } from '../../src/migrations/1795100000001-AddTournamentMatchFinishReason';
import { QuickMatchOperationsAndBracketRevisions1795100000003 } from '../../src/migrations/1795100000003-QuickMatchOperationsAndBracketRevisions';
import { InboxQueueStateAndSchedulerDueTime1795100000004 } from '../../src/migrations/1795100000004-InboxQueueStateAndSchedulerDueTime';
import { UserBlock } from '../../src/moderation/user-block.entity';
import { RealtimeEvent } from '../../src/realtime/realtime.events';
import { SocialService } from '../../src/social/social.service';
import { TournamentsService } from '../../src/tournaments/tournaments.service';
import { User } from '../../src/users/entities/user.entity';
import { truncateAll } from './db-app';

describe('Tournament and social flows', () => {
  const schema = `social_test_${randomUUID().replaceAll('-', '')}`;
  let db: DataSource;
  let runner: QueryRunner;
  let events: EventEmitter2;
  let tournaments: TournamentsService;
  let social: SocialService;
  let players: string[];

  beforeAll(async () => {
    db = await new DataSource({
      type: 'postgres',
      url:
        process.env.DATABASE_URL ??
        'postgres://postgres:postgres@localhost:5432/test',
      schema,
      extra: { options: `-c search_path=${schema},public` },
      entities: [User, GameSession, Lyrics, UserBlock],
    }).initialize();
    runner = db.createQueryRunner();
    await runner.query(`CREATE SCHEMA "${schema}"`);
    await runner.query(`
      CREATE FUNCTION generate_referral_code() RETURNS varchar(16)
      LANGUAGE sql VOLATILE AS $$ SELECT substr(md5(gen_random_uuid()::text), 1, 16)::varchar(16) $$
    `);
    await db.synchronize();
    await new CreateTournamentsAndSocialQueue1794300000005().up(runner);
    await new AddTournamentMatchFinishReason1795100000001().up(runner);
    await new QuickMatchOperationsAndBracketRevisions1795100000003().up(runner);
    await new InboxQueueStateAndSchedulerDueTime1795100000004().up(runner);
    events = new EventEmitter2();
    tournaments = new TournamentsService(db, events);
    social = new SocialService(db, events);

    const users = db.getRepository(User);
    players = [];
    for (let i = 0; i < 8; i++) {
      const user = await users.save(
        users.create({
          username: `player${i}`,
          email: `player${i}@example.test`,
          passwordHash: 'test-hash',
          referralCode: `player-${i}`,
        }),
      );
      players.push(user.id);
    }
    const lyrics = db.getRepository(Lyrics);
    await lyrics.save(
      lyrics.create({
        artist: 'Test Artist',
        songTitle: 'Sample Song',
        lyricSnippet: 'A shared lyric',
        decade: '2000s',
        source: 'test',
      }),
    );
  });

  afterAll(async () => {
    if (!runner) return;
    await runner.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await runner.release();
    await db.destroy();
  });

  async function start(count: number) {
    const tournament = await tournaments.create(
      'Weekend bracket',
      8,
      new Date(Date.now() + 60_000),
    );
    for (const userId of players.slice(0, count)) {
      await tournaments.register(tournament.id, userId);
    }
    await runner.query(
      'UPDATE tournaments SET "startsAt" = now() WHERE id = $1',
      [tournament.id],
    );
    await tournaments.processDue();
    return tournament.id;
  }

  it('advances eight players automatically and exposes all seven results', async () => {
    const changes = jest.fn();
    events.on(RealtimeEvent.TOURNAMENT_BRACKET_UPDATED, changes);
    const id = await start(8);
    await expect(tournaments.register(id, players[0])).rejects.toMatchObject({
      status: 409,
    });

    for (let round = 1; round <= 3; round++) {
      const bracket = await tournaments.bracket(id);
      const active = bracket.matches.filter((match) => match.round === round);
      expect(active).toHaveLength(2 ** (3 - round));
      for (const match of active) {
        expect(match.sessionId).toBeTruthy();
        expect(match).not.toHaveProperty('firstPoints');
        const [first, second] = await Promise.all([
          tournaments.question(id, match.id, match.firstId!),
          tournaments.question(id, match.id, match.secondId!),
        ]);
        expect(first).toEqual(second);
        expect(first).not.toHaveProperty('songTitle');
        await Promise.all([
          tournaments.guess(id, match.id, match.firstId!, 'Sample Song'),
          tournaments.guess(id, match.id, match.secondId!, 'Wrong'),
        ]);
      }
    }
    const bracket = await tournaments.bracket(id);
    expect(bracket).toMatchObject({
      status: 'completed',
      winnerId: players[0],
    });
    expect(bracket.matches).toHaveLength(7);
    for (const match of bracket.matches) {
      expect(match.winnerId).toBe(match.firstId);
      expect(match.firstPoints).toBeGreaterThan(0);
      expect(match.secondPoints).toBe(0);
      const session = await db
        .getRepository(GameSession)
        .findOneByOrFail({ id: match.sessionId! });
      expect(session).toMatchObject({
        status: GameSessionStatus.COMPLETED,
        winnerId: match.winnerId,
      });
    }
    expect(changes).toHaveBeenCalledWith({ tournamentId: id, players });
    events.off(RealtimeEvent.TOURNAMENT_BRACKET_UPDATED, changes);
  });

  it('assigns a bye without creating a session', async () => {
    const id = await start(3);
    const bracket = await tournaments.bracket(id);
    expect(
      bracket.matches.find((match) => match.round === 1 && !match.secondId),
    ).toMatchObject({ winnerId: players[0], sessionId: null });
  });

  it('closes an expired match and advances a player who answered in time', async () => {
    const id = await start(2);
    const [match] = (await tournaments.bracket(id)).matches;
    await tournaments.guess(id, match.id, match.secondId!, 'Sample Song');
    await runner.query(
      'UPDATE tournament_matches SET "deadline" = now() WHERE id = $1',
      [match.id],
    );
    await expect(
      tournaments.guess(id, match.id, match.firstId!, 'Sample Song'),
    ).rejects.toMatchObject({ status: 409 });
    await tournaments.processDue();
    await expect(tournaments.bracket(id)).resolves.toMatchObject({
      status: 'completed',
      winnerId: match.secondId,
    });
  });

  it('rejects friendship requests and excludes blocked players from actual matchmaking', async () => {
    const [first, second, third] = players;
    await social.requestFriend(first, second);
    await db.manager.insert(UserBlock, { blockerId: second, blockedId: first });
    const neutral = { status: 403, message: 'This interaction is unavailable' };
    await expect(social.requestFriend(first, second)).rejects.toMatchObject(
      neutral,
    );
    await expect(social.requestFriend(second, first)).rejects.toMatchObject(
      neutral,
    );
    await expect(social.acceptFriend(second, first)).rejects.toMatchObject(
      neutral,
    );
    await expect(social.enqueue(first)).resolves.toMatchObject({ sessionId: null });
    await expect(social.enqueue(second)).resolves.toMatchObject({ sessionId: null });
    const { sessionId } = await social.enqueue(third);
    expect(sessionId).toBeTruthy();
    const match = await db.getRepository(GameSession).findOneOrFail({
      where: { id: sessionId! },
      relations: { player: true },
    });
    expect(match.player.id).toBe(first);
    expect(match.playerTwoId).toBe(third);
    await expect(social.enqueue(second)).resolves.toMatchObject({ sessionId: null });
  });

  it('reports a fixed queue deadline and purges a lone entry without new joins (R4-067)', async () => {
    const lone = players[6];
    const first = await social.enqueue(lone);
    expect(first.sessionId).toBeNull();
    expect(first.expiresAt).toBeTruthy();
    const again = await social.enqueue(lone);
    expect(again.expiresAt).toBe(first.expiresAt);
    await expect(social.queueStatus(lone)).resolves.toMatchObject({
      state: 'waiting',
      queued: true,
      expiresAt: first.expiresAt,
    });

    await db.query(
      `UPDATE quick_match_queue SET "joinedAt" = now() - interval '6 minutes' WHERE "userId" = $1`,
      [lone],
    );
    await social.purgeExpiredQueue();
    const rows = await db.query(
      'SELECT 1 FROM quick_match_queue WHERE "userId" = $1',
      [lone],
    );
    expect(rows).toHaveLength(0);
    await expect(social.queueStatus(lone)).resolves.toMatchObject({
      state: 'expired',
      queued: false,
      expiresAt: null,
    });
  });

  it('filters friendships by direction and pages equal-time rows exactly once (R4-068)', async () => {
    const me = players[7];
    const others = players.slice(3, 7);
    await db.query('DELETE FROM friendships WHERE $1 IN ("firstId", "secondId")', [me]);
    for (const [i, other] of others.entries()) {
      const [firstId, secondId] = me < other ? [me, other] : [other, me];
      await db.query(
        `INSERT INTO friendships ("firstId", "secondId", "requesterId", status, "createdAt")
         VALUES ($1, $2, $3, $4, '2026-01-01T00:00:00.123456Z')`,
        [firstId, secondId, i < 3 ? other : me, i === 2 ? 'accepted' : 'pending'],
      );
    }

    const incoming = await social.listFriends(me, {
      status: 'pending',
      direction: 'incoming',
    });
    expect(incoming.items.map((r) => r.id).sort()).toEqual(
      others.slice(0, 2).sort(),
    );
    expect(incoming.items.every((r) => r.incoming && r.status === 'pending')).toBe(true);

    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await social.listFriends(me, { limit: 1, cursor });
      seen.push(...page.items.map((r) => r.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toHaveLength(others.length);
    expect(new Set(seen).size).toBe(others.length);
    expect([...seen].sort()).toEqual([...others].sort());
  });

  it('reuses identical tournament fixture identifiers across consecutive runs and preserves migration bookkeeping', async () => {
    const migrationsTable = 'migrations';
    const migrationsBefore = await runner.query(
      `SELECT * FROM "${migrationsTable}" ORDER BY id`,
    );
    expect(migrationsBefore.length).toBeGreaterThan(0);

    const runFixture = async () => {
      const tournament = await tournaments.create(
        'Weekend bracket',
        8,
        new Date(Date.now() + 60_000),
      );
      for (const userId of players.slice(0, 2)) {
        await tournaments.register(tournament.id, userId);
      }
      await runner.query(
        'UPDATE tournaments SET "startsAt" = now() WHERE id = $1',
        [tournament.id],
      );
      await tournaments.processDue();
      const bracket = await tournaments.bracket(tournament.id);
      return {
        tournamentId: tournament.id,
        matchIds: bracket.matches.map((match) => match.id).sort(),
        sessionIds: bracket.matches
          .map((match) => match.sessionId)
          .filter((id): id is string => Boolean(id))
          .sort(),
      };
    };

    const firstRun = await runFixture();
    await truncateAll(db);

    const migrationsAfter = await runner.query(
      `SELECT * FROM "${migrationsTable}" ORDER BY id`,
    );
    expect(migrationsAfter).toEqual(migrationsBefore);

    const secondRun = await runFixture();
    expect(secondRun).toEqual(firstRun);

    const migrationsFinal = await runner.query(
      `SELECT * FROM "${migrationsTable}" ORDER BY id`,
    );
    expect(migrationsFinal).toEqual(migrationsBefore);
  });
  it('returns the original session to a retried enqueue and keeps a third player queued (R4-065)', async () => {
    const [, , , a, b, c] = players;
    await db.query('DELETE FROM quick_match_queue');
    await expect(social.enqueue(a, 'op-a')).resolves.toMatchObject({ sessionId: null });
    const paired = await social.enqueue(b, 'op-b');
    expect(paired.sessionId).toBeTruthy();

    // b's response was lost; the retry with the same key gets the same session.
    await expect(social.enqueue(b, 'op-b')).resolves.toEqual({
      sessionId: paired.sessionId,
      expiresAt: null,
    });
    // a retrying its own join also gets the session instead of re-queueing.
    await expect(social.enqueue(a, 'op-a')).resolves.toMatchObject({
      sessionId: paired.sessionId,
    });

    // c waits: neither a nor b went back into circulation.
    await expect(social.enqueue(c, 'op-c')).resolves.toMatchObject({ sessionId: null });
    const queued = await db.query('SELECT "userId" FROM quick_match_queue');
    expect(queued.map((r: { userId: string }) => r.userId)).toEqual([c]);
  });

  it('reports the session to a player reconnecting after pairing, without re-queueing (R4-064)', async () => {
    const [, , , a, b] = players;
    await db.query('DELETE FROM quick_match_queue');
    await db.query('DELETE FROM quick_match_pairings');
    await social.enqueue(a);
    const { sessionId } = await social.enqueue(b);
    expect(sessionId).toBeTruthy();

    await expect(social.queueStatus(a)).resolves.toEqual({
      state: 'matched',
      queued: false,
      sessionId,
      expiresAt: null,
    });
    await social.queueStatus(a);
    const queued = await db.query('SELECT 1 FROM quick_match_queue');
    expect(queued).toHaveLength(0);
  });

  it('pairs compatible categories and keeps an incompatible earlier entry in place (R4-066)', async () => {
    const [, , , a, b, c] = players;
    await db.query('DELETE FROM quick_match_queue');
    await expect(social.enqueue(a, undefined, 'Pop')).resolves.toMatchObject({ sessionId: null });
    await expect(social.enqueue(b, undefined, 'rock')).resolves.toMatchObject({ sessionId: null });
    const { sessionId } = await social.enqueue(c, undefined, 'Rock');
    expect(sessionId).toBeTruthy();
    const session = await db.getRepository(GameSession).findOneByOrFail({ id: sessionId! });
    expect(session.category).toBe('Rock');
    const queued = await db.query('SELECT "userId" FROM quick_match_queue');
    expect(queued.map((r: { userId: string }) => r.userId)).toEqual([a]);
  });
});
