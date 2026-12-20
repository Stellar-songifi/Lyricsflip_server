import { PaginatedResponseDto, toPaginated } from '../common/dto/paginated-response.dto';
import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Cron, CronExpression } from '@nestjs/schedule';
import { LessThanOrEqual, Repository, In } from 'typeorm';
import { Room, RoomStatus } from './entities/room.entity';
import { RoomUser } from './entities/room-user.entity';
import { Lyrics } from '../lyrics/entities/lyrics.entity';
import { CreateRoomDto } from './dto/create-room.dto';
import { GuessLyricDto } from './dto/guess-lyric.dto';
import { GuessType } from '../game/dto/guess.dto';
import { matchGuess } from '../game/guess-matcher';
import * as crypto from 'crypto';
import { JobLockService } from '../common/locking/job-lock.service';

/** Default and hard cap for the number of players allowed in a room. */
export const DEFAULT_MAX_PLAYERS = 8;
export const MAX_PLAYERS_LIMIT = 50;

/** Lyric fields that are safe to show before a player has guessed. */
export interface RoomLyricView {
  id: number;
  lyricSnippet: string;
  category?: string;
  genre?: string;
  decade?: string;
  // Only present once the requesting player has guessed.
  artist?: string;
  songTitle?: string;
}

/** Public summary of a player. Never carries other User fields. */
export interface RoomPlayerView {
  id: string;
  username: string | null;
  hasGuessed: boolean;
  score: number;
}

export interface RoomStatusView {
  id: string;
  name: string;
  createdAt: Date;
  expiresAt: Date;
  isClosed: boolean;
  hostId: string | null;
  maxPlayers: number;
  status: RoomStatus;
  startedAt: Date | null;
  roundCount: number;
  lyric: RoomLyricView;
  players: RoomPlayerView[];
}

export interface RoomGuessResult {
  roomId: string;
  guessType: GuessType;
  guess: string;
  isCorrect: boolean;
  score: number;
  correctAnswer: string;
  lyric: RoomLyricView;
}

/**
 * Unambiguous uppercase alphabet for room codes.
 * Excludes 0/O and 1/I to avoid confusion when codes are read aloud or typed.
 */
const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_CODE_LENGTH = 6;
const ROOM_CODE_MAX_ATTEMPTS = 5;
/** A single ranked entry in the final room results. */
export interface RoomResultEntry {
  rank: number;
  userId: string;
  username: string | null;
  score: number;
  hasGuessed: boolean;
}

export interface RoomResultsView {
  roomId: string;
  status: RoomStatus;
  startedAt: Date | null;
  finishedAt: Date | null;
  roundCount: number;
  ranking: RoomResultEntry[];
}

@Injectable()
export class RoomsService {
  private readonly logger = new Logger(RoomsService.name);

  constructor(
    @InjectRepository(Room)
    private roomRepository: Repository<Room>,
    @InjectRepository(RoomUser)
    private roomUserRepository: Repository<RoomUser>,
    @InjectRepository(Lyrics)
    private lyricsRepository: Repository<Lyrics>,
    private readonly jobLock: JobLockService,
  ) {}

  async create(createRoomDto: CreateRoomDto, hostId?: string) {
    let lyric: Lyrics;

    if (createRoomDto.lyricId) {
      const foundLyric = await this.lyricsRepository.findOne({
        where: { id: createRoomDto.lyricId, isActive: true },
      });
      if (!foundLyric) {
        throw new NotFoundException('Lyric not found');
      }
      lyric = foundLyric;
    } else {
      // Get a random lyric using a random-key technique instead of
      // ORDER BY RANDOM(), which forces Postgres to read and sort every row.
      const foundLyric = await this.pickRandomLyric();
      if (!foundLyric) {
        throw new NotFoundException('No lyrics available');
      }
      lyric = foundLyric;
    }

    const maxPlayers = this.normalizeMaxPlayers(createRoomDto.maxPlayers);

    // Generate a unique 6-character code, retrying on unique violations.
    let lastError: unknown;
    for (let attempt = 0; attempt < ROOM_CODE_MAX_ATTEMPTS; attempt++) {
      const code = this.generateRoomCode();

      const room = this.roomRepository.create({
        name: createRoomDto.name,
        code,
        lyric,
        lyricId: lyric.id,
        hostId: hostId ?? null,
        maxPlayers,
        status: RoomStatus.LOBBY,
        startedAt: null,
        roundCount: 0,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000), // 24 hours from now
      } as Room);

      try {
        return await this.roomRepository.save(room);
      } catch (error) {
        if (this.isUniqueViolation(error)) {
          lastError = error;
          this.logger.warn(
            `Room code collision on attempt ${attempt + 1}, retrying`,
          );
          continue;
        }
        throw error;
      }
    }

