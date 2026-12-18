import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { RoomsService } from './rooms.service';
import { Room } from './entities/room.entity';
import { RoomUser } from './entities/room-user.entity';
import { Lyrics } from '../lyrics/entities/lyrics.entity';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { User } from '../users/entities/user.entity';
import { GuessType } from '../game/dto/guess.dto';
import { LessThanOrEqual } from 'typeorm';
import { RoomStatus } from './entities/room.entity';

describe('RoomsService', () => {
  let service: RoomsService;
  let roomRepository: Repository<Room>;
  let roomUserRepository: Repository<RoomUser>;
  let lyricsRepository: Repository<Lyrics>;

  const mockLyric = {
    id: 1,
    content: 'Test lyric text',
    lyricSnippet: 'Test lyric',
    artist: 'Test Artist',
    songTitle: 'Test Song',
    genre: 'Pop',
    decade: '2020s',
    category: 'Pop',
  } as Lyrics;

  const mockRoom = {
    id: '123e4567-e89b-12d3-a456-426614174000',
    name: 'Test Room',
    lyric: mockLyric,
    lyricId: 1,
    isClosed: false,
    status: RoomStatus.IN_PROGRESS,
    startedAt: new Date(),
    round: 1,
    roomUsers: [],
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
  } as Room;

  const mockRoomUser = {
    id: '123e4567-e89b-12d3-a456-426614174001',
    userId: '1',
    roomId: mockRoom.id,
    hasGuessed: false,
    score: 0,
    guess: '',
  } as RoomUser;

    beforeEach(async () => {
      const queryBuilder = {
        where: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue(mockLyric),
        set: jest.fn().mockReturnThis(),
        update: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue({ affected: 1 }),
      };

      const module: TestingModule = await Test.createTestingModule({
        providers: [
          RoomsService,
          {
            provide: getRepositoryToken(Room),
            useValue: {
              create: jest.fn().mockReturnValue(mockRoom),
              save: jest.fn().mockResolvedValue(mockRoom),
              findOne: jest.fn().mockResolvedValue({ ...mockRoom, roomUsers: [mockRoomUser] }),
              findOneOrFail: jest.fn().mockResolvedValue({ ...mockRoom, roomUsers: [mockRoomUser] }),
              update: jest.fn().mockResolvedValue({ affected: 1 }),
              createQueryBuilder: jest.fn().mockReturnValue(queryBuilder),
            },
          },
          {
            provide: getRepositoryToken(RoomUser),
            useValue: {
              create: jest.fn().mockReturnValue(mockRoomUser),
              save: jest.fn().mockResolvedValue(mockRoomUser),
              findOne: jest.fn().mockResolvedValue(null),
              update: jest.fn().mockResolvedValue({ affected: 1 }),
              createQueryBuilder: jest.fn().mockReturnValue(queryBuilder),
            },
          },
          {
            provide: getRepositoryToken(Lyrics),
            useValue: {
              findOneOrFail: jest.fn().mockResolvedValue(mockLyric),
              findOne: jest.fn().mockResolvedValue(mockLyric),
              createQueryBuilder: jest.fn().mockReturnValue(queryBuilder),
            },
          },
        ],
      }).compile();

      service = module.get<RoomsService>(RoomsService);
      roomRepository = module.get<Repository<Room>>(getRepositoryToken(Room));
      roomUserRepository = module.get<Repository<RoomUser>>(getRepositoryToken(RoomUser));
      lyricsRepository = module.get<Repository<Lyrics>>(getRepositoryToken(Lyrics));
    });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('create', () => {
    it('should create a new room with random lyric', async () => {
      const createRoomDto = { name: 'Test Room' };
      const result = await service.create(createRoomDto);
      
      expect(result).toEqual(mockRoom);
      expect(lyricsRepository.createQueryBuilder).toHaveBeenCalled();
      expect(roomRepository.create).toHaveBeenCalled();
      expect(roomRepository.save).toHaveBeenCalled();
    });

    it('should throw error if lyric is not found', async () => {
      jest.spyOn(lyricsRepository, 'createQueryBuilder').mockImplementation(() => {
        return {
          where: jest.fn().mockReturnThis(),
          orderBy: jest.fn().mockReturnThis(),
          getOne: jest.fn().mockResolvedValue(null),
          set: jest.fn().mockReturnThis(),
          update: jest.fn().mockReturnThis(),
          execute: jest.fn().mockResolvedValue({ affected: 0 }),
        } as any;
      });
      const createRoomDto = { name: 'Test Room' };
      
      await expect(service.create(createRoomDto)).rejects.toThrow();
    });
  });

  describe('join', () => {
    it('should allow a user to join a room', async () => {
      const result = await service.join(mockRoom.id, '1');
      
      expect(result).toEqual(mockRoomUser);
      expect(roomRepository.findOne).toHaveBeenCalledWith({
        where: { id: mockRoom.id },
        relations: ['roomUsers', 'lyric'],
      });
      expect(roomUserRepository.create).toHaveBeenCalled();
      expect(roomUserRepository.save).toHaveBeenCalled();
    });

    it('should throw if room does not exist', async () => {
      jest.spyOn(roomRepository, 'findOne').mockResolvedValue(null);
      
      await expect(service.join(mockRoom.id, '1')).rejects.toThrow(NotFoundException);
    });

    it('should throw if user already joined', async () => {
      jest.spyOn(roomUserRepository, 'findOne').mockResolvedValue(mockRoomUser);
      
      await expect(service.join(mockRoom.id, '1')).rejects.toThrow(ConflictException);
    });

    it('should throw if room is closed', async () => {
      jest.spyOn(roomRepository, 'findOne').mockResolvedValue({
        ...mockRoom,
        isClosed: true,
        roomUsers: [],
      });
      
      await expect(service.join(mockRoom.id, '1')).rejects.toThrow();
    });
  });

  describe('submitGuess concurrency', () => {
    it('scores exactly one of two parallel guesses and rejects the other with 409', async () => {
      const roomUser = { ...mockRoomUser, hasGuessed: false } as RoomUser;

      jest.spyOn(roomRepository, 'findOne').mockResolvedValue({
        ...mockRoom,
        status: RoomStatus.IN_PROGRESS,
        roomUsers: [roomUser],
      } as Room);
      jest.spyOn(roomUserRepository, 'findOne').mockResolvedValue(roomUser);

      // Simulate the conditional claim: only the first UPDATE affects a row.
      let claims = 0;
      jest.spyOn(roomUserRepository, 'update').mockImplementation(async () => {
        claims += 1;
        return { affected: claims === 1 ? 1 : 0 } as any;
      });

      const guess = { type: GuessType.SONG_TITLE, value: mockLyric.songTitle } as any;

      const results = await Promise.allSettled([
        service.submitGuess(mockRoom.id, '1', guess),
        service.submitGuess(mockRoom.id, '1', guess),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');

      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);

      const error = (rejected[0] as PromiseRejectedResult).reason;
      expect(error).toBeInstanceOf(ConflictException);
      expect(JSON.stringify(error.getResponse())).not.toContain(mockLyric.songTitle);
      expect(JSON.stringify(error.getResponse())).not.toContain(mockLyric.artist);
    });

    it('stores exactly one score and timestamp for two concurrent valid guesses', async () => {
      const roomUser = { ...mockRoomUser, hasGuessed: false, score: 0 } as RoomUser;

      jest.spyOn(roomRepository, 'findOne').mockResolvedValue({
        ...mockRoom,
        status: RoomStatus.IN_PROGRESS,
        roomUsers: [roomUser],
      } as Room);
      jest.spyOn(roomUserRepository, 'findOne').mockResolvedValue(roomUser);

      let claims = 0;
      const updateSpy = jest
        .spyOn(roomUserRepository, 'update')
        .mockImplementation(async () => {
          claims += 1;
          return { affected: claims === 1 ? 1 : 0 } as any;
        });

      const guess = { type: GuessType.SONG_TITLE, value: mockLyric.songTitle } as any;

      await Promise.allSettled([
        service.submitGuess(mockRoom.id, '1', guess),
        service.submitGuess(mockRoom.id, '1', guess),
      ]);

      const scoreWrites = updateSpy.mock.calls.filter((call) => {
        const payload = call[1] as any;
        return payload && payload.score !== undefined;
      });

      expect(scoreWrites).toHaveLength(1);
      const payload = scoreWrites[0][1] as any;
      expect(payload.hasGuessed).toBe(true);
      expect(payload.guessedAt).toBeInstanceOf(Date);
    });
  });

  describe('submitGuess room state', () => {
    it('rejects a guess submitted while the room is in LOBBY and leaves hasGuessed false', async () => {
      const roomUser = { ...mockRoomUser, hasGuessed: false } as RoomUser;

      jest.spyOn(roomRepository, 'findOne').mockResolvedValue({
        ...mockRoom,
        status: RoomStatus.LOBBY,
        roomUsers: [roomUser],
      } as Room);
      jest.spyOn(roomUserRepository, 'findOne').mockResolvedValue(roomUser);
      const updateSpy = jest
        .spyOn(roomUserRepository, 'update')
        .mockResolvedValue({ affected: 1 } as any);

      const guess = { type: GuessType.SONG_TITLE, value: mockLyric.songTitle } as any;

      await expect(
        service.submitGuess(mockRoom.id, '1', guess),
      ).rejects.toThrow(BadRequestException);

      expect(updateSpy).not.toHaveBeenCalled();
      expect(roomUser.hasGuessed).toBe(false);
    });

    it('accepts a guess immediately after a successful start', async () => {
      const roomUser = { ...mockRoomUser, hasGuessed: false } as RoomUser;
      const lobbyRoom = {
        ...mockRoom,
        status: RoomStatus.LOBBY,
        startedAt: null,
        roomUsers: [roomUser],
      } as Room;

      jest.spyOn(roomRepository, 'findOne').mockResolvedValue(lobbyRoom);
      jest.spyOn(roomUserRepository, 'findOne').mockResolvedValue(roomUser);

      const updateSpy = jest
        .spyOn(roomRepository, 'update')
        .mockImplementation(async (_criteria: any, partial: any) => {
          Object.assign(lobbyRoom, partial);
          return { affected: 1 } as any;
        });
      jest
        .spyOn(roomUserRepository, 'update')
        .mockResolvedValue({ affected: 1 } as any);

      await service.start(mockRoom.id, '1');
      expect(updateSpy).toHaveBeenCalled();

      const guess = { type: GuessType.SONG_TITLE, value: mockLyric.songTitle } as any;
      const result = await service.submitGuess(mockRoom.id, '1', guess);

      expect(result).toBeDefined();
      expect(roomUserRepository.update).toHaveBeenCalled();
    });
  });

  describe('submitGuess rollback', () => {
    it('rolls back the claim when saving points fails so a retry succeeds', async () => {
      const roomUser = { ...mockRoomUser, hasGuessed: false, score: 0 } as RoomUser;

      jest.spyOn(roomRepository, 'findOne').mockResolvedValue({
        ...mockRoom,
        status: RoomStatus.IN_PROGRESS,
        roomUsers: [roomUser],
      } as Room);
      jest.spyOn(roomUserRepository, 'findOne').mockResolvedValue(roomUser);

      let attempt = 0;
      const updateSpy = jest
        .spyOn(roomUserRepository, 'update')
        .mockImplementation(async (_criteria: any, partial: any) => {
          attempt += 1;
          if (attempt === 1) {
            throw new Error('DB write failed');
          }
          Object.assign(roomUser, partial);
          return { affected: 1 } as any;
        });

      const guess = { type: GuessType.SONG_TITLE, value: mockLyric.songTitle } as any;

      await expect(
        service.submitGuess(mockRoom.id, '1', guess),
      ).rejects.toThrow();

      expect(roomUser.hasGuessed).toBe(false);

      const retryResult = await service.submitGuess(mockRoom.id, '1', guess);
      expect(retryResult).toBeDefined();
      expect(updateSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe('start concurrency', () => {
    it('starts the game once when two host requests race', async () => {
      const lobbyRoom = {
        ...mockRoom,
        status: RoomStatus.LOBBY,
        startedAt: null,
        round: 0,
        roomUsers: [mockRoomUser],
      } as any;

      jest.spyOn(roomRepository, 'findOne').mockResolvedValue(lobbyRoom);

      let starts = 0;
      const updateSpy = jest
        .spyOn(roomRepository, 'update')
        .mockImplementation(async (_criteria: any, partial: any) => {
          starts += 1;
          if (starts === 1) {
            Object.assign(lobbyRoom, partial);
            return { affected: 1 } as any;
          }
          return { affected: 0 } as any;
        });

      const results = await Promise.allSettled([
        service.start(mockRoom.id, '1'),
        service.start(mockRoom.id, '1'),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');

      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
        ConflictException,
      );
      expect(updateSpy).toHaveBeenCalledTimes(2);
      expect(lobbyRoom.round).toBe(1);
      expect(lobbyRoom.startedAt).toBeInstanceOf(Date);
    });
  });

  describe('submitGuess answer matching', () => {
    const lyricWithAliases = {
      ...mockLyric,
      artist: 'Test Artist',
      songTitle: 'Test Song',
      artistAliases: ['Test Alias Artist'],
      titleAliases: ['Test Alias Song'],
    } as unknown as Lyrics;

    const setupGuess = (guessValue: string, guessType: GuessType) => {
      const roomUser = { ...mockRoomUser, hasGuessed: false, score: 0 } as RoomUser;
      jest.spyOn(roomRepository, 'findOne').mockResolvedValue({
        ...mockRoom,
        lyric: lyricWithAliases,
        roomUsers: [roomUser],
      } as Room);
      jest.spyOn(roomUserRepository, 'findOne').mockResolvedValue(roomUser);
      jest.spyOn(roomUserRepository, 'update').mockResolvedValue({ affected: 1 } as any);
      return service.submitGuess(mockRoom.id, '1', {
        type: guessType,
        value: guessValue,
      } as any);
    };

    it('scores an artist alias fixture correctly', async () => {
      const result = await setupGuess('Test Alias Artist', GuessType.ARTIST);

      expect(result).toBeDefined();
      expect(roomUserRepository.update).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ score: expect.any(Number) }),
      );
      const updateArg = (roomUserRepository.update as jest.Mock).mock.calls[0][1];
      expect(updateArg.score).toBeGreaterThan(0);
    });

    it('scores a title alias fixture correctly', async () => {
      const result = await setupGuess('Test Alias Song', GuessType.SONG_TITLE);

      expect(result).toBeDefined();
      const updateArg = (roomUserRepository.update as jest.Mock).mock.calls[0][1];
      expect(updateArg.score).toBeGreaterThan(0);
    });

    it('persists zero points for an unrelated answer without a type error', async () => {
      const result = await setupGuess('Completely Unrelated', GuessType.SONG_TITLE);

      expect(result).toBeDefined();
      const updateArg = (roomUserRepository.update as jest.Mock).mock.calls[0][1];
      expect(updateArg.score).toBe(0);
    });
  });

  describe('join locking', () => {
    it('rejects a pending join when the room closes while waiting for the lock', async () => {
      const openRoom = { ...mockRoom, isClosed: false, roomUsers: [] } as Room;
      const closedRoom = { ...mockRoom, isClosed: true, roomUsers: [] } as Room;

      jest
        .spyOn(roomRepository, 'findOne')
        .mockResolvedValueOnce(openRoom)
        .mockResolvedValueOnce(closedRoom);

      await expect(service.join(mockRoom.id, '1')).rejects.toThrow();
      expect(roomUserRepository.save).not.toHaveBeenCalled();
    });

    it('rejects a pending join when the room expires while waiting for the lock', async () => {
      const openRoom = { ...mockRoom, isClosed: false, roomUsers: [] } as Room;
      const expiredRoom = {
        ...mockRoom,
        isClosed: false,
        expiresAt: new Date(Date.now() - 1000),
        roomUsers: [],
      } as Room;

      jest
        .spyOn(roomRepository, 'findOne')
        .mockResolvedValueOnce(openRoom)
        .mockResolvedValueOnce(expiredRoom);

      await expect(service.join(mockRoom.id, '1')).rejects.toThrow();
      expect(roomUserRepository.save).not.toHaveBeenCalled();
    });

    it('admits exactly one player for the final available seat under concurrent joins', async () => {
      const maxPlayers = 2;
      const existingUser = { ...mockRoomUser, id: 'existing', userId: '2' } as RoomUser;
      const roomWithOneSeat = {
        ...mockRoom,
        maxPlayers,
        roomUsers: [existingUser],
      } as unknown as Room;

      jest.spyOn(roomRepository, 'findOne').mockResolvedValue(roomWithOneSeat);
      jest.spyOn(roomUserRepository, 'findOne').mockResolvedValue(null);

      let saved = 0;
      jest.spyOn(roomUserRepository, 'save').mockImplementation(async (u: any) => {
        saved += 1;
        return u;
      });

      const results = await Promise.allSettled([
        service.join(mockRoom.id, '3'),
        service.join(mockRoom.id, '4'),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');

      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(saved).toBe(1);
    });
  });

  describe('room code retry exhaustion', () => {
    it('throws one conflict with one diagnostic log when code generation is exhausted, then succeeds on a later attempt', async () => {
      const loggerError = jest.spyOn(
        (service as any).logger ?? console,
        'error',
      ).mockImplementation(() => undefined);

      const generateSpy = jest
        .spyOn(service as any, 'generateRoomCode')
        .mockReturnValue('DUP123');

      const conflictError = new ConflictException('Unable to generate a unique room code');
      jest.spyOn(roomRepository, 'save').mockRejectedValue(conflictError);

      await expect(service.create({ name: 'Test Room' } as any)).rejects.toThrow(
        ConflictException,
      );

      expect(loggerError).toHaveBeenCalledTimes(1);
      expect(generateSpy).toHaveBeenCalled();

      const savedRoom = { ...mockRoom, code: 'NEW456' } as Room;
      jest.spyOn(roomRepository, 'save').mockResolvedValue(savedRoom);
      generateSpy.mockReturnValue('NEW456');

      const result = await service.create({ name: 'Test Room' } as any);

      expect(result).toEqual(savedRoom);
      expect((result as any).code).toBe('NEW456');
      expect(roomRepository.save).toHaveBeenCalled();
    });
  });

  describe('getRoomStatus', () => {
    it('should return room status with users', async () => {
      const result = await service.getRoomStatus(mockRoom.id, '1');
      
      expect(result).toEqual({
        id: mockRoom.id,
        name: mockRoom.name,
        createdAt: mockRoom.createdAt,
        expiresAt: mockRoom.expiresAt,
        isClosed: false,
        lyric: {
          id: mockLyric.id,
          lyricSnippet: mockLyric.lyricSnippet,
          category: mockLyric.category,
          genre: mockLyric.genre,
          decade: mockLyric.decade,
        },
        players: [{ id: '1', username: null, hasGuessed: false, score: 0 }],
      });
      expect(roomRepository.findOne).toHaveBeenCalledWith({
        where: { id: mockRoom.id },
        relations: ['lyric', 'roomUsers', 'roomUsers.user'],
      });
    });

    it('should throw if room is not found', async () => {
      jest.spyOn(roomRepository, 'findOne').mockResolvedValue(null);
      
      await expect(service.getRoomStatus(mockRoom.id, '1')).rejects.toThrow(NotFoundException);
    });

    describe('response shaping', () => {
      const fullUser = {
        id: '1',
        username: 'alice',
        email: 'alice@example.com',
        passwordHash: '$2b$10$secret',
        role: 'user',
        xp: 10,
      } as unknown as User;

      const statusFor = (hasGuessed: boolean) => {
        jest.spyOn(roomRepository, 'findOne').mockResolvedValue({
          ...mockRoom,
          lyric: { ...mockLyric, createdBy: fullUser },
          roomUsers: [{ ...mockRoomUser, hasGuessed, user: fullUser }],
        } as Room);
        return service.getRoomStatus(mockRoom.id, '1');
      };

      it('hides the artist, title and full lyric before the user guesses', async () => {
        const { lyric } = await statusFor(false);

        expect(lyric).not.toHaveProperty('artist');
        expect(lyric).not.toHaveProperty('songTitle');
        expect(lyric).not.toHaveProperty('content');
        expect(lyric.lyricSnippet).toBe(mockLyric.lyricSnippet);
      });

      it('reveals the artist and title once the user has guessed', async () => {
        const { lyric } = await statusFor(true);

        expect(lyric.artist).toBe(mockLyric.artist);
        expect(lyric.songTitle).toBe(mockLyric.songTitle);
      });

      it('returns only id and username for each player', async () => {
        const status = await statusFor(true);

        expect(status.players).toEqual([
          { id: '1', username: 'alice', hasGuessed: true, score: 0 },
        ]);
      });
    });
  });
});
