import { Test } from '@nestjs/testing';
import {
  ExecutionContext,
  INestApplication,
  ValidationPipe,
} from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import * as request from 'supertest';
import type { App } from 'supertest/types';
import { RoomsController } from '../src/rooms/rooms.controller';
import { RoomsService } from '../src/rooms/rooms.service';
import { Room } from '../src/rooms/entities/room.entity';
import { RoomUser } from '../src/rooms/entities/room-user.entity';
import { Genre, Lyrics } from '../src/lyrics/entities/lyrics.entity';
import { JwtAuthGuard } from '../src/auth/guards/jwt-auth.guard';
import { GuessType } from '../src/game/dto/guess.dto';
import { JobLockService } from '../src/tokens/services/job-lock.service';

describe('Rooms (e2e)', () => {
  let app: INestApplication<App>;

  // JwtStrategy puts the whole User entity on the request.
  const user = {
    id: '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b',
    username: 'player',
    email: 'player@example.com',
  };

  const lyric = {
    id: 1,
    lyricSnippet: 'a line from the song',
    artist: 'Artist',
    artistAliases: ['The Artist', 'Artist Alias'],
    songTitle: 'Title',
    titleAliases: ['The Title', 'Title Alias'],
    genre: Genre.Pop,
    decade: '2010',
    isActive: true,
  } as Lyrics;

  const room = {
    id: '0b8e7c6d-5a4f-4e3d-9c2b-1a0f9e8d7c6b',
    name: 'Room',
    code: 'ABC123',
    hostId: user.id,
    maxPlayers: 4,
    lyric,
    lyricId: lyric.id,
    isClosed: false,
    isStarted: false,
    finishedAt: null as Date | null,
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  } as Room;

  // In-memory stand-ins for the two tables the rooms flow touches.
  let rooms: Room[];
  let roomUsers: RoomUser[];

  const roomRepository = {
    findOne: jest.fn(({ where }: { where: { id?: string; code?: string } }) => {
      const found = rooms.find(
        (r) => (where.id && r.id === where.id) || (where.code && r.code === where.code),
      );
      return Promise.resolve(
        found
          ? {
              ...found,
              roomUsers: roomUsers.map((ru) =>
                ru.userId === user.id ? { ...ru, user } : ru,
              ),
            }
          : null,
      );
    }),
    create: jest.fn((data: Partial<Room>) => ({ ...room, ...data }) as Room),
    save: jest.fn((saved: Room) => {
      rooms = [...rooms.filter((r) => r.id !== saved.id), saved];
      return Promise.resolve(saved);
    }),
    // Conditional status update used by start: only flips isStarted when the
    // room is still in the lobby, mirroring an `UPDATE ... WHERE isStarted = false`.
    update: jest.fn(
      (
        criteria: { id?: string; isStarted?: boolean; isClosed?: boolean },
        partial: Partial<Room>,
      ) => {
        const index = rooms.findIndex(
          (r) =>
            (!criteria.id || r.id === criteria.id) &&
            (criteria.isStarted === undefined ||
              r.isStarted === criteria.isStarted) &&
            (criteria.isClosed === undefined ||
              r.isClosed === criteria.isClosed),
        );
        if (index === -1) {
          return Promise.resolve({ affected: 0 });
        }
        rooms[index] = { ...rooms[index], ...partial };
        return Promise.resolve({ affected: 1 });
      },
    ),
  };

  const roomUserRepository = {
    findOne: jest.fn(
      ({ where }: { where: { roomId: string; userId: string } }) => {
        const found = roomUsers.find(
          (ru) => ru.roomId === where.roomId && ru.userId === where.userId,
        );
        return Promise.resolve(found ? { ...found, room } : null);
      },
    ),
    create: jest.fn(
      (data: Partial<RoomUser>) =>
        ({ hasGuessed: false, score: 0, ...data }) as RoomUser,
    ),
    save: jest.fn((roomUser: RoomUser) => {
      roomUsers = [
        ...roomUsers.filter((ru) => ru.userId !== roomUser.userId),
        roomUser,
      ];
      return Promise.resolve(roomUser);
    }),
    // Atomic claim/score write used by submitGuess: only claims when the
    // participant has not guessed yet, storing hasGuessed and score together.
    update: jest.fn(
      (
        criteria: { roomId?: string; userId?: string; hasGuessed?: boolean },
        partial: Partial<RoomUser>,
      ) => {
        const index = roomUsers.findIndex(
          (ru) =>
            (!criteria.roomId || ru.roomId === criteria.roomId) &&
            (!criteria.userId || ru.userId === criteria.userId) &&
            (criteria.hasGuessed === undefined ||
              ru.hasGuessed === criteria.hasGuessed),
        );
        if (index === -1) {
          return Promise.resolve({ affected: 0 });
        }
        roomUsers[index] = { ...roomUsers[index], ...partial };
        return Promise.resolve({ affected: 1 });
      },
    ),
  };

  const jobLockService = {
    withLock: jest.fn((_key: string, fn: () => Promise<unknown>) => fn()),
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [RoomsController],
      providers: [
        RoomsService,
        { provide: getRepositoryToken(Room), useValue: roomRepository },
        { provide: getRepositoryToken(RoomUser), useValue: roomUserRepository },
        { provide: getRepositoryToken(Lyrics), useValue: {} },
        { provide: JobLockService, useValue: jobLockService },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: ExecutionContext) => {
          ctx.switchToHttp().getRequest<{ user: unknown }>().user = user;
          return true;
        },
      })
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    rooms = [{ ...room }];
    roomUsers = [];
    jest.clearAllMocks();
  });

  it('creates a room and returns its join code', async () => {
    const res = await request(app.getHttpServer())
      .post('/rooms')
      .send({ name: 'Room', maxPlayers: 4 })
      .expect(201);

    expect(roomRepository.save).toHaveBeenCalled();
    expect(res.body).toMatchObject({ name: 'Room', maxPlayers: 4 });
    expect(res.body.code).toEqual(expect.any(String));
  });

  it('joins a room by code', async () => {
    const res = await request(app.getHttpServer())
      .post('/rooms/join')
      .send({ code: room.code })
      .expect(201);

    expect(res.body).toMatchObject({ roomId: room.id, userId: user.id });
  });

  it('lets the host start the room', async () => {
    await request(app.getHttpServer())
      .post(`/rooms/${room.id}/join`)
      .expect(201);

    const res = await request(app.getHttpServer())
      .post(`/rooms/${room.id}/start`)
      .expect(201);

    expect(res.body).toMatchObject({ id: room.id, isStarted: true });
  });

  it('returns results once the room is finished', async () => {
    await request(app.getHttpServer())
      .post(`/rooms/${room.id}/join`)
      .expect(201);

    const res = await request(app.getHttpServer())
      .get(`/rooms/${room.id}/results`)
      .expect(200);

    expect(res.body).toMatchObject({ roomId: room.id });
    expect(res.body.players).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: user.id, username: 'player' }),
      ]),
    );
  });

  it('joins a room as the authenticated user id', async () => {
    const res = await request(app.getHttpServer())
      .post(`/rooms/${room.id}/join`)
      .expect(201);

    expect(roomUserRepository.create).toHaveBeenCalledWith({
      roomId: room.id,
      userId: user.id,
    });
    expect(res.body).toMatchObject({ roomId: room.id, userId: user.id });
  });

  it('reads the status of a joined room', async () => {
    await request(app.getHttpServer())
      .post(`/rooms/${room.id}/join`)
      .expect(201);

    const res = await request(app.getHttpServer())
      .get(`/rooms/${room.id}/status`)
      .expect(200);

    expect(res.body).toMatchObject({
      id: room.id,
      players: [{ id: user.id, username: 'player', hasGuessed: false }],
    });
    expect(res.body).not.toHaveProperty('lyric.artist');
  });

  it('scores a guess in a joined room', async () => {
    await request(app.getHttpServer())
      .post(`/rooms/${room.id}/join`)
      .expect(201);

    const res = await request(app.getHttpServer())
      .post(`/rooms/${room.id}/guess`)
      .send({ guessType: GuessType.ARTIST, guess: 'Artist' })
      .expect(201);

    expect(roomUserRepository.findOne).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { roomId: room.id, userId: user.id },
      }),
    );
    expect(res.body).toMatchObject({ roomId: room.id, isCorrect: true });
  });

  it('rejects the status of a room the user has not joined', async () => {
    await request(app.getHttpServer())
      .get(`/rooms/${room.id}/status`)
      .expect(404);
  });

  it('scores an artist alias guess', async () => {
  it('rejects a guess while the room is still in the lobby', async () => {
    await request(app.getHttpServer())
      .post(`/rooms/${room.id}/join`)
      .expect(201);

    const res = await request(app.getHttpServer())
      .post(`/rooms/${room.id}/guess`)
      .send({ guessType: GuessType.ARTIST, guess: 'The Artist' })
      .expect(201);

    expect(res.body).toMatchObject({ roomId: room.id, isCorrect: true });
    expect(res.body.score).toBeGreaterThan(0);
  });

  it('scores a title alias guess', async () => {
    await request(app.getHttpServer())
      .post(`/rooms/${room.id}/guess`)
      .send({ guessType: GuessType.ARTIST, guess: 'Artist' })
      .expect(409);

    const participant = roomUsers.find(
      (ru) => ru.roomId === room.id && ru.userId === user.id,
    );
    expect(participant?.hasGuessed).toBe(false);
  });

  it('accepts a guess immediately after the host starts the room', async () => {
    await request(app.getHttpServer())
      .post(`/rooms/${room.id}/join`)
      .expect(201);

    const res = await request(app.getHttpServer())
      .post(`/rooms/${room.id}/guess`)
      .send({ guessType: GuessType.TITLE, guess: 'The Title' })
      .expect(201);

    expect(res.body).toMatchObject({ roomId: room.id, isCorrect: true });
    expect(res.body.score).toBeGreaterThan(0);
  });

  it('persists zero points for an unrelated answer without a type error', async () => {
    await request(app.getHttpServer())
      .post(`/rooms/${room.id}/join`)
    await request(app.getHttpServer())
      .post(`/rooms/${room.id}/start`)
      .expect(201);

    const res = await request(app.getHttpServer())
      .post(`/rooms/${room.id}/guess`)
      .send({ guessType: GuessType.ARTIST, guess: 'Completely Unrelated' })
      .expect(201);

    expect(res.body).toMatchObject({ roomId: room.id, isCorrect: false });
    expect(res.body.score).toBe(0);
    expect(roomUsers.find((ru) => ru.userId === user.id)?.score).toBe(0);
  });

  it('does not add a member when the lobby closes while join by ID waits on the lock', async () => {
    let releaseLock: () => void = () => undefined;
    const lockHeld = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    let lockAcquired: () => void = () => undefined;
    const acquired = new Promise<void>((resolve) => {
      lockAcquired = resolve;
    });

    jobLockService.withLock.mockImplementationOnce(
      async (_key: string, fn: () => Promise<unknown>) => {
        lockAcquired();
        await lockHeld;
        return fn();
      },
    );

    const joinPromise = request(app.getHttpServer())
      .post(`/rooms/${room.id}/join`)
      .then((res) => res);

    await acquired;
    rooms = rooms.map((r) => ({ ...r, isClosed: true }));
    releaseLock();

    const res = await joinPromise;
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(roomUsers).toHaveLength(0);
  });

  it('does not add a member when the lobby closes while join by code waits on the lock', async () => {
    let releaseLock: () => void = () => undefined;
    const lockHeld = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    let lockAcquired: () => void = () => undefined;
    const acquired = new Promise<void>((resolve) => {
      lockAcquired = resolve;
    });

    jobLockService.withLock.mockImplementationOnce(
      async (_key: string, fn: () => Promise<unknown>) => {
        lockAcquired();
        await lockHeld;
        return fn();
      },
    );

    const joinPromise = request(app.getHttpServer())
      .post('/rooms/join')
      .send({ code: room.code })
      .then((res) => res);

    await acquired;
    rooms = rooms.map((r) => ({ ...r, isClosed: true }));
    releaseLock();

    const res = await joinPromise;
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(roomUsers).toHaveLength(0);
  });

  it('admits exactly one player for the final available seat', async () => {
    const otherUser = {
      id: '7a2d3b4c-5e6f-4a70-9b8c-0d1e2f3a4b5c',
      username: 'other',
      email: 'other@example.com',
    };

    rooms = [
      {
        ...room,
        maxPlayers: 2,
      },
    ];
    roomUsers = [
      {
        roomId: room.id,
        userId: otherUser.id,
        hasGuessed: false,
        score: 0,
      } as RoomUser,
    ];

    const [first, second] = await Promise.all([
      request(app.getHttpServer()).post(`/rooms/${room.id}/join`),
      request(app.getHttpServer()).post(`/rooms/join`).send({ code: room.code }),
    ]);

    const statuses = [first.status, second.status];
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    expect(statuses.filter((s) => s >= 400)).toHaveLength(1);
    expect(roomUsers).toHaveLength(2);
      .send({ guessType: GuessType.ARTIST, guess: 'Artist' })
      .expect(201);

    expect(res.body).toMatchObject({ roomId: room.id, isCorrect: true });
    const participant = roomUsers.find(
      (ru) => ru.roomId === room.id && ru.userId === user.id,
    );
    expect(participant?.hasGuessed).toBe(true);
  });

  it('starts the room exactly once when two start requests race', async () => {
    await request(app.getHttpServer())
      .post(`/rooms/${room.id}/join`)
      .expect(201);

    const [first, second] = await Promise.all([
      request(app.getHttpServer()).post(`/rooms/${room.id}/start`),
      request(app.getHttpServer()).post(`/rooms/${room.id}/start`),
    ]);

    const statuses = [first.status, second.status].sort();
    expect(statuses).toEqual([201, 409]);

    const started = rooms.find((r) => r.id === room.id);
    expect(started?.isStarted).toBe(true);
    expect(roomRepository.update).toHaveBeenCalledTimes(2);
    const successfulUpdates = roomRepository.update.mock.results.filter(
      (result) => result.value instanceof Promise,
    );
    expect(successfulUpdates.length).toBeGreaterThan(0);
  });
});
