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
    });
  });
});
