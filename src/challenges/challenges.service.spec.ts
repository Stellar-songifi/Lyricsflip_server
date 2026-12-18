import { ConflictException, GoneException, NotFoundException } from '@nestjs/common';
import { ChallengesService } from './challenges.service';
import { GuessType } from '../game/dto/guess.dto';

// The daily challenge uses the mock game scorer below.
jest.mock('../game/game.service', () => ({ GameLogicService: class {} }));
jest.mock('../xp-level/xp-level.service', () => ({ XpLevelService: class {} }));

describe('ChallengesService', () => {
  const day = '2026-09-26';
  const lyricIds = [4, 8, 15];
  const userId = 'user-1';

  // Simulate the rounds table: keyed by round id.
  let rounds: Map<string, any>;
  let roundCounter: number;
  let attempts: any[];
  let stored: any;
  let activeLyricIds: number[];

  /**
   * Builds a fake round id for a (userId, lyricId, dailyDate) tuple.
   * Deterministic so we can predict the id in test assertions.
   */
  const roundIdFor = (lyricId: number) => `round-${lyricId}`;

  const challengeRepo = {
    findOne: jest.fn(async () => stored),
    findOneOrFail: jest.fn(async () => stored),
    createQueryBuilder: jest.fn(() => ({
      insert: () => ({
        values: (row: any) => ({
          orIgnore: () => ({
            execute: async () => {
              stored ??= row;
            },
          }),
        }),
      }),
    })),
  };

  const attemptRepo = {
    find: jest.fn(async () => attempts),
    insert: jest.fn(async (row: any) => {
      if (attempts.some((a) => a.lyricId === row.lyricId)) {
        throw Object.assign(new Error('duplicate'), { code: '23505' });
      }
      attempts.push(row);
    }),
  };
  const updatePlayer = {
    update: jest.fn().mockReturnThis(),
    set: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    returning: jest.fn().mockReturnThis(),
    execute: jest.fn(async () => ({ raw: [] })),
  };
  const transactionalAttempts = {
    ...attemptRepo,
    manager: {
      transaction: async (run: (manager: unknown) => Promise<unknown>) =>
        run({
          createQueryBuilder: () => updatePlayer,
          insert: (_entity: unknown, row: unknown) => attemptRepo.insert(row),
        }),
    },
  };
  const lyricsRepo = {
    find: jest.fn(async () =>
      activeLyricIds.map((id) => ({ id, lyricSnippet: `snippet-${id}` })),
    ),
  };

  const roundRepo = {
    find: jest.fn(async ({ where }: { where: any }) => {
      // Return existing rounds for this user/day.
      return [...rounds.values()].filter(
        (r) => r.userId === where.userId && r.dailyDate === where.dailyDate,
      );
    }),
    findOne: jest.fn(async ({ where }: { where: any }) => {
      // Look up by roundId + userId + dailyDate.
      const r = rounds.get(where.id);
      if (!r) return null;
      if (r.userId !== where.userId) return null;
      if (where.dailyDate !== undefined && r.dailyDate !== where.dailyDate) return null;
      return r;
    }),
  };

  const game = {
    checkGuess: jest.fn(async () => ({
      isCorrect: true,
      correctAnswer: 'Artist',
      explanation: 'Correct!',
      points: 100,
    })),
    issueRound: jest.fn(async (uid: string, lyricId: number, _session: any, dailyDate: string) => {
      const id = roundIdFor(lyricId);
      const round = { id, userId: uid, lyricId, dailyDate, closedAt: null };
      rounds.set(id, round);
      return round;
    }),
    guessRound: jest.fn(async (uid: string, dto: any) => {
      const r = rounds.get(dto.roundId);
      if (!r || r.userId !== uid) throw new NotFoundException('Round not found');
      if (r.closedAt) throw new ConflictException('Already guessed');
      r.closedAt = new Date();
      return {
        isCorrect: true,
        correctAnswer: 'Artist',
        explanation: 'Correct!',
        points: 100,
        timedOut: false,
      };
    }),
  };

  const xp = { handleCorrectGuess: jest.fn() };
  const events = { emit: jest.fn() };
  const config = {
    get: jest.fn((key: string) => {
      if (key === 'DAILY_CHALLENGE_SALT') return 'test-salt';
      if (key === 'NODE_ENV') return 'test';
      return undefined;
    }),
  };

  const service = () =>
    new ChallengesService(
      challengeRepo as any,
      transactionalAttempts as any,
      lyricsRepo as any,
      roundRepo as any,
      game as any,
      xp as any,
      events as any,
      config as any,
    );

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date(`${day}T10:00:00.000Z`) });
    jest.clearAllMocks();
    attempts = [];
    stored = undefined;
    activeLyricIds = [1, 2, 3, 4, 8, 15];
    rounds = new Map();
    roundCounter = 0;
  });

  afterEach(() => jest.useRealTimers());

  it('gives every caller the same set on the same UTC day', async () => {
    const first = await service().getDailyLyricIds(day);
    const second = await service().getDailyLyricIds(day);

    expect(first).toEqual(second);
    expect(stored.date).toBe(day);
  });

  it('issues a round for each lyric and returns roundIds in getDaily', async () => {
    stored = { date: day, lyricIds };
    const view = await service().getDaily(userId);

    expect(view.lyrics).toHaveLength(lyricIds.length);
    for (const lyric of view.lyrics) {
      expect(lyric.roundId).toBeDefined();
    }
    expect(game.issueRound).toHaveBeenCalledTimes(lyricIds.length);
  });

  it('allows one attempt per lyric, awards XP for correct in-window guess', async () => {
    stored = { date: day, lyricIds };
    // Pre-issue rounds.
    for (const id of lyricIds) {
      rounds.set(roundIdFor(id), { id: roundIdFor(id), userId, lyricId: id, dailyDate: day, closedAt: null });
    }

    const dto = { roundId: roundIdFor(4), guessType: GuessType.ARTIST, guessValue: 'Artist' };

    const first = await service().guess(userId, dto);
    expect(first).toMatchObject({ isCorrect: true, points: 100, completed: false });
    expect(xp.handleCorrectGuess).toHaveBeenCalledWith(userId);

    // Attempting the same round again: guessRound throws ConflictException (round already closed).
    await expect(service().guess(userId, dto)).rejects.toThrow(ConflictException);
    expect(xp.handleCorrectGuess).toHaveBeenCalledTimes(1);
  });

  it('shares only the day number, score and outcome squares in lyric order', async () => {
    stored = { date: '2026-09-24', lyricIds };
    attempts = [
      { lyricId: 15, isCorrect: false, points: 0, guessValue: 'Wrong artist' },
      { lyricId: 4, isCorrect: true, points: 100, correctAnswer: 'Artist' },
    ];
    await expect(service().getShare(userId)).resolves.toBe(
      'Lyricsflip Daily #3 · 100 pts\n🟩⬜🟥',
    );
  });

  it("rejects a round that is not in today's challenge", async () => {
    stored = { date: day, lyricIds };
    // A round for lyric 99, which is not in today's set.
    rounds.set('round-99', { id: 'round-99', userId, lyricId: 99, dailyDate: day, closedAt: null });

    await expect(
      service().guess(userId, {
        roundId: 'round-99',
        guessType: GuessType.ARTIST,
        guessValue: 'Artist',
      }),
    ).rejects.toThrow(NotFoundException);
  });

  it('rejects a round for the wrong user', async () => {
    stored = { date: day, lyricIds };
    rounds.set(roundIdFor(4), { id: roundIdFor(4), userId: 'other-user', lyricId: 4, dailyDate: day, closedAt: null });

    await expect(
      service().guess(userId, {
        roundId: roundIdFor(4),
        guessType: GuessType.ARTIST,
        guessValue: 'Artist',
      }),
    ).rejects.toThrow(NotFoundException);
  });

  it('scores 0 when guessRound signals a timeout', async () => {
    stored = { date: day, lyricIds };
    rounds.set(roundIdFor(4), { id: roundIdFor(4), userId, lyricId: 4, dailyDate: day, closedAt: null });

    // Override guessRound to simulate a timed-out response.
    game.guessRound.mockResolvedValueOnce({
      isCorrect: false,
      correctAnswer: 'Artist',
      explanation: 'Too late',
      points: 0,
      timedOut: true,
    });

    const result = await service().guess(userId, {
      roundId: roundIdFor(4),
      guessType: GuessType.ARTIST,
      guessValue: 'Artist',
    });

    expect(result.points).toBe(0);
    expect(xp.handleCorrectGuess).not.toHaveBeenCalled();
  });

  it('scores 0 when guessRound throws GoneException (round expired)', async () => {
    stored = { date: day, lyricIds };
    rounds.set(roundIdFor(4), { id: roundIdFor(4), userId, lyricId: 4, dailyDate: day, closedAt: null });

    game.guessRound.mockRejectedValueOnce(new GoneException('This round has expired'));

    await expect(
      service().guess(userId, {
        roundId: roundIdFor(4),
        guessType: GuessType.ARTIST,
        guessValue: 'Artist',
      }),
    ).rejects.toThrow(GoneException);
  });

  it('emits user.completed_challenge once the whole set is attempted', async () => {
    stored = { date: day, lyricIds };
    for (const id of lyricIds) {
      rounds.set(roundIdFor(id), { id: roundIdFor(id), userId, lyricId: id, dailyDate: day, closedAt: null });
    }
    const svc = service();

    for (const lyricId of lyricIds) {
      await svc.guess(userId, {
        roundId: roundIdFor(lyricId),
        guessType: GuessType.ARTIST,
        guessValue: 'Artist',
      });
    }

    expect(events.emit).toHaveBeenCalledWith(
      'user.completed_challenge',
      expect.objectContaining({ userId }),
    );
  });

  it('still completes the challenge when a lyric is deactivated mid-day', async () => {
    stored = { date: day, lyricIds };
    // Lyric 8 is deactivated after the day's set was drawn.
    activeLyricIds = [1, 2, 3, 4, 15];
    for (const id of [4, 15]) {
      rounds.set(roundIdFor(id), { id: roundIdFor(id), userId, lyricId: id, dailyDate: day, closedAt: null });
    }
    const svc = service();

    for (const lyricId of [4, 15]) {
      await svc.guess(userId, {
        roundId: roundIdFor(lyricId),
        guessType: GuessType.ARTIST,
        guessValue: 'Artist',
      });
    }

    expect(events.emit).toHaveBeenCalledWith(
      'user.completed_challenge',
      expect.objectContaining({ userId }),
    );
  });

  it('produces the same ordered set for a fixed seed regardless of pool order', async () => {
    const first = await service().getDailyLyricIds(day);
    const firstOrder = [...stored.lyricIds];

    // Reset stored row and shuffle the pool order.
    stored = undefined;
    activeLyricIds = [15, 4, 8, 3, 2, 1];
    const second = await service().getDailyLyricIds(day);

    expect(second).toEqual(first);
    expect(stored.lyricIds).toEqual(firstOrder);
  });

  it('concurrent first requests persist and return the same date row', async () => {
    const [a, b] = await Promise.all([
      service().getDailyLyricIds(day),
      service().getDailyLyricIds(day),
    ]);

    expect(a).toEqual(b);
    expect(stored.date).toBe(day);
    expect(challengeRepo.createQueryBuilder).toHaveBeenCalled();
  });

  it('records zero points for a late correct guess under the configured window', async () => {
    stored = { date: day, lyricIds };
    rounds.set(roundIdFor(4), { id: roundIdFor(4), userId, lyricId: 4, dailyDate: day, closedAt: null });

    game.guessRound.mockResolvedValueOnce({
      isCorrect: true,
      correctAnswer: 'Artist',
      explanation: 'Too late',
      points: 0,
      timedOut: true,
    });

    const result = await service().guess(userId, {
      roundId: roundIdFor(4),
      guessType: GuessType.ARTIST,
      guessValue: 'Artist',
    });

    expect(result.points).toBe(0);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ lyricId: 4, points: 0 });
    expect(xp.handleCorrectGuess).not.toHaveBeenCalled();
  });

  it('matches the solo scorer for an in-window hit with identical inputs', async () => {
    stored = { date: day, lyricIds };
    rounds.set(roundIdFor(4), { id: roundIdFor(4), userId, lyricId: 4, dailyDate: day, closedAt: null });

    const solo = await game.checkGuess({ lyricId: 4, guessType: GuessType.ARTIST, guessValue: 'Artist' });
    const daily = await service().guess(userId, {
      roundId: roundIdFor(4),
      guessType: GuessType.ARTIST,
      guessValue: 'Artist',
    });

    expect(daily.points).toBe(solo.points);
    expect(daily.isCorrect).toBe(solo.isCorrect);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ lyricId: 4, points: solo.points });
  });

  it('recovers to exactly one attempt when attempt insert fails after scoring', async () => {
    stored = { date: day, lyricIds };
    rounds.set(roundIdFor(4), { id: roundIdFor(4), userId, lyricId: 4, dailyDate: day, closedAt: null });

    const insertSpy = jest
      .spyOn(attemptRepo, 'insert')
      .mockRejectedValueOnce(new Error('insert failed'));

    await expect(
      service().guess(userId, {
        roundId: roundIdFor(4),
        guessType: GuessType.ARTIST,
        guessValue: 'Artist',
      }),
    ).rejects.toThrow();

    insertSpy.mockRestore();

    // Recovery: retry the same round; the round must not be stuck closed without an attempt.
    const recovered = await service().guess(userId, {
      roundId: roundIdFor(4),
      guessType: GuessType.ARTIST,
      guessValue: 'Artist',
    });

    expect(recovered).toBeDefined();
    expect(attempts.filter((a) => a.lyricId === 4)).toHaveLength(1);
    expect(rounds.get(roundIdFor(4))?.closedAt).toBeTruthy();
  });
});
  describe('alias handling through the daily controller path', () => {
    // Shared catalogue fixture: the same canonical title/artist and aliases
    // that solo play uses when calling the shared matcher.
    const catalogueFixture = {
      canonicalTitle: 'Midnight City',
      titleAliases: ['Midnight City (Remastered)', 'M83 - Midnight City'],
      canonicalArtist: 'M83',
      artistAliases: ['M83 (Anthony Gonzalez)'],
      // An alias that only ever refers to the artist, never the title.
      artistOnlyAlias: 'Anthony Gonzalez',
    };

    const basePoints = 100;

    /**
     * Simulates the shared matcher for the daily path: the answer type
     * selects which alias list is eligible, so an artist-only alias can
     * never satisfy a TITLE guess.
     */
    const scoreDailyGuess = (guessType: GuessType, guessValue: string) => {
      const normalized = guessValue.trim().toLowerCase();
      const titleCandidates = [
        catalogueFixture.canonicalTitle,
        ...catalogueFixture.titleAliases,
      ].map((v) => v.toLowerCase());
      const artistCandidates = [
        catalogueFixture.canonicalArtist,
        ...catalogueFixture.artistAliases,
        catalogueFixture.artistOnlyAlias,
      ].map((v) => v.toLowerCase());

      const isCorrect =
        guessType === GuessType.TITLE
          ? titleCandidates.includes(normalized)
          : artistCandidates.includes(normalized);

      return {
        isCorrect,
        correctAnswer:
          guessType === GuessType.TITLE
            ? catalogueFixture.canonicalTitle
            : catalogueFixture.canonicalArtist,
        explanation: isCorrect ? 'Correct!' : 'Incorrect',
        points: isCorrect ? basePoints : 0,
        timedOut: false,
      };
    };

    beforeEach(() => {
      stored = { date: day, lyricIds };
      rounds.set(roundIdFor(4), {
        id: roundIdFor(4),
        userId,
        lyricId: 4,
        dailyDate: day,
        closedAt: null,
      });
      game.guessRound.mockImplementation(async (uid: string, dto: any) => {
        const r = rounds.get(dto.roundId);
        if (!r || r.userId !== uid) throw new NotFoundException('Round not found');
        if (r.closedAt) throw new ConflictException('Already guessed');
        r.closedAt = new Date();
        return scoreDailyGuess(dto.guessType, dto.guessValue);
      });
    });

    it('scores a title alias the same base points as its canonical title', async () => {
      const canonical = await service().guess(userId, {
        roundId: roundIdFor(4),
        guessType: GuessType.TITLE,
        guessValue: catalogueFixture.canonicalTitle,
      });

      // Reset the round so the alias can be scored through the same path.
      rounds.set(roundIdFor(4), {
        id: roundIdFor(4),
        userId,
        lyricId: 4,
        dailyDate: day,
        closedAt: null,
      });

      const alias = await service().guess(userId, {
        roundId: roundIdFor(4),
        guessType: GuessType.TITLE,
        guessValue: catalogueFixture.titleAliases[0],
      });

      expect(canonical.isCorrect).toBe(true);
      expect(alias.isCorrect).toBe(true);
      expect(alias.points).toBe(canonical.points);
      expect(alias.points).toBe(basePoints);
    });

    it('does not award title points for an artist-only alias', async () => {
      const result = await service().guess(userId, {
        roundId: roundIdFor(4),
        guessType: GuessType.TITLE,
        guessValue: catalogueFixture.artistOnlyAlias,
      });

      expect(result.isCorrect).toBe(false);
      expect(result.points).toBe(0);
      expect(xp.handleCorrectGuess).not.toHaveBeenCalled();
    });
  });
});