    this.logger.error(
      `Failed to generate a unique room code after ${ROOM_CODE_MAX_ATTEMPTS} attempts: ${
        lastError instanceof Error ? lastError.message : String(lastError)
      }`,
    );
    throw new ConflictException('Could not generate a unique room code');
  }

  /**
   * Pick a random active lyric without a full-table sort.
   *
   * Uses random ID ranges with a retry: pick a random id in [minId, maxId],
   * then fetch the first active lyric at or after it. This is O(log n) with
   * the primary-key index instead of ORDER BY RANDOM()'s O(n log n).
   */
  private async pickRandomLyric(): Promise<Lyrics | null> {
    const bounds = await this.lyricsRepository
      .createQueryBuilder('lyrics')
      .select('MIN(lyrics.id)', 'min')
      .addSelect('MAX(lyrics.id)', 'max')
      .where('lyrics.isActive = :isActive', { isActive: true })
      .getRawOne<{ min: string | null; max: string | null }>();

    const min = bounds?.min ? Number(bounds.min) : null;
    const max = bounds?.max ? Number(bounds.max) : null;
    if (min === null || max === null) {
      return null;
    }

    const attempts = 5;
    for (let i = 0; i < attempts; i++) {
      const randomId = min + Math.floor(Math.random() * (max - min + 1));
      const lyric = await this.lyricsRepository
        .createQueryBuilder('lyrics')
        .where('lyrics.isActive = :isActive', { isActive: true })
        .andWhere('lyrics.id >= :randomId', { randomId })
        .orderBy('lyrics.id', 'ASC')
        .getOne();
      if (lyric) {
        return lyric;
      }
    }

    // Fallback: wrap around to the lowest active lyric.
    return this.lyricsRepository
      .createQueryBuilder('lyrics')
      .where('lyrics.isActive = :isActive', { isActive: true })
      .orderBy('lyrics.id', 'ASC')
      .getOne();
  }

  /**
   * Clamp the requested player cap into the allowed range.
   */
  private normalizeMaxPlayers(requested?: number): number {
    if (requested === undefined || requested === null) {
      return DEFAULT_MAX_PLAYERS;
    }
    if (!Number.isInteger(requested) || requested < 1) {
      throw new BadRequestException('maxPlayers must be a positive integer');
    }
    return Math.min(requested, MAX_PLAYERS_LIMIT);
  }

  /**
   * Generates a 6-character uppercase code from an unambiguous alphabet.
   * Uses crypto.randomInt for uniform, unbiased selection.
   */
  private generateRoomCode(): string {
    let code = '';
    for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
      code += ROOM_CODE_ALPHABET[
        crypto.randomInt(0, ROOM_CODE_ALPHABET.length)
      ];
    }
    return code;
  }

  /** Detects a Postgres unique-constraint violation (SQLSTATE 23505). */
  private isUniqueViolation(error: unknown): boolean {
    if (!error || typeof error !== 'object') {
      return false;
    }
    const err = error as { code?: unknown; driverError?: { code?: unknown } };
    return err.code === '23505' || err.driverError?.code === '23505';
  }

  async join(roomId: string, userId: string) {
    const room = await this.roomRepository.findOne({
      where: { id: roomId },
      relations: ['roomUsers', 'lyric'],
    });

    if (!room) {
      throw new NotFoundException('Room not found');
    }

    this.assertPlayable(room);

    // Check if user already joined
    const existingRoomUser = await this.roomUserRepository.findOne({
      where: { roomId, userId },
    });

    if (existingRoomUser) {
      throw new ConflictException('User already joined this room');
    }

    return this.addPlayer(room, userId);
  }

  /**
   * Join a room using its short 6-character code instead of UUID.
   * Codes are stored uppercase, so the input is uppercased before lookup.
   */
  async joinByCode(code: string, userId: string) {
    const room = await this.roomRepository.findOne({
      where: { code: code.trim().toUpperCase() },
      relations: ['roomUsers', 'lyric'],
    });

    if (!room) {
      throw new NotFoundException('Room not found');
    }

    this.assertPlayable(room);

    // Check if user already joined
    const existingRoomUser = await this.roomUserRepository.findOne({
      where: { roomId: room.id, userId },
    });

    if (existingRoomUser) {
      throw new ConflictException('User already joined this room');
    }

    return this.addPlayer(room, userId);
  }

  /**
   * Atomically add a player to a room, enforcing the player cap.
   * The cap check and insert run inside a transaction with a row lock so
   * concurrent joins cannot exceed `maxPlayers`.
   */
  private async addPlayer(room: Room, userId: string): Promise<RoomUser> {
    return this.roomRepository.manager.transaction(async (manager) => {
      const lockedRoom = await manager.findOne(Room, {
        where: { id: room.id },
        lock: { mode: 'pessimistic_write' },
      });

      if (!lockedRoom) {
        throw new NotFoundException('Room not found');
      }

      // Revalidate lifecycle and expiry under the lock: the room may have
      // started, closed, or expired while this join was waiting.
      if (lockedRoom.status !== RoomStatus.LOBBY) {
        throw new ConflictException('Room has already started');
      }
      this.assertPlayable(lockedRoom);

      const currentCount = await manager.count(RoomUser, {
        where: { roomId: room.id },
      });

      if (currentCount >= lockedRoom.maxPlayers) {
        throw new ConflictException('Room is full');
      }

      const roomUser = manager.create(RoomUser, {
        roomId: room.id,
        userId,
      });

      return manager.save(roomUser);
    });
  }

  async leave(
    roomId: string,
    userId: string,
  ): Promise<{ roomId: string; hostId: string | null; isClosed: boolean }> {
    return this.roomRepository.manager.transaction(async (manager) => {
      const room = await manager.findOne(Room, {
        where: { id: roomId },
        lock: { mode: 'pessimistic_write' },
      });

      if (!room) {
        throw new NotFoundException('Room not found');
      }
      if (room.status !== RoomStatus.LOBBY) {
        throw new ConflictException('Only lobby members can leave');
      }

      const membership = await manager.findOne(RoomUser, {
        where: { roomId, userId },
      });
      if (!membership) {
        throw new NotFoundException('User has not joined this room');
      }

      await manager.delete(RoomUser, {
        roomId,
        userId,
      });

      const remaining = await manager.find(RoomUser, {
        where: { roomId },
        order: { joinedAt: 'ASC', id: 'ASC' },
      });

      if (remaining.length === 0) {
        await manager.update(Room, roomId, {
          hostId: null,
          isClosed: true,
        });
        return { roomId, hostId: null, isClosed: true };
      }

      let hostId = room.hostId;
      if (hostId === userId) {
        hostId = remaining[0].userId;
        await manager.update(Room, roomId, { hostId });
      }

      return { roomId, hostId, isClosed: false };
    });
  }

  /**
   * Host-only: start the room, issuing rounds to every member at once.
   * Uses the existing server-side round machinery (roundCount + answer
   * window) so all players see the same rounds.
   */
  async start(roomId: string, userId: string): Promise<RoomStatusView> {
    const room = await this.roomRepository.findOne({
      where: { id: roomId },
      relations: ['lyric', 'roomUsers', 'roomUsers.user'],
    });

    if (!room) {
      throw new NotFoundException('Room not found');
    }

    if (room.hostId !== userId) {
      throw new ForbiddenException('Only the host can start this room');
    }

    if (room.status !== RoomStatus.LOBBY) {
      throw new ConflictException('Room has already started');
    }

    this.assertPlayable(room);

    const roundCount = room.roundCount > 0 ? room.roundCount : 1;
    // One authoritative timestamp for this transition.
    const startedAt = new Date();

    // Single conditional transition: only the first request can move the
    // room out of LOBBY. Concurrent starts see zero affected rows.
    const transition = await this.roomRepository
      .createQueryBuilder()
      .update(Room)
      .set({
        status: RoomStatus.IN_PROGRESS,
        startedAt,
        roundCount,
      })
      .where('id = :id', { id: room.id })
      .andWhere('status = :lobby', { lobby: RoomStatus.LOBBY })
      .andWhere('"isClosed" = false')
      .andWhere('("expiresAt" IS NULL OR "expiresAt" > :now)', { now: startedAt })
      .execute();

    if (!transition.affected || transition.affected !== 1) {
      throw new ConflictException('Room has already started');
    }

    room.status = RoomStatus.IN_PROGRESS;
    room.startedAt = startedAt;
    room.roundCount = roundCount;

    return this.toStatusView(room, userId);
  }

  /**
   * Return the final ranking once the room is finished.
   */
  async getResults(roomId: string): Promise<RoomResultsView> {
    const room = await this.roomRepository.findOne({
      where: { id: roomId },
      relations: ['roomUsers', 'roomUsers.user'],
    });

    if (!room) {
      throw new NotFoundException('Room not found');
    }

    if (room.status !== RoomStatus.FINISHED) {
      throw new ConflictException('Room is not finished yet');
    }

    const sorted = room.roomUsers.slice().sort((a, b) => {
      if (b.score !== a.score) {
        return b.score - a.score;
      }
      const aGuessedAt = a.guessedAt ? a.guessedAt.getTime() : Number.POSITIVE_INFINITY;
      const bGuessedAt = b.guessedAt ? b.guessedAt.getTime() : Number.POSITIVE_INFINITY;
      if (aGuessedAt !== bGuessedAt) {
        return aGuessedAt - bGuessedAt;
      }
      const aJoinedAt = a.joinedAt ? a.joinedAt.getTime() : 0;
      const bJoinedAt = b.joinedAt ? b.joinedAt.getTime() : 0;
      if (aJoinedAt !== bJoinedAt) {
        return aJoinedAt - bJoinedAt;
      }
      return a.userId.localeCompare(b.userId);
    });

    let currentRank = 0;
    let previousScore: number | null = null;
    const ranking: RoomResultEntry[] = sorted.map((ru, index) => {
      if (previousScore === null || ru.score !== previousScore) {
        currentRank = index + 1;
        previousScore = ru.score;
      }
      return {
        rank: currentRank,
        userId: ru.userId,
        username: ru.user?.username ?? null,
        score: ru.score,
        hasGuessed: ru.hasGuessed,
      };
    });

    return {
      roomId: room.id,
      status: room.status,
      startedAt: room.startedAt,
      finishedAt: room.finishedAt ?? null,
      roundCount: room.roundCount,
      ranking,
    };
  }

  /**
   * Get a paginated list of open (lobby) rooms.
   * Only returns rooms that are joinable: not closed, not expired, still in
   * the lobby lifecycle state, and with at least one free seat.
   */
  async findOpenRooms(
    limit: number = 20,
    offset: number = 0,
  ): Promise<PaginatedResponseDto<Room>> {
    const now = new Date();
    const qb = this.roomRepository
      .createQueryBuilder('room')
      .leftJoinAndSelect('room.lyric', 'lyric')
      .where('room.isClosed = :isClosed', { isClosed: false })
      .andWhere('(room.expiresAt IS NULL OR room.expiresAt > :now)', { now })
      .andWhere('room.status = :status', { status: RoomStatus.LOBBY })
      .andWhere(
        '(SELECT COUNT(*) FROM room_users ru WHERE ru."roomId" = room.id) < room."maxPlayers"',
      )
      .orderBy('room.createdAt', 'DESC')
      .addOrderBy('room.id', 'DESC')
      .take(limit)
      .skip(offset);

    const [items, total] = await qb.getManyAndCount();

    return toPaginated(items, total, limit, offset);
  }

  async getRoomStatus(
    roomId: string,
    userId: string,
  ): Promise<RoomStatusView> {
    const room = await this.roomRepository.findOne({
      where: { id: roomId },
      relations: ['lyric', 'roomUsers', 'roomUsers.user'],
    });

    if (!room) {
      throw new NotFoundException('Room not found');
    }

    // Check if user has joined the room
    const roomUser = room.roomUsers.find((ru) => ru.userId === userId);
    if (!roomUser) {
      throw new NotFoundException('User has not joined this room');
    }

    return this.toStatusView(room, userId);
  }

  private toStatusView(room: Room, userId: string): RoomStatusView {
    const roomUser = room.roomUsers.find((ru) => ru.userId === userId);

    return {
      id: room.id,
      name: room.name,
      createdAt: room.createdAt,
      expiresAt: room.expiresAt,
      isClosed: room.isClosed,
      hostId: room.hostId ?? null,
      maxPlayers: room.maxPlayers,
      status: room.status,
      startedAt: room.startedAt ?? null,
      roundCount: room.roundCount,
      // The answers stay hidden until this player has guessed.
      lyric: this.toLyricView(room.lyric, roomUser?.hasGuessed ?? false),
      players: room.roomUsers.map((ru) => this.toPlayerView(ru)),
    };
  }

  async submitGuess(
    roomId: string,
    userId: string,
    guessDto: GuessLyricDto,
  ): Promise<RoomGuessResult> {
    const room = await this.roomRepository.findOne({
      where: { id: roomId },
      relations: ['lyric'],
    });

    if (!room) {
      throw new NotFoundException('Room not found');
    }

    this.assertPlayable(room);

    if (!this.isAcceptingGuesses(room)) {
      throw new BadRequestException('Room is not accepting guesses');
    }

    const roomUser = await this.roomUserRepository.findOne({
      where: { roomId, userId },
    });

    if (!roomUser) {
      throw new NotFoundException('User has not joined this room');
    }

    // Compute the result before claiming so a failure never strands the
    // participant with hasGuessed = true and a default score.
    const lyric = room.lyric;
    const guessType = guessDto.guessType ?? GuessType.SONG_TITLE;
    const guess = guessDto.guess;

    const { answer, aliases } = this.selectAnswerAndAliases(lyric, guessType);
    const matchResult = matchGuess(guess, answer, aliases);
    const isCorrect = matchResult.isCorrect;
    const score = isCorrect ? matchResult.points : 0;

    // Atomically claim the guess and persist the score in one statement.
    // The claim is guarded on hasGuessed = false and on the room still
    // accepting guesses, so lobby/closed/expired rooms never flip the flag
    // and only one concurrent request can win.
    const now = new Date();
    const claim = await this.roomUserRepository
      .createQueryBuilder()
      .update(RoomUser)
      .set({ hasGuessed: true, guessedAt: now, score })
      .where('id = :id', { id: roomUser.id })
      .andWhere('"hasGuessed" = false')
      .andWhere(
        `EXISTS (
          SELECT 1 FROM rooms r
          WHERE r.id = :roomId
            AND r.status = :inProgress
            AND r."isClosed" = false
            AND (r."expiresAt" IS NULL OR r."expiresAt" > :now)
        )`,
        {
          roomId: room.id,
          inProgress: RoomStatus.IN_PROGRESS,
          now,
        },
      )
      .execute();

    if (!claim.affected || claim.affected !== 1) {
      // Already guessed, lost the race, or the room is no longer accepting
      // guesses. Do not reveal the answer.
      throw new ConflictException('You have already guessed in this room');
    }

    await this.finalizeIfComplete(room.id, now);

    return {
      roomId: room.id,
      guessType,
      guess,
      isCorrect,
      score,
      correctAnswer: `${lyric.artist} - ${lyric.songTitle}`,
      lyric: this.toLyricView(lyric, true),
    };
  }

  /**
   * Transition the room to FINISHED once every member has submitted a guess.
   * The conditional update makes the transition idempotent and yields a single
   * stable finish time even when the last submissions race.
   */
  private async finalizeIfComplete(roomId: string, finishedAt: Date): Promise<void> {
    const remaining = await this.roomUserRepository.count({
      where: { roomId, hasGuessed: false },
    });
    if (remaining > 0) {
      return;
    }

    await this.roomRepository
      .createQueryBuilder()
      .update(Room)
      .set({ status: RoomStatus.FINISHED, finishedAt })
      .where('id = :id', { id: roomId })
      .andWhere('status = :inProgress', { inProgress: RoomStatus.IN_PROGRESS })
      .andWhere('"finishedAt" IS NULL')
      .execute();
  }

  /**
   * Select the canonical answer string and its accepted aliases for the
   * requested guess type, matching the shared scoring contract.
   */
  private selectAnswerAndAliases(
    lyric: Lyrics,
    guessType: GuessType,
  ): { answer: string; aliases: string[] } {
    if (guessType === GuessType.ARTIST) {
      return {
        answer: lyric.artist ?? '',
        aliases: this.normalizeAliases(lyric.artistAliases),
      };
    }
    return {
      answer: lyric.songTitle ?? '',
      aliases: this.normalizeAliases(lyric.songTitleAliases),
    };
  }

  private normalizeAliases(aliases: unknown): string[] {
    if (!aliases) {
      return [];
    }
    if (Array.isArray(aliases)) {
      return aliases.filter(
        (alias): alias is string => typeof alias === 'string' && alias.length > 0,
      );
    }
    if (typeof aliases === 'string') {
      return aliases
        .split(',')
        .map((alias) => alias.trim())
        .filter((alias) => alias.length > 0);
    }
    return [];
  }

  private toLyricView(lyric: Lyrics, reveal: boolean): RoomLyricView {
    const view: RoomLyricView = {
      id: lyric.id,
      lyricSnippet: lyric.lyricSnippet,
      category: lyric.category,
      genre: lyric.genre,
      decade: lyric.decade,
    };
    if (reveal) {
      view.artist = lyric.artist;
      view.songTitle = lyric.songTitle;
    }
    return view;
  }

  private toPlayerView(roomUser: RoomUser): RoomPlayerView {
    return {
      id: roomUser.userId,
      username: roomUser.user?.username ?? null,
      hasGuessed: roomUser.hasGuessed,
      score: roomUser.score,
    };
  }

  /**
   * Single state predicate for whether a room can accept answers.
   * Requires an active (in-progress) room that is neither closed nor expired.
   */
  private isAcceptingGuesses(room: Room): boolean {
    if (room.status !== RoomStatus.IN_PROGRESS) {
      return false;
    }
    if (room.isClosed) {
      return false;
    }
    if (room.expiresAt && room.expiresAt.getTime() <= Date.now()) {
      return false;
    }
    return true;
  }

  private assertPlayable(room: Room): void {
    if (room.isClosed) {
      throw new BadRequestException('Room is closed');
    }
    if (room.expiresAt && room.expiresAt.getTime() <= Date.now()) {
      throw new BadRequestException('Room has expired');
    }
  }

  /**
   * Close expired rooms on a schedule.
   * Runs under a cross-instance advisory lock so only one instance sweeps.
   */
  @Cron(CronExpression.EVERY_HOUR)
  async closeExpiredRooms(): Promise<void> {
    await this.jobLock.runExclusive('room-expiry', async () => {
      const now = new Date();
      const expired = await this.roomRepository.find({
        where: { isClosed: false, expiresAt: LessThanOrEqual(now) },
      });

      if (expired.length === 0) {
        return;
      }

      await this.roomRepository.update(
        { id: In(expired.map((r) => r.id)) },
        { isClosed: true },
      );

      this.logger.log(`Closed ${expired.length} expired room(s)`);
    });
  }
}
