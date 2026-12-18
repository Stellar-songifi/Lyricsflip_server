import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository, SelectQueryBuilder } from 'typeorm';
import { NotFoundException } from '@nestjs/common';
import { Genre, Lyrics } from 'src/lyrics/entities/lyrics.entity';
import { GameLogicService } from './game.service';
import { GuessDto, GuessType } from './dto/guess.dto';
import { User } from 'src/users/entities/user.entity';

describe('GameLogicService', () => {
  let service: GameLogicService;
  let repository: jest.Mocked<Repository<Lyrics>>;
  let queryBuilder: jest.Mocked<SelectQueryBuilder<Lyrics>>;
  let activeLyrics: Lyrics[];

  const lyrics = [
    {
      id: 1,
      lyricSnippet: 'First lyric snippet',
      songTitle: 'First Song',
      artist: 'First Artist',
    },
    {
      id: 2,
      lyricSnippet: 'Second lyric snippet',
      songTitle: 'Second Song',
      artist: 'Second Artist',
    },
    {
      id: 3,
      lyricSnippet: 'Third lyric snippet',
      songTitle: 'Third Song',
      artist: 'Third Artist',
    },
  ].map((fields) => ({
    ...fields,
    category: 'Pop',
    decade: '2020s',
    genre: Genre.Pop,
    difficulty: 3,
    isActive: true,
    timesUsed: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    content: `${fields.lyricSnippet} full content`,
    createdBy: {
      id: 1,
      username: 'testuser',
      email: 'test@example.com',
    } as unknown as User,
  })) as Lyrics[];

  const mockLyric: Lyrics = {
    id: 1,
    lyricSnippet: 'Test lyric snippet for testing',
    songTitle: 'Test Song',
    artist: 'Test Artist',
    category: 'Pop',
    decade: '2020s',
    genre: Genre.Pop,
    difficulty: 3,
    isActive: true,
    timesUsed: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    content: 'Full lyric content for testing',
    createdBy: {
      id: 1,
      username: 'testuser',
      email: 'test@example.com',
    } as unknown as User, // 👈 cast so we don't need to mock every User property
  };

  beforeEach(async () => {
    activeLyrics = [...lyrics];

    // Create mock query builder
    queryBuilder = {
      select: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getCount: jest.fn().mockImplementation(() => {
        const excludedIds = queryBuilder.andWhere.mock.calls
          .filter(([condition]) => condition === 'lyrics.id NOT IN (:...excludeIds)')
          .flatMap(([, parameters]) => parameters?.excludeIds ?? []);
        return Promise.resolve(
          activeLyrics.filter((lyric) => !excludedIds.includes(lyric.id)).length,
        );
      }),
      getOne: jest.fn().mockImplementation(() => {
        const excludedIds = queryBuilder.andWhere.mock.calls
          .filter(([condition]) => condition === 'lyrics.id NOT IN (:...excludeIds)')
          .flatMap(([, parameters]) => parameters?.excludeIds ?? []);
        const available = activeLyrics.filter(
          (lyric) => !excludedIds.includes(lyric.id),
        );
        const offset = queryBuilder.skip.mock.lastCall?.[0] ?? 0;
        return Promise.resolve(available[offset] ?? null);
      }),
      getRawMany: jest.fn(),
      orderBy: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
    } as any;

    // Create mock repository
    const mockRepository = {
      findOne: jest.fn(({ where }: { where: { id: number } }) =>
        Promise.resolve(activeLyrics.find((lyric) => lyric.id === where.id) ?? null),
      ),
      createQueryBuilder: jest.fn().mockReturnValue(queryBuilder),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        GameLogicService,
        {
          provide: getRepositoryToken(Lyrics),
          useValue: mockRepository,
        },
      ],
    }).compile();

    service = module.get<GameLogicService>(GameLogicService);
    repository = module.get(getRepositoryToken(Lyrics));
  });

  afterEach(() => {
    jest.clearAllMocks();
    activeLyrics = [...lyrics];
  });

  describe('getRandomLyric', () => {
    it('should return a random lyric with no filters', async () => {
      const result = await service.getRandomLyric();

      expect(result).toEqual({
        id: 1,
        lyricSnippet: 'First lyric snippet',
        songTitle: 'First Song',
        artist: 'First Artist',
        category: 'Pop',
        decade: '2020s',
        genre: 'Pop',
      });

      expect(repository.createQueryBuilder).toHaveBeenCalledWith('lyrics');
      expect(queryBuilder.getCount).toHaveBeenCalled();
      expect(queryBuilder.skip).toHaveBeenCalledWith(expect.any(Number));
      expect(queryBuilder.take).toHaveBeenCalledWith(1);
    });

    it('should apply category filter when provided', async () => {
      await service.getRandomLyric({ category: 'Pop' });

      expect(queryBuilder.andWhere).toHaveBeenCalledWith(
        'LOWER(lyrics.category) = LOWER(:category)',
        { category: 'Pop' },
      );
    });

    it('should apply decade filter when provided', async () => {
      await service.getRandomLyric({ decade: '2020s' });

      expect(queryBuilder.andWhere).toHaveBeenCalledWith(
        'lyrics.decade = :decade',
        { decade: '2020s' },
      );
    });

    it('should apply genre filter when provided', async () => {
      await service.getRandomLyric({ genre: 'Pop' });

      expect(queryBuilder.andWhere).toHaveBeenCalledWith(
        'LOWER(lyrics.genre) = LOWER(:genre)',
        { genre: 'Pop' },
      );
    });

    it('should exclude specified lyric IDs', async () => {
      await service.getRandomLyric({ excludeIds: [1, 2, 3] });

      expect(queryBuilder.andWhere).toHaveBeenCalledWith(
        'lyrics.id NOT IN (:...excludeIds)',
        { excludeIds: [1, 2, 3] },
      );
    });

    it('should throw NotFoundException when no lyrics found', async () => {
      activeLyrics = [];

      await expect(service.getRandomLyric()).rejects.toThrow(
        new NotFoundException(
          'No lyrics found matching the specified criteria',
        ),
      );
    });

    it('should throw NotFoundException when query returns null', async () => {
      jest.spyOn(Math, 'random').mockReturnValue(0.99);

      await expect(service.getRandomLyric()).rejects.toThrow(
        new NotFoundException('Failed to fetch random lyric'),
      );
    });

    it('uses the active lyrics list for both selected IDs and snippets', async () => {
      activeLyrics = [lyrics[1], lyrics[2]];

      const result = await service.getMultipleRandomLyrics(2);

      expect(result).toEqual([
        expect.objectContaining({ id: 2, lyricSnippet: 'Second lyric snippet' }),
        expect.objectContaining({ id: 3, lyricSnippet: 'Third lyric snippet' }),
      ]);
    });
  });

  describe('checkGuess', () => {
    const mockGuessDto: GuessDto = {
      lyricId: 1,
      guessType: GuessType.ARTIST,
      guessValue: 'Test Artist',
    };

    beforeEach(() => {
      repository.findOne.mockResolvedValue(mockLyric);
    });

    it('should return correct result for exact artist match', async () => {
      const result = await service.checkGuess(mockGuessDto);

      expect(result).toEqual({
        isCorrect: true,
        correctAnswer: 'Test Artist',
        explanation: 'Correct! This line is from "Test Song" by Test Artist.',
        points: 100,
      });

      expect(repository.findOne).toHaveBeenCalledWith({
        where: { id: 1 },
      });
    });

    it('should return correct result for exact song title match', async () => {
      const songTitleGuess: GuessDto = {
        ...mockGuessDto,
        guessType: GuessType.SONG_TITLE,
        guessValue: 'Test Song',
      };

      const result = await service.checkGuess(songTitleGuess);

      expect(result).toEqual({
        isCorrect: true,
        correctAnswer: 'Test Song',
        explanation: 'Correct! This line is from "Test Song" by Test Artist.',
        points: 100,
      });
    });

    it('should handle case-insensitive matches', async () => {
      const caseInsensitiveGuess: GuessDto = {
        ...mockGuessDto,
        guessValue: 'test artist',
      };

      const result = await service.checkGuess(caseInsensitiveGuess);

      expect(result.isCorrect).toBe(true);
      expect(result.points).toBe(100);
    });

    it('should handle partial matches', async () => {
      const partialGuess: GuessDto = {
        ...mockGuessDto,
        guessValue: 'Test',
      };

      const result = await service.checkGuess(partialGuess);

      expect(result.isCorrect).toBe(true);
      expect(result.points).toBe(50);
      expect(result.explanation).toContain('Close enough!');
    });

    it('should ignore punctuation and whitespace', async () => {
      const punctuatedGuess: GuessDto = {
        ...mockGuessDto,
        guessValue: '  Test, Artist!!!  ',
      };

      const result = await service.checkGuess(punctuatedGuess);

      expect(result.isCorrect).toBe(true);
      expect(result.points).toBe(100);
    });

    it('should return incorrect result for wrong guess', async () => {
      const wrongGuess: GuessDto = {
        ...mockGuessDto,
        guessValue: 'Wrong Artist',
      };

      const result = await service.checkGuess(wrongGuess);

      expect(result).toEqual({
        isCorrect: false,
        correctAnswer: 'Test Artist',
        explanation:
          'Incorrect. The correct answer is "Test Artist" from "Test Song" by Test Artist.',
        points: 0,
      });
    });

    it('should not give partial points for very short guesses', async () => {
      const shortGuess: GuessDto = {
        ...mockGuessDto,
        guessValue: 'Te',
      };

      const result = await service.checkGuess(shortGuess);

      expect(result.isCorrect).toBe(false);
      expect(result.points).toBe(0);
    });

    it('should throw NotFoundException when lyric not found', async () => {
      repository.findOne.mockResolvedValue(null);

      await expect(service.checkGuess(mockGuessDto)).rejects.toThrow(
        new NotFoundException('Lyric with ID 1 not found'),
      );
    });
  });

  describe('getMultipleRandomLyrics', () => {
    it('should return multiple unique lyrics', async () => {
      const result = await service.getMultipleRandomLyrics(3);

      expect(result).toHaveLength(3);
      expect(result[0].id).toBe(1);
      expect(result[1].id).toBe(2);
      expect(result[2].id).toBe(3);
    });

    it('should handle case when not enough lyrics available', async () => {
      queryBuilder.getCount
        .mockResolvedValueOnce(2)
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(0);

      queryBuilder.getOne
        .mockResolvedValueOnce({ ...mockLyric, id: 1 })
        .mockResolvedValueOnce({ ...mockLyric, id: 2 });

      const result = await service.getMultipleRandomLyrics(5);

      expect(result).toHaveLength(2);
    });
  });

  describe('getLyricStats', () => {
    it('should return statistics about available lyrics', async () => {
      queryBuilder.getCount.mockResolvedValue(100);
      queryBuilder.getRawMany
        .mockResolvedValueOnce([{ category: 'Pop' }, { category: 'Rock' }])
        .mockResolvedValueOnce([{ decade: '2020s' }, { decade: '2010s' }])
        .mockResolvedValueOnce([{ genre: 'Pop' }, { genre: 'Rock' }]);

      const result = await service.getLyricStats();

      expect(result).toEqual({
        totalCount: 100,
        availableCategories: ['Pop', 'Rock'],
        availableDecades: ['2020s', '2010s'],
        availableGenres: ['Pop', 'Rock'],
      });
    });

    it('should filter out null values from categories', async () => {
      queryBuilder.getCount.mockResolvedValue(50);
      queryBuilder.getRawMany
        .mockResolvedValueOnce([{ category: 'Pop' }, { category: null }])
        .mockResolvedValueOnce([{ decade: '2020s' }])
        .mockResolvedValueOnce([{ genre: 'Pop' }]);

      const result = await service.getLyricStats();

      expect(result.availableCategories).toEqual(['Pop']);
    });
  });

  describe('validateGuess', () => {
    it('should return valid for reasonable guess', () => {
      const result = service.validateGuess('Test Artist');

      expect(result).toEqual({ isValid: true });
    });

    it('should return invalid for empty guess', () => {
      const result = service.validateGuess('');

      expect(result).toEqual({
        isValid: false,
        reason: 'Guess cannot be empty',
      });
    });

    it('should return invalid for null/undefined guess', () => {
      expect(service.validateGuess(null as any)).toEqual({
        isValid: false,
        reason: 'Guess cannot be empty',
      });

      expect(service.validateGuess(undefined as any)).toEqual({
        isValid: false,
        reason: 'Guess cannot be empty',
      });
    });

    it('should return invalid for whitespace-only guess', () => {
      const result = service.validateGuess('   ');

      expect(result).toEqual({
        isValid: false,
        reason: 'Guess cannot be empty',
      });
    });

    it('should return invalid for too long guess', () => {
      const longGuess = 'a'.repeat(201);
      const result = service.validateGuess(longGuess);

      expect(result).toEqual({
        isValid: false,
        reason: 'Guess is too long (max 200 characters)',
      });
    });

    it('should accept guess at maximum length', () => {
      const maxLengthGuess = 'a'.repeat(200);
      const result = service.validateGuess(maxLengthGuess);

      expect(result).toEqual({ isValid: true });
    });
  });

  describe('normalizeString', () => {
    it('should normalize strings correctly', () => {
      // Access private method for testing
      const normalize = (service as any).normalizeString;

      expect(normalize('Test Artist')).toBe('test artist');
      expect(normalize('  Test Artist  ')).toBe('test artist');
      expect(normalize('Test, Artist!')).toBe('test artist');
      expect(normalize('Test   Artist')).toBe('test artist');
      expect(normalize('TEST ARTIST')).toBe('test artist');
      expect(normalize('')).toBe('');
      expect(normalize(null)).toBe('');
    });
  });

  describe('error handling', () => {
    it('should handle database errors in getRandomLyric', async () => {
      queryBuilder.getCount.mockRejectedValue(new Error('Database error'));

      await expect(service.getRandomLyric()).rejects.toThrow('Database error');
    });

    it('should handle database errors in checkGuess', async () => {
      repository.findOne.mockRejectedValue(new Error('Database error'));

      const guessDto: GuessDto = {
        lyricId: 1,
        guessType: GuessType.ARTIST,
        guessValue: 'Test Artist',
      };

      await expect(service.checkGuess(guessDto)).rejects.toThrow(
        'Database error',
      );
    });

    it('should handle database errors in getLyricStats', async () => {
      queryBuilder.getCount.mockRejectedValue(new Error('Database error'));

      await expect(service.getLyricStats()).rejects.toThrow('Database error');
    });
  });
});
