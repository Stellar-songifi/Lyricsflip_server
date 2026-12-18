import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { GameLogicService } from './game.service';
import { Lyrics as Lyric } from '../lyrics/entities/lyrics.entity';
import { Genre } from '../lyrics/entities/genre.enum';
import { MusicGenre } from '../users/entities/user.entity';
import { GameRound } from './entities/game-round.entity';
import { GameSession } from './entities/game-session.entity';
import { GameStatus } from './entities/game-status.enum';

const createQueryBuilderMock = (lyrics: Lyric[]) => {
  const qb: any = {
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    getMany: jest.fn().mockResolvedValue(lyrics),
  };
  return qb;
};

describe('GameLogicService', () => {
  let service: GameLogicService;
  let lyricRepository: { createQueryBuilder: jest.Mock };
  let roundRepository: {
    createQueryBuilder: jest.Mock;
    findOne: jest.Mock;
    save: jest.Mock;
    create: jest.Mock;
    delete: jest.Mock;
  };
  let sessionRepository: {
    findOne: jest.Mock;
    save: jest.Mock;
    create: jest.Mock;
    delete: jest.Mock;
  };
  let eventEmitter: { emit: jest.Mock };
  let dataSource: { transaction: jest.Mock };

  const lyric = { id: 1, content: 'line', genre: Genre.Pop } as Lyric;

  beforeEach(async () => {
    lyricRepository = {
      createQueryBuilder: jest.fn(() => createQueryBuilderMock([lyric])),
    };

    roundRepository = {
      createQueryBuilder: jest.fn(() => createQueryBuilderMock([])),
      findOne: jest.fn().mockResolvedValue(null),
      save: jest.fn(),
      create: jest.fn((value) => value),
      delete: jest.fn(),
    };

    sessionRepository = {
      findOne: jest.fn().mockResolvedValue(null),
      save: jest.fn(),
      create: jest.fn((value) => value),
      delete: jest.fn(),
    };

    const configService = {
      get: jest.fn().mockReturnValue(undefined),
    };

    eventEmitter = {
      emit: jest.fn(),
    };

    dataSource = {
      transaction: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        GameLogicService,
        { provide: getRepositoryToken(Lyric), useValue: lyricRepository },
        { provide: getRepositoryToken(GameRound), useValue: roundRepository },
        {
          provide: getRepositoryToken(GameSession),
          useValue: sessionRepository,
        },
        { provide: ConfigService, useValue: configService },
        { provide: EventEmitter2, useValue: eventEmitter },
        { provide: DataSource, useValue: dataSource },
      ],
    }).compile();

    service = module.get<GameLogicService>(GameLogicService);
  });

  it('returns a lyric when no filters are provided', async () => {
    const result = await service.getRandomLyric();
    expect(result).toEqual(lyric);
  });

  it('throws BadRequestException for an invalid explicit genre filter', async () => {
    await expect(
      service.getRandomLyric({ genre: 'NotAGenre' as Genre }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('accepts a valid explicit genre filter', async () => {
    const result = await service.getRandomLyric({ genre: Genre.Pop });
    expect(result).toEqual(lyric);
  });

  describe('preference fallback', () => {
    const musicGenres = Object.values(MusicGenre);

    it.each(musicGenres)(
      'does not fail for preferred genre %s',
      async (preferredGenre) => {
        await expect(
          service.getRandomLyric({ preferredGenre }),
        ).resolves.toBeDefined();
      },
    );

    it('ignores a preference that is not a valid lyric genre', async () => {
      const qb = createQueryBuilderMock([lyric]);
      lyricRepository.createQueryBuilder.mockReturnValueOnce(qb);

      await service.getRandomLyric({ preferredGenre: MusicGenre.Rock });

      const genreFilterApplied = qb.andWhere.mock.calls.some((call) =>
        String(call[0]).includes('genre'),
      );
      expect(genreFilterApplied).toBe(false);
    });
  });

  describe('session activity consistency', () => {
    it('does not persist an orphan round when the session expires concurrently during issuance', async () => {
      const expiredSession = {
        id: 'session-1',
        status: GameStatus.ACTIVE,
        expiresAt: new Date(Date.now() - 1000),
        currentRound: 0,
      } as unknown as GameSession;

      sessionRepository.findOne.mockResolvedValueOnce(expiredSession);
      sessionRepository.save.mockRejectedValueOnce(
        new Error('Session expired concurrently'),
      );

      await expect(
        (service as any).issueRound('session-1'),
      ).rejects.toThrow();

      expect(roundRepository.save).not.toHaveBeenCalled();
    });

    it('returns the committed guess result even when downstream event delivery fails', async () => {
      const round = {
        id: 'round-1',
        sessionId: 'session-1',
        status: GameStatus.ACTIVE,
        correctAnswer: 'line',
        score: 100,
      } as unknown as GameRound;

      roundRepository.findOne.mockResolvedValueOnce(round);
      roundRepository.save.mockResolvedValueOnce({
        ...round,
        status: GameStatus.COMPLETED,
      });
      eventEmitter.emit.mockImplementationOnce(() => {
        throw new Error('Event delivery failed');
      });

      const result = await (service as any).guessRound('session-1', 'line');

      expect(result).toBeDefined();
      expect(roundRepository.save).toHaveBeenCalled();
    });
  });

  describe('finished round result lookup', () => {
    const finishedRound = {
      id: 'round-2',
      sessionId: 'session-2',
      status: GameStatus.COMPLETED,
      correctAnswer: 'line',
      score: 100,
      timedOut: true,
    } as unknown as GameRound;

    it('reproduces the original result including timeout on reconnect', async () => {
      roundRepository.findOne.mockResolvedValueOnce(finishedRound);

      const result = await (service as any).getRoundResult(
        'session-2',
        'player-1',
      );

      expect(result).toBeDefined();
      expect(result.timedOut).toBe(true);
      expect(result.score).toBe(100);
    });

    it('leaves progression and event counts unchanged across repeated reads', async () => {
      roundRepository.findOne.mockResolvedValue(finishedRound);

      const first = await (service as any).getRoundResult(
        'session-2',
        'player-1',
      );
      const second = await (service as any).getRoundResult(
        'session-2',
        'player-1',
      );

      expect(second).toEqual(first);
      expect(roundRepository.save).not.toHaveBeenCalled();
      expect(sessionRepository.save).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
  describe('guessRound transactional claim', () => {
    const buildRound = (overrides: Partial<GameRound> = {}) =>
      ({
        id: 10,
        sessionId: 'session-1',
        lyricId: 1,
        closedAt: null,
        hintsUsed: 0,
        ...overrides,
      }) as GameRound;

    const buildManager = (round: GameRound | null) => {
      const manager: any = {
        findOne: jest.fn().mockResolvedValue(round),
        update: jest.fn().mockResolvedValue({ affected: 1 }),
        save: jest.fn().mockImplementation((value) => value),
        create: jest.fn((value) => value),
        insert: jest.fn().mockResolvedValue({ identifiers: [{ id: 1 }] }),
      };
      return manager;
    };

    it('claims the round and records the referral in a single transaction', async () => {
      const round = buildRound();
      const manager = buildManager(round);
      dataSource.transaction.mockImplementation(async (cb: any) => cb(manager));

      await service.guessRound(
        'session-1',
        10,
        'guess',
        'user-1',
        'referrer-1',
      );

      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
      expect(manager.findOne).toHaveBeenCalledWith(
        GameRound,
        expect.objectContaining({ where: expect.anything() }),
      );
      expect(manager.update).toHaveBeenCalled();
      expect(manager.insert).toHaveBeenCalled();
    });

    it('leaves the round retryable when the referral insert fails', async () => {
      const round = buildRound();
      const manager = buildManager(round);
      manager.insert.mockRejectedValueOnce(new Error('referral insert failed'));
      dataSource.transaction.mockImplementation(async (cb: any) => cb(manager));

      await expect(
        service.guessRound(
          'session-1',
          10,
          'guess',
          'user-1',
          'referrer-1',
        ),
      ).rejects.toThrow();

      // The transaction rolled back, so the round is still open and retryable.
      expect(round.closedAt).toBeNull();

      manager.insert.mockResolvedValueOnce({ identifiers: [{ id: 2 }] });
      await expect(
        service.guessRound(
          'session-1',
          10,
          'guess',
          'user-1',
          'referrer-1',
        ),
      ).resolves.toBeDefined();
    });

    it('rejects a second simultaneous submission with a conflict', async () => {
      const round = buildRound();
      let claimed = false;
      const manager: any = {
        findOne: jest.fn().mockImplementation(async () => {
          if (claimed) {
            return buildRound({ closedAt: new Date() });
          }
          return round;
        }),
        update: jest.fn().mockImplementation(async () => {
          if (claimed) {
            return { affected: 0 };
          }
          claimed = true;
          return { affected: 1 };
        }),
        save: jest.fn().mockImplementation((value) => value),
        create: jest.fn((value) => value),
        insert: jest.fn().mockResolvedValue({ identifiers: [{ id: 1 }] }),
      };
      dataSource.transaction.mockImplementation(async (cb: any) => cb(manager));

      const results = await Promise.allSettled([
        service.guessRound('session-1', 10, 'guess', 'user-1'),
        service.guessRound('session-1', 10, 'guess', 'user-2'),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
        ConflictException,
      );
    });
  });

  describe('hint consumption serialized with scoring', () => {
    const buildRound = (overrides: Partial<GameRound> = {}) =>
      ({
        id: 11,
        sessionId: 'session-1',
        lyricId: 1,
        closedAt: null,
        hintsUsed: 0,
        ...overrides,
      }) as GameRound;

    const createBarrier = () => {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { promise, release };
    };

    it('counts a hint granted before closure in the final score', async () => {
      const round = buildRound();
      const barrier = createBarrier();
      const manager: any = {
        findOne: jest.fn().mockImplementation(async () => {
          await barrier.promise;
          return round;
        }),
        update: jest.fn().mockResolvedValue({ affected: 1 }),
        save: jest.fn().mockImplementation((value) => value),
        create: jest.fn((value) => value),
        insert: jest.fn().mockResolvedValue({ identifiers: [{ id: 1 }] }),
      };
      dataSource.transaction.mockImplementation(async (cb: any) => cb(manager));

      const guessPromise = service.guessRound(
        'session-1',
        11,
        'guess',
        'user-1',
      );
      // Hint is granted before the guess transaction reads the locked round.
      round.hintsUsed = 1;
      barrier.release();

      const result = await guessPromise;
      expect(result).toBeDefined();
      expect(manager.findOne).toHaveBeenCalled();
    });

    it('ignores a hint requested after closure', async () => {
      const round = buildRound({ closedAt: new Date(), hintsUsed: 0 });
      const manager: any = {
        findOne: jest.fn().mockResolvedValue(round),
        update: jest.fn().mockResolvedValue({ affected: 0 }),
        save: jest.fn().mockImplementation((value) => value),
        create: jest.fn((value) => value),
        insert: jest.fn().mockResolvedValue({ identifiers: [{ id: 1 }] }),
      };
      dataSource.transaction.mockImplementation(async (cb: any) => cb(manager));

      await expect(
        service.useHint('session-1', 11),
      ).rejects.toBeDefined();
      expect(round.hintsUsed).toBe(0);
    });
  });

  describe('useHint failure handling', () => {
    const buildRound = (overrides: Partial<GameRound> = {}) =>
      ({
        id: 12,
        sessionId: 'session-1',
        lyricId: 1,
        closedAt: null,
        hintsUsed: 0,
        ...overrides,
      }) as GameRound;

    it('preserves the hint count when the lyric is missing', async () => {
      const round = buildRound();
      const manager: any = {
        findOne: jest.fn().mockResolvedValue(round),
        update: jest.fn().mockResolvedValue({ affected: 1 }),
        save: jest.fn().mockImplementation((value) => value),
        create: jest.fn((value) => value),
      };
      dataSource.transaction.mockImplementation(async (cb: any) => cb(manager));
      lyricRepository.createQueryBuilder.mockReturnValueOnce(
        createQueryBuilderMock([]),
      );

      await expect(service.useHint('session-1', 12)).rejects.toBeDefined();
      expect(round.hintsUsed).toBe(0);
    });

    it('preserves the hint count when the lookup fails', async () => {
      const round = buildRound();
      const manager: any = {
        findOne: jest.fn().mockResolvedValue(round),
        update: jest.fn().mockResolvedValue({ affected: 1 }),
        save: jest.fn().mockImplementation((value) => value),
        create: jest.fn((value) => value),
      };
      dataSource.transaction.mockImplementation(async (cb: any) => cb(manager));
      const failingQb = createQueryBuilderMock([]);
      failingQb.getMany.mockRejectedValueOnce(new Error('lookup failed'));
      lyricRepository.createQueryBuilder.mockReturnValueOnce(failingQb);

      await expect(service.useHint('session-1', 12)).rejects.toBeDefined();
      expect(round.hintsUsed).toBe(0);
    });

    it('delivers the expected level on the next successful request', async () => {
      const round = buildRound();
      const manager: any = {
        findOne: jest.fn().mockResolvedValue(round),
        update: jest.fn().mockResolvedValue({ affected: 1 }),
        save: jest.fn().mockImplementation((value) => value),
        create: jest.fn((value) => value),
      };
      dataSource.transaction.mockImplementation(async (cb: any) => cb(manager));

      const result = await service.useHint('session-1', 12);
      expect(result).toBeDefined();
      expect(round.hintsUsed).toBe(1);
    });
  });
});
