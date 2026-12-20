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
        andWhere: jest.fn().mockReturnThis(),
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
              manager: {
                transaction: jest.fn(),
                findOne: jest.fn(),
                count: jest.fn(),
                create: jest.fn(),
                save: jest.fn(),
                delete: jest.fn(),
                find: jest.fn(),
                update: jest.fn(),
              },
            },
          },
          {
            provide: getRepositoryToken(RoomUser),
            useValue: {
              create: jest.fn().mockReturnValue(mockRoomUser),
              save: jest.fn().mockResolvedValue(mockRoomUser),
              findOne: jest.fn().mockResolvedValue(null),
              count: jest.fn().mockResolvedValue(0),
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
      const manager = {
        findOne: jest.fn().mockResolvedValue({ ...mockRoom, status: RoomStatus.LOBBY, isClosed: false, maxPlayers: 8 }),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn().mockReturnValue(mockRoomUser),
        save: jest.fn().mockResolvedValue(mockRoomUser),
      };
      (roomRepository.manager.transaction as jest.Mock).mockImplementation(async (cb: any) => cb(manager));

      const result = await service.join(mockRoom.id, '1');

      expect(result).toEqual(mockRoomUser);
      expect(roomRepository.findOne).toHaveBeenCalledWith({
        where: { id: mockRoom.id },
        relations: ['roomUsers', 'lyric'],
      });
      expect(manager.create).toHaveBeenCalled();
      expect(manager.save).toHaveBeenCalled();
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
      jest.spyOn(roomUserRepository, 'createQueryBuilder').mockReturnValue({
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        execute: jest.fn().mockImplementation(async () => {
          claims += 1;
          return { affected: claims === 1 ? 1 : 0 };
        }),
      } as any);
      jest.spyOn(roomUserRepository, 'count').mockResolvedValue(1);
      jest.spyOn(roomUserRepository, 'update').mockResolvedValue({ affected: 1 } as any);

      const guess = { guessType: GuessType.SONG_TITLE, guess: mockLyric.songTitle } as any;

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
      let capturedSet: any = null;
      jest.spyOn(roomUserRepository, 'createQueryBuilder').mockReturnValue({
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockImplementation((v: any) => { capturedSet = v; return this; }),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        execute: jest.fn().mockImplementation(async () => {
          claims += 1;
          return { affected: claims === 1 ? 1 : 0 };
        }),
      } as any);
      jest.spyOn(roomUserRepository, 'count').mockResolvedValue(1);
      const updateSpy = jest.spyOn(roomUserRepository, 'update').mockResolvedValue({ affected: 1 } as any);

      const guess = { guessType: GuessType.SONG_TITLE, guess: mockLyric.songTitle } as any;

      await Promise.allSettled([
        service.submitGuess(mockRoom.id, '1', guess),
        service.submitGuess(mockRoom.id, '1', guess),
      ]);

      expect(claims).toBe(2);
      expect(capturedSet.hasGuessed).toBe(true);
      expect(capturedSet.guessedAt).toBeInstanceOf(Date);
      expect(capturedSet.score).toBeGreaterThanOrEqual(0);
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

      const guess = { guessType: GuessType.SONG_TITLE, guess: mockLyric.songTitle } as any;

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

      const qb: any = {
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue({ affected: 1 }),
      };
      jest.spyOn(roomRepository, 'createQueryBuilder').mockReturnValue(qb);
      jest.spyOn(roomUserRepository, 'createQueryBuilder').mockReturnValue(qb);
      jest.spyOn(roomUserRepository, 'count').mockResolvedValue(1);
      jest.spyOn(roomUserRepository, 'update').mockResolvedValue({ affected: 1 } as any);

      await service.start(mockRoom.id, '1');

      const guess = { guessType: GuessType.SONG_TITLE, guess: mockLyric.songTitle } as any;
      const result = await service.submitGuess(mockRoom.id, '1', guess);

      expect(result).toBeDefined();
      expect(qb.execute).toHaveBeenCalled();
    });
  });

  describe('submitGuess claim', () => {
    it('persists score atomically in the claim update', async () => {
      const roomUser = { ...mockRoomUser, hasGuessed: false, score: 0 } as RoomUser;

      jest.spyOn(roomRepository, 'findOne').mockResolvedValue({
        ...mockRoom,
        status: RoomStatus.IN_PROGRESS,
        roomUsers: [roomUser],
      } as Room);
      jest.spyOn(roomUserRepository, 'findOne').mockResolvedValue(roomUser);

      let capturedSet: any = null;
      jest.spyOn(roomUserRepository, 'createQueryBuilder').mockReturnValue({
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockImplementation((v: any) => { capturedSet = v; return this; }),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue({ affected: 1 }),
      } as any);
      jest.spyOn(roomUserRepository, 'count').mockResolvedValue(1);
      const updateSpy = jest.spyOn(roomUserRepository, 'update').mockResolvedValue({ affected: 1 } as any);

      const guess = { guessType: GuessType.SONG_TITLE, guess: mockLyric.songTitle } as any;
      const result = await service.submitGuess(mockRoom.id, '1', guess);

      expect(result.score).toBeGreaterThanOrEqual(0);
      expect(capturedSet.score).toBe(result.score);
      expect(capturedSet.hasGuessed).toBe(true);
      expect(updateSpy).not.toHaveBeenCalled();
    });
  });

  describe('start concurrency', () => {
    it('starts the game once when two host requests race', async () => {
      const lobbyRoom = {
        ...mockRoom,
        hostId: '1',
        status: RoomStatus.LOBBY,
        startedAt: null,
        roundCount: 0,
        roomUsers: [mockRoomUser],
      } as any;

      jest.spyOn(roomRepository, 'findOne').mockResolvedValue(lobbyRoom);

      let starts = 0;
      const qb: any = {
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockImplementation((partial: any) => { qb._partial = partial; return qb; }),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        execute: jest.fn().mockImplementation(async () => {
          starts += 1;
          if (starts === 1) {
            Object.assign(lobbyRoom, qb._partial);
            return { affected: 1 };
          }
          return { affected: 0 };
        }),
      };
      jest.spyOn(roomRepository, 'createQueryBuilder').mockReturnValue(qb);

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
      expect(qb.execute).toHaveBeenCalledTimes(2);
      expect(lobbyRoom.roundCount).toBe(1);
      expect(lobbyRoom.startedAt).toBeInstanceOf(Date);
    });
  });

  describe('submitGuess answer matching', () => {
    const lyricWithAliases = {
      ...mockLyric,
      artist: 'Test Artist',
      songTitle: 'Test Song',
      artistAliases: ['Test Alias Artist'],
      songTitleAliases: ['Test Alias Song'],
    } as unknown as Lyrics;

    const setupGuess = (guess: string, guessType: GuessType) => {
      const roomUser = { ...mockRoomUser, hasGuessed: false, score: 0 } as RoomUser;
      jest.spyOn(roomRepository, 'findOne').mockResolvedValue({
        ...mockRoom,
        lyric: lyricWithAliases,
        roomUsers: [roomUser],
      } as Room);
      jest.spyOn(roomUserRepository, 'findOne').mockResolvedValue(roomUser);
      jest.spyOn(roomUserRepository, 'createQueryBuilder').mockReturnValue({
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue({ affected: 1 }),
      } as any);
      jest.spyOn(roomUserRepository, 'count').mockResolvedValue(1);
      jest.spyOn(roomUserRepository, 'update').mockResolvedValue({ affected: 1 } as any);
      return service.submitGuess(mockRoom.id, '1', { guessType, guess } as any);
    };

    it('scores an artist alias fixture correctly', async () => {
      const result = await setupGuess('Test Alias Artist', GuessType.ARTIST);
      expect(result.score).toBeGreaterThan(0);
    });

    it('scores a title alias fixture correctly', async () => {
      const result = await setupGuess('Test Alias Song', GuessType.SONG_TITLE);
      expect(result.score).toBeGreaterThan(0);
    });

    it('persists zero points for an unrelated answer without a type error', async () => {
      const result = await setupGuess('Completely Unrelated', GuessType.SONG_TITLE);
      expect(result.score).toBe(0);
    });
  });

  describe('join locking', () => {
    it('rejects a pending join when the room closes while waiting for the lock', async () => {
      const openRoom = { ...mockRoom, status: RoomStatus.LOBBY, isClosed: false, roomUsers: [] } as Room;
      const closedRoom = { ...mockRoom, status: RoomStatus.LOBBY, isClosed: true, roomUsers: [] } as Room;
      const manager = { findOne: jest.fn().mockResolvedValue(closedRoom) };

      jest.spyOn(roomRepository, 'findOne').mockResolvedValueOnce(openRoom);
      (roomRepository.manager.transaction as jest.Mock).mockImplementation(async (cb: any) => cb(manager));

      await expect(service.join(mockRoom.id, '1')).rejects.toThrow();
    });

    it('rejects a pending join when the room expires while waiting for the lock', async () => {
      const openRoom = { ...mockRoom, status: RoomStatus.LOBBY, isClosed: false, roomUsers: [] } as Room;
      const expiredRoom = {
        ...mockRoom,
        status: RoomStatus.LOBBY,
        isClosed: false,
        expiresAt: new Date(Date.now() - 1000),
        roomUsers: [],
      } as Room;
      const manager = { findOne: jest.fn().mockResolvedValue(expiredRoom) };

      jest.spyOn(roomRepository, 'findOne').mockResolvedValueOnce(openRoom);
      (roomRepository.manager.transaction as jest.Mock).mockImplementation(async (cb: any) => cb(manager));

      await expect(service.join(mockRoom.id, '1')).rejects.toThrow();
    });
  });

  describe('getRoomStatus', () => {
    it('should return room status with users', async () => {
      const result = await service.getRoomStatus(mockRoom.id, '1');

      expect(result).toMatchObject({
        id: mockRoom.id,
        name: mockRoom.name,
        createdAt: mockRoom.createdAt,
        expiresAt: mockRoom.expiresAt,
        isClosed: false,
        status: RoomStatus.IN_PROGRESS,
        roundCount: mockRoom.roundCount ?? 0,
        lyric: {
          id: mockLyric.id,
          lyricSnippet: mockLyric.lyricSnippet,
          category: mockLyric.category,
          genre: mockLyric.genre,
          decade: mockLyric.decade,
        },
        players: [{ id: '1', username: null, hasGuessed: false, score: 0 }],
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

  describe('finalization and ranking', () => {
    it('finishes the room when the last required guess is submitted', async () => {
      const roomUser = { ...mockRoomUser, hasGuessed: false, score: 0 } as RoomUser;
      jest.spyOn(roomRepository, 'findOne').mockResolvedValue({
        ...mockRoom,
        status: RoomStatus.IN_PROGRESS,
        roomUsers: [roomUser],
      } as Room);
      jest.spyOn(roomUserRepository, 'findOne').mockResolvedValue(roomUser);
      (roomUserRepository.createQueryBuilder as jest.Mock).mockReturnValue({
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue({ affected: 1 }),
      });
      jest.spyOn(roomUserRepository, 'count').mockResolvedValue(0);
      const roomQb: any = {
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue({ affected: 1 }),
      };
      (roomRepository.createQueryBuilder as jest.Mock).mockReturnValue(roomQb);

      await service.submitGuess(mockRoom.id, '1', {
        guessType: GuessType.SONG_TITLE,
        guess: mockLyric.songTitle,
      } as any);

      expect(roomQb.set).toHaveBeenCalledWith(
        expect.objectContaining({ status: RoomStatus.FINISHED, finishedAt: expect.any(Date) }),
      );
      const whereArgs = roomQb.where.mock.calls.map((c: any[]) => String(c[0])).join(' ');
      expect(whereArgs).toContain('status');
    });

    it('uses a single conditional transition for concurrent final submissions', async () => {
      const roomUser = { ...mockRoomUser, hasGuessed: false, score: 0 } as RoomUser;
      jest.spyOn(roomRepository, 'findOne').mockResolvedValue({
        ...mockRoom,
        status: RoomStatus.IN_PROGRESS,
        roomUsers: [roomUser],
      } as Room);
      jest.spyOn(roomUserRepository, 'findOne').mockResolvedValue(roomUser);

      let claims = 0;
      (roomUserRepository.createQueryBuilder as jest.Mock).mockReturnValue({
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        execute: jest.fn().mockImplementation(async () => {
          claims += 1;
          return { affected: claims === 1 ? 1 : 0 };
        }),
      });
      jest.spyOn(roomUserRepository, 'count').mockResolvedValue(0);

      let finishes = 0;
      const roomQb: any = {
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        execute: jest.fn().mockImplementation(async () => {
          finishes += 1;
          return { affected: finishes === 1 ? 1 : 0 };
        }),
      };
      (roomRepository.createQueryBuilder as jest.Mock).mockReturnValue(roomQb);

      const guess = { guessType: GuessType.SONG_TITLE, guess: mockLyric.songTitle } as any;
      await Promise.allSettled([
        service.submitGuess(mockRoom.id, '1', guess),
        service.submitGuess(mockRoom.id, '1', guess),
      ]);

      expect(roomQb.execute).toHaveBeenCalledTimes(1);
    });

    it('assigns shared ranks for ties with deterministic tie-break ordering', async () => {
      const base = new Date('2026-01-01T00:00:00Z');
      const room = {
        ...mockRoom,
        status: RoomStatus.FINISHED,
        finishedAt: base,
        roomUsers: [
          { userId: 'u2', score: 10, hasGuessed: true, guessedAt: new Date(base.getTime() + 2000), joinedAt: new Date(base.getTime() + 100), user: { username: 'b' } },
          { userId: 'u1', score: 10, hasGuessed: true, guessedAt: new Date(base.getTime() + 1000), joinedAt: new Date(base.getTime() + 200), user: { username: 'a' } },
          { userId: 'u3', score: 5, hasGuessed: true, guessedAt: new Date(base.getTime() + 500), joinedAt: new Date(base.getTime() + 50), user: { username: 'c' } },
        ],
      } as any;
      jest.spyOn(roomRepository, 'findOne').mockResolvedValue(room);

      const res = await service.getResults(mockRoom.id);
      expect(res.ranking.map((r) => ({ userId: r.userId, rank: r.rank }))).toEqual([
        { userId: 'u1', rank: 1 },
        { userId: 'u2', rank: 1 },
        { userId: 'u3', rank: 3 },
      ]);
    });

    it('keeps ranking stable regardless of input row order', async () => {
      const base = new Date('2026-01-01T00:00:00Z');
      const usersA = [
        { userId: 'u2', score: 10, hasGuessed: true, guessedAt: new Date(base.getTime() + 2000), joinedAt: new Date(base.getTime() + 100), user: { username: 'b' } },
        { userId: 'u1', score: 10, hasGuessed: true, guessedAt: new Date(base.getTime() + 1000), joinedAt: new Date(base.getTime() + 200), user: { username: 'a' } },
        { userId: 'u3', score: 5, hasGuessed: true, guessedAt: new Date(base.getTime() + 500), joinedAt: new Date(base.getTime() + 50), user: { username: 'c' } },
      ];
      const usersB = [...usersA].reverse();
      jest.spyOn(roomRepository, 'findOne').mockResolvedValueOnce({ ...mockRoom, status: RoomStatus.FINISHED, finishedAt: base, roomUsers: usersA } as any);
      const r1 = await service.getResults(mockRoom.id);
      jest.spyOn(roomRepository, 'findOne').mockResolvedValueOnce({ ...mockRoom, status: RoomStatus.FINISHED, finishedAt: base, roomUsers: usersB } as any);
      const r2 = await service.getResults(mockRoom.id);
      expect(r1.ranking).toEqual(r2.ranking);
    });
  });
});
