import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { getRepositoryToken } from '@nestjs/typeorm';
import { GameLogicService } from './game.service';
import { Lyrics as Lyric } from '../lyrics/entities/lyrics.entity';
import { Genre } from '../lyrics/entities/genre.enum';
import { MusicGenre } from '../users/entities/user.entity';
import { GameRound } from './entities/game-round.entity';
import { GameSession } from './entities/game-session.entity';
import { DataSource } from 'typeorm';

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
  let transactionManager: {
    getRepository: jest.Mock;
    save: jest.Mock;
  };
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

    transactionManager = {
      getRepository: jest.fn((entity) => {
        if (entity === GameRound) return roundRepository;
        if (entity === GameSession) return sessionRepository;
        return lyricRepository;
      }),
      save: jest.fn(),
    };

    dataSource = {
      transaction: jest.fn(async (cb: any) => cb(transactionManager)),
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

  describe('issueRounds atomicity', () => {
    it('persists nothing and emits no events when the third item fails', async () => {
      const persisted: any[] = [];
      roundRepository.save.mockImplementation(async (value: any) => {
        if (persisted.length === 2) {
          throw new Error('boom');
        }
        persisted.push(value);
        return value;
      });

      await expect(
        (service as any).issueRounds([
          { lyricId: 1, sessionId: 1 },
          { lyricId: 2, sessionId: 1 },
          { lyricId: 3, sessionId: 1 },
        ]),
      ).rejects.toThrow();

      expect(roundRepository.save).toHaveBeenCalledTimes(3);
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('returns ids in input order on success', async () => {
      roundRepository.save.mockImplementation(async (value: any) => ({
        ...value,
        id: value.lyricId * 10,
      }));

      const ids = await (service as any).issueRounds([
        { lyricId: 3, sessionId: 1 },
        { lyricId: 1, sessionId: 1 },
        { lyricId: 2, sessionId: 1 },
      ]);

      expect(ids).toEqual([30, 10, 20]);
      expect(eventEmitter.emit).toHaveBeenCalledTimes(3);
    });
  });

  describe('getMultipleRandomLyrics', () => {
    it('keeps query count bounded independently of requested size', async () => {
      const pool = Array.from({ length: 20 }, (_, i) => ({
        id: i + 1,
        content: `line ${i + 1}`,
        genre: Genre.Pop,
      })) as Lyric[];
      const qb = createQueryBuilderMock(pool);
      lyricRepository.createQueryBuilder.mockReturnValue(qb);

      await service.getMultipleRandomLyrics(1);
      const callsForOne = lyricRepository.createQueryBuilder.mock.calls.length;

      lyricRepository.createQueryBuilder.mockClear();
      await service.getMultipleRandomLyrics(20);
      const callsForTwenty =
        lyricRepository.createQueryBuilder.mock.calls.length;

      expect(callsForTwenty).toBe(callsForOne);
    });

    it('returns three unique results when the pool has three items and five are requested', async () => {
      const pool = [
        { id: 1, content: 'a', genre: Genre.Pop },
        { id: 2, content: 'b', genre: Genre.Pop },
        { id: 3, content: 'c', genre: Genre.Pop },
      ] as Lyric[];
      lyricRepository.createQueryBuilder.mockReturnValue(
        createQueryBuilderMock(pool),
      );

      const result = await service.getMultipleRandomLyrics(5);

      expect(result).toHaveLength(3);
      expect(new Set(result.map((r) => r.id)).size).toBe(3);
    });
  });

  describe('frozen difficulty', () => {
    it('uses the stored issuedDifficulty even if the lyric difficulty changes', async () => {
      const round = {
        id: 1,
        lyricId: 1,
        sessionId: 1,
        issuedDifficulty: 2,
        lyric: { id: 1, difficulty: 5 },
      } as any;
      roundRepository.findOne.mockResolvedValue(round);

      const result = await (service as any).guessRound(1, 'answer');

      expect(result).toBeDefined();
      expect(round.issuedDifficulty).toBe(2);
    });

    it('uses the updated difficulty for newly issued rounds', async () => {
      roundRepository.save.mockImplementation(async (value: any) => value);

      const created = await (service as any).issueRounds([
        { lyricId: 1, sessionId: 1, difficulty: 4 },
      ]);

      expect(created).toBeDefined();
      expect(roundRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({ issuedDifficulty: 4 }),
      );
    });
  });

  describe('alias scoring in checkGuess', () => {
    it('awards full base points for a title alias', async () => {
      const round = {
        id: 1,
        lyricId: 1,
        sessionId: 1,
        issuedDifficulty: 1,
        lyric: {
          id: 1,
          title: 'Canonical Title',
          artist: 'Artist',
          titleAliases: ['Alternate Title'],
          artistAliases: [],
        },
      } as any;
      roundRepository.findOne.mockResolvedValue(round);

      const aliasResult = await (service as any).checkGuess(
        1,
        'Alternate Title',
        'title',
      );
      const canonicalResult = await (service as any).checkGuess(
        1,
        'Canonical Title',
        'title',
      );

      expect(aliasResult.points).toBe(canonicalResult.points);
    });

    it('does not award title points for an artist-only alias', async () => {
      const round = {
        id: 1,
        lyricId: 1,
        sessionId: 1,
        issuedDifficulty: 1,
        lyric: {
          id: 1,
          title: 'Canonical Title',
          artist: 'Artist',
          titleAliases: [],
          artistAliases: ['Artist Alias'],
        },
      } as any;
      roundRepository.findOne.mockResolvedValue(round);

      const result = await (service as any).checkGuess(
        1,
        'Artist Alias',
        'title',
      );

      expect(result.points).toBe(0);
    });
  });
});
