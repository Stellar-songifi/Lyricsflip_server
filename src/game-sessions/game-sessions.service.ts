import { ConfigService } from '@nestjs/config';
import {
  DomainException,
  ErrorCode,
} from '../common/exceptions/domain.exception';
import {
  HttpStatus,
  Injectable,
  Optional,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Interval } from '@nestjs/schedule';
import { LessThan, Repository } from 'typeorm';
import {
  GameSession,
  GameSessionStatus,
  GameMode,
  GameCategory,
} from './entities/game-session.entity';
import { RematchDto } from './dto/rematch.dto';
import { CreateGameSessionDto } from './dto/create-game-session.dto';
import { UpdateGameSessionDto } from './dto/update-game-session.dto';
import { User } from '../users/entities/user.entity';
import { WagerService } from '../tokens/services/wager.service';
import { Wager, WagerStatus } from '../tokens/entities/wager.entity';
import { Role } from '../auth/roles/role.enum';
import {
  TOKEN_SERVICE,
  ITokenService,
} from '../tokens/interfaces/token.interface';
import {
  Stroops,
  fromStroops,
  isPositive,
  toStroops,
} from '../stellar/amount.util';
import type { WagerResult } from '../tokens/services/wager.service';
import type { UnsignedTransaction } from '../stellar/services/stellar-rpc.service';
import { sanitizeForDisplay } from '../common/utils/sanitize.util';
import { JobLockService } from '../jobs/job-lock.service';
import { assertPlayersCanInteract } from '../moderation/player-blocks';
import { assertEmailVerified } from '../auth/verified-email.util';

/**
 * A created session, plus the wager handshake when there is one.
 *
 * `pendingSignatures` is the whole point of the extra fields: in non-custodial
 * mode the backend cannot sign a player's stake, so the transactions the
 * wallets have to sign are returned here. Without them the client has no way
 * to fund a pot that has just been opened on-chain.
 */
export type CreateGameSessionResponse = GameSession & {
  wager?: Wager;
  pendingSignatures?: Array<{
    userId: string;
    transaction: UnsignedTransaction;
  }>;
};

/** Wager states in which no funds are left in escrow. */
const TERMINAL_WAGER_STATUSES = [
  WagerStatus.WON,
  WagerStatus.REFUNDED,
  WagerStatus.FAILED,
];

/** How often unanswered invitations are swept up and refunded. */
const INVITATION_SWEEP_INTERVAL_MS = 60 * 1000;

/** Advisory-lock name for the invitation sweep. */
const INVITATION_SWEEP_LOCK = 'invitation-expiry';

/**
 * Series scoring.
 *
 * A series is a best-of-N run of games between the same pair of players. The
 * series ends as soon as one player has won `ceil(N / 2)` games. Settlement
 * decision: a wagered series is settled **per game** — each game's wager is
 * created and settled independently, so a player who is already out of the
 * series is never on the hook for a stake they did not agree to. The series
 * itself only tracks the score and decides when the run is over.
 */
const DEFAULT_SERIES_LENGTH = 1;
const MAX_SERIES_LENGTH = 9;

/** Number of wins needed to take a best-of-N series. */
function winsNeeded(seriesLength: number): number {
  return Math.floor(seriesLength / 2) + 1;
}

@Injectable()
export class GameSessionsService {
  private readonly logger = new Logger(GameSessionsService.name);
  /** Every settlement decision is written here: who, with what, and the result. */
  private readonly auditLogger = new Logger('SettlementAudit');

  constructor(
    @InjectRepository(GameSession)
    private readonly gameSessionRepository: Repository<GameSession>,
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    private readonly wagerService: WagerService,
    @Inject(TOKEN_SERVICE)
    private readonly tokenService: ITokenService,
    private readonly jobLockService: JobLockService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  private get invitationTtlMs(): number {
    return (this.config?.get<number>('INVITATION_TTL_MINUTES') ?? 30) * 60_000;
  }

  async create(
    createGameSessionDto: CreateGameSessionDto,
    player: User,
  ): Promise<CreateGameSessionResponse> {
    const { mode, playerTwoId, wagerAmount } = createGameSessionDto;

    // Validate multiplayer/wagered game requirements
    if (mode === GameMode.MULTIPLAYER || mode === GameMode.WAGERED) {
      if (!playerTwoId) {
        throw new BadRequestException(
          'Player Two ID is required for multiplayer games',
        );
      }

      const playerTwo = await this.userRepository.findOne({
        where: { id: playerTwoId },
      });

      if (!playerTwo) {
        throw new NotFoundException(
          `Player Two with ID ${playerTwoId} not found`,
        );
      }

      if (player.id === playerTwoId) {
        throw new BadRequestException('Cannot play against yourself');
      }
    }

    if (playerTwoId) {
      await assertPlayersCanInteract(
        this.userRepository.manager,
        player.id,
        playerTwoId,
      );
    }

    // Validate wagered game requirements
    // Parsed once here so that a malformed amount is rejected before a session
    // row is written, and every downstream call works in stroops.
    let stake: Stroops | undefined;

    if (mode === GameMode.WAGERED) {
      if (!wagerAmount || !isPositive((stake = toStroops(wagerAmount)))) {
        throw new BadRequestException(
          'Wager amount must be greater than 0 for wagered games',
        );
      }

      if (!playerTwoId) {
        throw new BadRequestException(
          'Player Two ID is required for wagered games',
        );
      }

      assertEmailVerified(player, 'create a wager');

      // Check if both players have sufficient tokens
      const [playerOneBalance, playerTwoBalance] = await Promise.all([
        this.tokenService.hasSufficientTokens(player.id, stake),
        this.tokenService.hasSufficientTokens(playerTwoId, stake),
      ]);

      if (!playerOneBalance) {
        throw new DomainException(
          ErrorCode.INSUFFICIENT_BALANCE,
          HttpStatus.BAD_REQUEST,
          `You have insufficient tokens for this wager (${fromStroops(stake)} LYRIC required)`,
        );
      }

      if (!playerTwoBalance) {
        const playerTwo = await this.userRepository.findOne({
          where: { id: playerTwoId },
        });
        throw new DomainException(
          ErrorCode.INSUFFICIENT_BALANCE,
          HttpStatus.BAD_REQUEST,
          `${sanitizeForDisplay(playerTwo?.username) || 'Player Two'} has insufficient tokens for this wager`,
        );
      }
    }

    // `wagerAmount` is the display amount on the wire; the column stores
    // stroops, so it is replaced rather than carried through.
    const sessionFields = { ...createGameSessionDto };
    delete sessionFields.wagerAmount;

    const gameSession = this.gameSessionRepository.create({
      ...sessionFields,
      hasWager: mode === GameMode.WAGERED,
      player,
      wagerStroops: stake ?? null,
      status:
        mode === GameMode.MULTIPLAYER || mode === GameMode.WAGERED
          ? GameSessionStatus.WAITING_FOR_PLAYER
          : GameSessionStatus.IN_PROGRESS,
    });

    const savedGameSession = await this.gameSessionRepository.save(gameSession);

    // Create wager if this is a wagered game
    if (mode === GameMode.WAGERED && stake && playerTwoId) {
      const wagerResult = await this.wagerService.createWager({
        sessionId: savedGameSession.id,
        playerAId: player.id,
        playerBId: playerTwoId,
        stake,
      });

      if (!wagerResult.success) {
        // If wager creation fails, delete the game session
        await this.gameSessionRepository.delete(savedGameSession.id);
        throw new DomainException(
          wagerResult.code ?? ErrorCode.BAD_REQUEST,
          HttpStatus.BAD_REQUEST,
          `Failed to create wager: ${wagerResult.message}`,
        );
      }

      // Returned alongside the session rather than discarded: a wager waiting
      // on wallet signatures is unfundable unless the client receives them.
      return {
        ...savedGameSession,
        wager: wagerResult.wager,
        ...(wagerResult.pendingSignatures?.length
          ? { pendingSignatures: wagerResult.pendingSignatures }
          : {}),
      };
    }

    return savedGameSession;
  }

  /**
   * Offers a rematch after a finished game.
   *
   * The new session reuses the original opponent, mode and stake, so the
   * opponent only has to accept once. When the original game belonged to a
   * series, the rematch continues that series (same `seriesId`, same
   * `seriesLength`) and is refused once the series has been decided.
   */
  async rematch(
    sessionId: string,
    player: User,
    dto?: { seriesLength?: 3 | 5 },
    dto: RematchDto = {},
  ): Promise<CreateGameSessionResponse> {
    const original = await this.gameSessionRepository.findOne({
      where: { id: sessionId },
      relations: ['player'],
    });

    if (!original) {
      throw new NotFoundException(`Game session ${sessionId} not found`);
    }

    const isPlayerOne = original.player?.id === player.id;
    const isPlayerTwo = original.playerTwoId === player.id;
    if (!isPlayerOne && !isPlayerTwo) {
      throw new ForbiddenException('You are not a player in this session');
    }
    if (original.status !== GameSessionStatus.COMPLETED) {
      throw new BadRequestException(
        'A rematch can only be offered after the game has finished',
      );

    if (!isPlayerOne && !isPlayerTwo) {
      throw new ForbiddenException('You are not a player in this session');
    }

    if (original.status !== GameSessionStatus.COMPLETED) {
      throw new BadRequestException(
        'A rematch can only be offered after the game has finished',
      );
    }

    const opponentId = isPlayerOne ? original.playerTwoId : original.player.id;

    if (!opponentId) {
      throw new BadRequestException(
        'This session has no opponent to rematch against',
      );
    }

    await assertPlayersCanInteract(
      this.userRepository.manager,
      player.id,
      opponentId,
    );

    // Series bookkeeping: continue the run, or start a fresh one.
    const seriesId = original.seriesId ?? original.id;
    const seriesLength = Math.min(
      original.seriesLength ?? dto.seriesLength ?? DEFAULT_SERIES_LENGTH,
      MAX_SERIES_LENGTH,
    );

    if (original.seriesId) {
      const seriesSessions = await this.gameSessionRepository.find({
        where: { seriesId },
      });

      if (this.isSeriesDecided(seriesSessions, seriesLength)) {
        throw new BadRequestException(
          'This series has already been decided; start a new one',
        );
      }
    } else if (seriesLength > DEFAULT_SERIES_LENGTH) {
      // The finished game becomes the first game of the new series.
      original.seriesId = seriesId;
      original.seriesLength = seriesLength;
      await this.gameSessionRepository.save(original);
    }

    const rematchSession = this.gameSessionRepository.create({
      mode: original.mode,
      category: original.category,
      player,
      playerTwoId: opponentId,
      hasWager: original.hasWager,
      wagerStroops: original.wagerStroops ?? null,
      seriesId: seriesLength > DEFAULT_SERIES_LENGTH ? seriesId : null,
      seriesLength: seriesLength > DEFAULT_SERIES_LENGTH ? seriesLength : null,
      status: GameSessionStatus.WAITING_FOR_PLAYER,
    });

    const saved = await this.gameSessionRepository.save(rematchSession);

    if (original.hasWager && original.wagerStroops) {
      const wagerResult = await this.wagerService.createWager({
        sessionId: saved.id,
        playerAId: player.id,
        playerBId: opponentId,
        stake: original.wagerStroops,
      });

      if (!wagerResult.success) {
        await this.gameSessionRepository.delete(saved.id);
        throw new DomainException(
          wagerResult.code ?? ErrorCode.BAD_REQUEST,
          HttpStatus.BAD_REQUEST,
          `Failed to create wager: ${wagerResult.message}`,
        );
      }

      return {
        ...saved,
        wager: wagerResult.wager,
        ...(wagerResult.pendingSignatures?.length
          ? { pendingSignatures: wagerResult.pendingSignatures }
          : {}),
      };
    }

    return saved;
  }

  async accept(
    sessionId: string,
    user: User,
  ): Promise<CreateGameSessionResponse> {
    const gameSession = await this.requireInvitation(sessionId, user);

    if (this.isExpired(gameSession)) {
      await this.abandonInvitation(gameSession);
      throw new DomainException(
        ErrorCode.INVITATION_EXPIRED,
        HttpStatus.GONE,
        'This invitation has expired',
      );
    }

    if (!gameSession.player) {
      throw new ForbiddenException('This interaction is unavailable');
    }
    await assertPlayersCanInteract(
      this.userRepository.manager,
      gameSession.player.id,
      user.id,
    );

    if (!this.isWagered(gameSession)) {
      gameSession.status = GameSessionStatus.IN_PROGRESS;
      return this.gameSessionRepository.save(gameSession);
    }

    const wagerResult = await this.wagerService.acceptWager(sessionId, user.id);

    if (!wagerResult.success) {
      throw new DomainException(
        wagerResult.code ?? ErrorCode.BAD_REQUEST,
        HttpStatus.BAD_REQUEST,
        `Failed to accept wager: ${wagerResult.message}`,
      );
    }

    const seriesId = original.seriesId ?? original.id;
    const seriesLength =
      original.seriesLength ?? dto?.seriesLength ?? DEFAULT_SERIES_LENGTH;

    if (original.seriesId) {
      const seriesSessions = await this.gameSessionRepository.find({
        where: { seriesId },
      });
      if (this.isSeriesDecided(seriesSessions, seriesLength)) {
        throw new ConflictException(
          'This series has already been decided; start a new one',
        );
      }
    gameSession.status = GameSessionStatus.IN_PROGRESS;
    const saved = await this.gameSessionRepository.save(gameSession);

    return {
      ...saved,
      wager: wagerResult.wager,
      ...(wagerResult.pendingSignatures?.length
        ? { pendingSignatures: wagerResult.pendingSignatures }
        : {}),
    };
  }

  /** Player two declines an invitation; player one's stake is refunded. */
  async decline(
    sessionId: string,
    user: User,
  ): Promise<{ gameSession: GameSession; wagerResult?: WagerResult }> {
    const gameSession = await this.requireInvitation(sessionId, user);
    return this.abandonInvitation(gameSession);
  }

  /** Abandons invitations left unanswered too long, refunding player one. */
  async expireInvitations(): Promise<number> {
    const expired = await this.gameSessionRepository.find({
      where: {
        status: GameSessionStatus.WAITING_FOR_PLAYER,
        createdAt: LessThan(new Date(Date.now() - this.invitationTtlMs)),
      },
    });

    for (const gameSession of expired) {
      await this.abandonInvitation(gameSession);
    }

    if (original.successorId) {
      const existing = await this.gameSessionRepository.findOne({
        where: { id: original.successorId },
      });
      if (existing) {
        return existing;
      }
    }

    const existingContinuation = await this.gameSessionRepository.findOne({
      where: {
        previousMatchId: original.id,
        status: GameSessionStatus.WAITING_FOR_PLAYER,
      },
    });
    if (existingContinuation) {
      return existingContinuation;
    }

    await assertPlayersCanInteract(
      this.userRepository.manager,
      isPlayerOne ? original.player.id : original.playerTwoId,
      isPlayerOne ? original.playerTwoId : original.player.id,
    );

    const rematchSession = this.gameSessionRepository.create({
      mode: original.mode,
      player,
      playerTwoId: opponentId,
      hasWager: original.hasWager,
      wagerStroops: original.wagerStroops ?? null,
      seriesId,
      seriesLength,
      previousMatchId: original.id,
      status: GameSessionStatus.WAITING_FOR_PLAYER,
    });

    const saved = await this.gameSessionRepository.save(rematchSession);
    await this.gameSessionRepository.update(original.id, {
      successorId: saved.id,
    });

    if (original.hasWager && original.wagerStroops) {
      const wagerResult = await this.wagerService.createWager({
        sessionId: saved.id,
        playerAId: player.id,
        playerBId: opponentId,
        stake: original.wagerStroops as Stroops,
      });
      if (!wagerResult.success) {
        await this.gameSessionRepository.delete(saved.id);
        await this.gameSessionRepository.update(original.id, {
          successorId: null,
        });
        throw new BadRequestException(
          `Failed to create wager: ${wagerResult.message}`,
        );
      }
      return {
        ...saved,
        wager: wagerResult.wager,
        ...(wagerResult.pendingSignatures?.length
          ? { pendingSignatures: wagerResult.pendingSignatures }
          : {}),
      };
  private async requireInvitation(
    sessionId: string,
    user: User,
  ): Promise<GameSession> {
    const gameSession = await this.gameSessionRepository.findOne({
      where: { id: sessionId },
      relations: { player: true },
    });

    if (!gameSession) {
      throw new NotFoundException(
        `Game session with ID "${sessionId}" not found`,
      );
    }

    if (gameSession.playerTwoId !== user.id) {
      throw new ForbiddenException('You were not invited to this session');
    }

    if (gameSession.status !== GameSessionStatus.WAITING_FOR_PLAYER) {
      throw new BadRequestException(
        `This invitation is no longer open (status: ${gameSession.status})`,
      );
    }

    return gameSession;
  }

  private async abandonInvitation(
    gameSession: GameSession,
  ): Promise<{ gameSession: GameSession; wagerResult?: WagerResult }> {
    gameSession.status = GameSessionStatus.ABANDONED;
    const saved = await this.gameSessionRepository.save(gameSession);

    if (!this.isWagered(gameSession)) {
      return { gameSession: saved };
    }

    // Only player one can have staked, so this returns their stake in full.
    const wagerResult = await this.wagerService.resolveWagerAsDraw(
      gameSession.id,
    );

    if (!wagerResult.success) {
      this.logger.error(
        `Refund for abandoned invitation ${gameSession.id} failed: ${wagerResult.message}`,
      );
    }

    return saved;
  }

  /** Player two declines an invitation; player one's stake is refunded. */
  async decline(
    sessionId: string,
    user: User,
  ): Promise<{ gameSession: GameSession; wagerResult?: WagerResult }> {
    const gameSession = await this.requireInvitation(sessionId, user);
    return this.abandonInvitation(gameSession);
  }

  /** Abandons invitations left unanswered too long, refunding player one. */
  async expireInvitations(): Promise<number> {
    const expired = await this.gameSessionRepository.find({
      where: {
        status: GameSessionStatus.WAITING_FOR_PLAYER,
        createdAt: LessThan(new Date(Date.now() - this.invitationTtlMs)),
      },
    });
    let expiredCount = 0;
    for (const invitation of expired) {
      await this.abandonInvitation(invitation);
      expiredCount += 1;
    }
    return expiredCount;
  }

  private async requireInvitation(
    sessionId: string,
    user: User,
  ): Promise<GameSession> {
    const gameSession = await this.gameSessionRepository.findOne({
      where: { id: sessionId },
      relations: { player: true },
    });
    if (!gameSession) {
      throw new NotFoundException(`Game session ${sessionId} not found`);
    }
    if (gameSession.status !== GameSessionStatus.WAITING_FOR_PLAYER) {
      throw new BadRequestException('This session is not waiting for a player');
    }
    if (gameSession.playerTwoId !== user.id) {
      throw new ForbiddenException('Only the invited player can accept');
    }
    if (this.isExpired(gameSession)) {
      await this.abandonInvitation(gameSession);
      throw new DomainException(
        ErrorCode.INVITATION_EXPIRED,
        HttpStatus.GONE,
        'This invitation has expired',
      );
    }
    return gameSession;
  }

  async accept(
    sessionId: string,
    user: User,
  ): Promise<{ gameSession: GameSession; wagerResult?: WagerResult }> {
    const gameSession = await this.requireInvitation(sessionId, user);
    if (!gameSession.player) {
      throw new ForbiddenException('This interaction is unavailable');
    }
    await assertPlayersCanInteract(
      this.userRepository.manager,
      gameSession.player.id,
      user.id,
    );

    if (!this.isWagered(gameSession)) {
      gameSession.status = GameSessionStatus.IN_PROGRESS;
      return {
        gameSession: await this.gameSessionRepository.save(gameSession),
      };
    }

    const wagerResult = await this.wagerService.acceptWager(
      sessionId,
      user.id,
    );
    if (!wagerResult.success) {
      throw new BadRequestException(
        `Failed to accept wager: ${wagerResult.message}`,
      );
    }

    gameSession.status = GameSessionStatus.IN_PROGRESS;
    return {
      gameSession: await this.gameSessionRepository.save(gameSession),
      wagerResult,
    };
  }

  private async abandonInvitation(
    gameSession: GameSession,
  ): Promise<{ gameSession: GameSession; wagerResult?: WagerResult }> {
    gameSession.status = GameSessionStatus.ABANDONED;
    const saved = await this.gameSessionRepository.save(gameSession);
    let wagerResult: WagerResult | undefined;
    if (this.isWagered(gameSession)) {
      wagerResult = await this.wagerService.resolveWagerAsDraw(gameSession.id);
    }
    if (gameSession.previousMatchId) {
      await this.gameSessionRepository.update(gameSession.previousMatchId, {
        successorId: null,
      });
    }
    return wagerResult ? { gameSession: saved, wagerResult } : { gameSession: saved };
  }

  private isWagered(gameSession: GameSession): boolean {
    return gameSession.mode === GameMode.WAGERED || gameSession.hasWager;
  }

  private isExpired(gameSession: GameSession): boolean {
    return gameSession.createdAt.getTime() <= Date.now() - this.invitationTtlMs;
  }

  /**
   * R4-063: the player's actionable invitations only: sessions where they
   * are player two, still waiting, and not past INVITATION_TTL_MINUTES.
   * Declined invitations are abandoned and accepted ones are in progress, so
   * both drop out on the next read. Newest first, ordered by
   * (createdAt, id) with a keyset cursor; served by
   * IDX_game_sessions_invitation_inbox.
   */
  async invitationInbox(
    user: User,
    query: { limit?: number | string; cursor?: string } = {},
  ): Promise<{
    items: Array<{
      id: string;
      mode: string;
      category: string;
      createdAt: string;
      expiresAt: string;
      inviter: { id: string; username: string };
    }>;
    nextCursor: string | null;
  }> {
    const requested = Number(query.limit ?? 20);
    const limit = Number.isFinite(requested)
      ? Math.min(Math.max(Math.trunc(requested), 1), 50)
      : 20;
    const params: unknown[] = [
      user.id,
      GameSessionStatus.WAITING_FOR_PLAYER,
      Math.round(this.invitationTtlMs / 1000),
    ];
    let cursorClause = '';
    if (query.cursor) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8'));
      } catch {
        parsed = null;
      }
      if (
        !Array.isArray(parsed) ||
        typeof parsed[0] !== 'string' ||
        Number.isNaN(Date.parse(parsed[0])) ||
        typeof parsed[1] !== 'string' ||
        !/^[0-9a-f-]{36}$/i.test(parsed[1])
      ) {
        throw new BadRequestException('Invalid cursor');
      }
      params.push(parsed[0], parsed[1]);
      cursorClause = `AND (s."createdAt", s.id) < ($4::timestamptz, $5::uuid)`;
    }
    params.push(limit + 1);
    const rows = await this.gameSessionRepository.query(
      `SELECT s.id, s.mode, s.category, s."createdAt"::text AS "createdAt",
              s."createdAt" + make_interval(secs => $3) AS "expiresAt",
              p.id AS "inviterId", p.username AS "inviterUsername"
       FROM game_sessions s JOIN users p ON p.id = s."playerId"
       WHERE s."playerTwoId" = $1 AND s.status = $2
         AND s."createdAt" > now() - make_interval(secs => $3)
         ${cursorClause}
       ORDER BY s."createdAt" DESC, s.id DESC
       LIMIT $${params.length}`,
      params,
    );
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map((row: any) => ({
        id: row.id,
        mode: row.mode,
        category: row.category,
        createdAt: row.createdAt,
        expiresAt: new Date(row.expiresAt).toISOString(),
        inviter: { id: row.inviterId, username: row.inviterUsername },
      })),
      nextCursor:
        rows.length > limit && last
          ? Buffer.from(JSON.stringify([last.createdAt, last.id])).toString('base64url')
          : null,
    };
  }

  /**
   * Loads a session. When `user` is given, it must be one of the session's
   * players or an admin; internal callers that have already decided who may
   * act omit it.
   */
  async findOne(id: string, user?: User): Promise<GameSession> {
    const gameSession = await this.gameSessionRepository.findOne({
      where: { id },
      relations: ['player'],
    });

    if (!gameSession) {
      throw new NotFoundException(`Game session with ID "${id}" not found`);
    }

    if (user) {
      this.assertParticipant(gameSession, user);
    }

    return gameSession;
  }

  async update(
    id: string,
    updateGameSessionDto: UpdateGameSessionDto,
    user: User,
  ): Promise<GameSession> {
    const gameSession = await this.findOne(id, user);
    // Only the fields the narrow DTO allows; anything else was already
    // rejected by validation, and is not copied even if it slipped through.
    if (updateGameSessionDto.category !== undefined) {
      gameSession.category = updateGameSessionDto.category;
    }
    return this.gameSessionRepository.save(gameSession);
  }

  /**
   * Records a game result and, when the game belongs to a series, updates the
   * series score. A best-of-N series is decided as soon as one player has won
   * `ceil(N / 2)` games.
   */
  async recordSeriesResult(
    sessionId: string,
    winnerId: string,
  ): Promise<{ seriesId: string | null; decided: boolean; winnerId: string | null }> {
    const persistResult = async (manager: Repository<GameSession>) => {
      const session = await manager.findOne({
        where: { id: sessionId },
        relations: ['player'],
        lock: { mode: 'pessimistic_write' },
      });
      if (!session) {
        throw new NotFoundException(`Game session ${sessionId} not found`);
      }
  ): Promise<{
    seriesId: string | null;
    decided: boolean;
    winnerId: string | null;
  }> {
    const session = await this.gameSessionRepository.findOne({
      where: { id: sessionId },
    });

    if (!session) {
      throw new NotFoundException(`Game session ${sessionId} not found`);
    }

    if (!session.seriesId) {
      return { seriesId: null, decided: false, winnerId: null };
    }

      const isParticipant =
        session.player?.id === winnerId || session.playerTwoId === winnerId;
      if (!isParticipant) {
        throw new BadRequestException(
          'The series winner must be one of the session participants',
        );
      }

      session.status = GameSessionStatus.COMPLETED;
      session.winnerId = winnerId;
      session.completedAt = new Date();
      await manager.save(session);

      if (!session.seriesId) {
        return {
          seriesId: null,
          decided: false,
          winnerId: null,
        };
      }

      const seriesSessions = await manager.find({
        where: { seriesId: session.seriesId },
      });
      const seriesLength = session.seriesLength ?? DEFAULT_SERIES_LENGTH;
      const decided = this.isSeriesDecided(seriesSessions, seriesLength);
      return {
        seriesId: session.seriesId,
        decided,
        winnerId: decided
          ? this.seriesWinner(seriesSessions, seriesLength)
          : null,
      };
    return {
      seriesId: session.seriesId,
      decided,
      winnerId: decided
        ? this.seriesWinner(seriesSessions, seriesLength)
        : null,
    };

    if (this.gameSessionRepository.manager?.transaction) {
      return this.gameSessionRepository.manager.transaction(async (manager) =>
        persistResult(manager.getRepository(GameSession)),
      );
    }
    return persistResult(this.gameSessionRepository);
  }

  /** True once one player has reached the wins needed to take the series. */
  private isSeriesDecided(
    sessions: GameSession[],
    seriesLength: number,
  ): boolean {
    return this.seriesWinner(sessions, seriesLength) !== null;
  }

  async remove(id: string, user: User): Promise<void> {
    await this.findOne(id, user);
    const [tournamentMatch] = await this.gameSessionRepository.query<unknown[]>(
      'SELECT 1 FROM tournament_matches WHERE "sessionId" = $1 AND "finishedAt" IS NULL',
      [id],
    );
    if (tournamentMatch) {
      throw new ConflictException(
        'An active tournament session cannot be deleted',
      );
    }

    // Deleting the session would orphan a pot that still holds stakes.
    const wager = await this.wagerService.getWagerBySessionId(id);
    if (wager && !TERMINAL_WAGER_STATUSES.includes(wager.status)) {
      throw new ConflictException(
        `This session has a wager that is still ${wager.status}; it cannot be deleted until it is settled or refunded`,
      );
    }

    const result = await this.gameSessionRepository.delete(id);
    if (result.affected === 0) {
      throw new NotFoundException(`Game session with ID "${id}" not found`);
    }
  }

  private assertParticipant(gameSession: GameSession, user: User): void {
    const isParticipant =
      gameSession.player?.id === user.id || gameSession.playerTwoId === user.id;

    if (!isParticipant && user.role !== Role.Admin) {
      throw new ForbiddenException('You are not a player in this session');
    }
  }

  /**
   * Ranks completed sessions by the best score either player posted, so a
   * high score from player two is not hidden behind player one's.
   */
  async getTopScores(
    limit: number = 10,
    offset: number = 0,
    category?: GameCategory,
  ): Promise<GameSession[]> {
    const query = this.gameSessionRepository
      .createQueryBuilder('session')
      .leftJoinAndSelect('session.player', 'player')
      .where('session.status = :status', {
        status: GameSessionStatus.COMPLETED,
      });
    if (category) {
      query.andWhere('session.category = :category', { category });
    }
    return query
      .orderBy(
        'GREATEST(COALESCE(session.score, 0), COALESCE(session.playerTwoScore, 0))',
        'DESC',
      )
      .take(limit)
      .skip(offset)
      .getMany();
  }

  async getRecentGames(
    userId: string,
    limit: number = 5,
    offset: number = 0,
  ): Promise<GameSession[]> {
    return this.gameSessionRepository.find({
      where: [{ player: { id: userId } }, { playerTwoId: userId }],
      order: { createdAt: 'DESC' },
      take: limit,
      skip: offset,
      relations: ['player'],
    });
  }

  async updateGameStatus(
    id: string,
    status: GameSessionStatus,
  ): Promise<GameSession> {
    const gameSession = await this.findOne(id);
    gameSession.status = status;
    return this.gameSessionRepository.save(gameSession);
  }

  async updateScore(id: string, score: number): Promise<GameSession> {
    const gameSession = await this.findOne(id);
    gameSession.score = score;
    if (score > 0) {
      gameSession.status = GameSessionStatus.COMPLETED;
    }
    return this.gameSessionRepository.save(gameSession);
  }

  /**
   * Completes a wagered game session and resolves the wager.
   *
   * Scores decide who is paid, so this is an admin action (enforced on the
   * route) and every call is audit-logged with who triggered it.
   */
  async completeWageredGame(
    sessionId: string,
    playerOneScore: number,
    playerTwoScore: number,
    triggeredBy: User,
  ): Promise<{
    gameSession: GameSession;
    wagerResult?: WagerResult;
    message: string;
    winnerId?: string | null;
    winnerUsername?: string | null;
  }> {
    const gameSession = await this.gameSessionRepository.findOne({
      where: { id: sessionId },
      relations: ['player', 'playerTwo'],
    });

    if (!gameSession) {
      throw new NotFoundException(
        `Game session with ID ${sessionId} not found`,
      );
    }
    await this.gameSessionRepository.delete(id);
  }

    if (!this.isWagered(gameSession)) {
      throw new BadRequestException('This game session does not have a wager');
    }

    if (gameSession.status === GameSessionStatus.COMPLETED) {
      throw new BadRequestException('Game session is already completed');
    }

    // Update scores and determine winner
    gameSession.score = playerOneScore;
    gameSession.playerTwoScore = playerTwoScore;
    gameSession.status = GameSessionStatus.COMPLETED;
    gameSession.completedAt = new Date();

    let wagerResult: WagerResult;
    let message: string;
    let winnerId: string | null = null;
    let winnerUsername: string | null = null;

    if (playerOneScore > playerTwoScore) {
      // Player One wins
      gameSession.winnerId = gameSession.player.id;
      gameSession.winner = gameSession.player;
      wagerResult = await this.wagerService.resolveWagerWithWinner(
        sessionId,
        gameSession.player.id,
      );
      winnerId = gameSession.player.id;
      winnerUsername = sanitizeForDisplay(gameSession.player.username);
      message = `${winnerUsername} wins! ${wagerResult.message}`;
    } else if (playerTwoScore > playerOneScore) {
      // Player Two wins
      gameSession.winnerId = gameSession.playerTwoId;
      gameSession.winner = gameSession.playerTwo;
      wagerResult = await this.wagerService.resolveWagerWithWinner(
        sessionId,
        gameSession.playerTwoId,
      );
      winnerId = gameSession.playerTwoId;
      winnerUsername = sanitizeForDisplay(gameSession.playerTwo?.username);
      message = `${winnerUsername} wins! ${wagerResult.message}`;
    } else {
      // It's a draw
      wagerResult = await this.wagerService.resolveWagerAsDraw(sessionId);
      message = `It's a draw! ${wagerResult.message}`;
    }

    // A payout that could not be confirmed leaves the wager in `settling`;
    // the session is still completed, but the caller is told the pot is not
    // yet distributed so it can surface the reconciliation requirement.
    if (!wagerResult.success) {
      this.logger.warn(
        `Settlement for session ${sessionId} did not complete: ${wagerResult.message}`,
      );
    }

    const updatedGameSession =
      await this.gameSessionRepository.save(gameSession);

    this.auditLogger.log(
      JSON.stringify({
        event: 'wager.settlement',
        sessionId,
        triggeredBy: { id: triggeredBy.id, role: triggeredBy.role },
        playerOneScore,
        playerTwoScore,
        winnerId: gameSession.winnerId ?? null,
        success: wagerResult.success,
        wagerStatus: wagerResult.wager?.status ?? null,
        settlementTxHash: wagerResult.wager?.settlementTxHash ?? null,
      }),
    );

    return {
      gameSession: updatedGameSession,
      wagerResult,
      message,
      // Structured fields alongside the human-readable message, so clients
      // do not have to parse the winner's name back out of prose.
      winnerId,
      winnerUsername,
    };
  }

  /**
   * Returns the player who has clinched the series, or null while it is still
   * open. Wins are counted from completed sessions only.
   */
  private seriesWinner(
    sessions: GameSession[],
    seriesLength: number,
  ): string | null {
    const needed = winsNeeded(seriesLength);
    const wins = new Map<string, number>();

    for (const session of sessions) {
      if (session.status !== GameSessionStatus.COMPLETED) {
        continue;
      }

      const winnerId = session.winnerId;
      if (!winnerId) {
        continue;
      }

      const count = (wins.get(winnerId) ?? 0) + 1;
      if (count >= needed) {
        return winnerId;
      }
      wins.set(winnerId, count);
    }

    return null;
  }

  /**
   * Admins see every session; everyone else sees the ones they play in.
   * Both are paginated.
   */
  async findAll(
    user: User,
    limit: number = 20,
    offset: number = 0,
  ): Promise<GameSession[]> {
    if (user.role === Role.Admin) {
      return this.gameSessionRepository.find({
        relations: ['player'],
        order: { createdAt: 'DESC' },
        take: limit,
        skip: offset,
      });
    }

    return this.gameSessionRepository.find({
      where: [{ player: { id: user.id } }, { playerTwoId: user.id }],
      relations: ['player'],
      order: { createdAt: 'DESC' },
      take: limit,
      skip: offset,
    });
  }

  /**
   * Sweeps unanswered invitations. Runs on every instance's timer, but the
   * advisory lock inside `runExclusive` ensures only one instance actually
   * performs the sweep per tick.
   */
  @Interval(INVITATION_SWEEP_INTERVAL_MS)
  async sweepExpiredInvitations(): Promise<void> {
    try {
      await this.jobLockService.runExclusive(INVITATION_SWEEP_LOCK, () =>
        this.expireInvitations(),
      );
    } catch (error) {
      this.logger.error(
        `Failed to sweep expired invitations: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    } catch (error: unknown) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.logger.error('Error expiring invitations', err.stack);
    }
  }

  /**
   * Gets the user's token balance, in stroops alongside a display rendering.
   *
   * Both are returned because callers need different ones: the display string
   * is what a UI shows, the stroop string is what has to be echoed back as a
   * stake without losing precision.
   */
  async getUserTokenBalance(
    userId: string,
  ): Promise<{ stroops: Stroops; display: string }> {
    const stroops = await this.tokenService.getUserBalance(userId);
    return { stroops, display: fromStroops(stroops) };
  }

  /**
   * Submits a stake transaction the player signed in their wallet.
   *
   * This is the other half of the `pendingSignatures` returned by
   * {@link create}: the client signs that XDR and posts it back here, and the
   * wager becomes `STAKED` once both players have done so.
   */
  async confirmStake(
    sessionId: string,
    userId: string,
    signedTransaction: string,
  ): Promise<WagerResult> {
    return this.wagerService.confirmStake(sessionId, userId, signedTransaction);
  }

  /**
   * Rebuilds the caller's stake transaction after the first one expired —
   * either its 180-second-plus timeout ran out, or another transaction from
   * that account moved the sequence number it was built against.
   */
  async requestFreshStakeTransaction(
    sessionId: string,
    userId: string,
  ): Promise<WagerResult> {
    return this.wagerService.requestFreshStakeTransaction(sessionId, userId);
  }

  /**
   * Re-checks a wager left mid-settlement against the ledger.
   *
   * Operator tooling rather than gameplay: a crash between submitting a payout
   * and recording it leaves a row in `SETTLING`, and this decides what really
   * happened rather than guessing.
   */
  async reconcileWager(sessionId: string): Promise<WagerResult> {
    return this.wagerService.reconcileWager(sessionId);
  }

  /**
   * Gets wager information for a session the user plays in
   */
  async getSessionWager(sessionId: string, user: User): Promise<Wager | null> {
    await this.findOne(sessionId, user);
    return this.wagerService.getWagerBySessionId(sessionId);
  }

  async getSessionWagerView(sessionId: string, user: User) {
    const wager = await this.getSessionWager(sessionId, user);
    if (!wager) throw new NotFoundException('This session has no wager');
    return this.wagerService.toView(wager, user.id);
  }

  /** Gets the user's wager history. */
  async getUserWagers(
    userId: string,
    limit: number = 10,
    offset: number = 0,
  ): Promise<Wager[]> {
    return this.wagerService.findUserWagers(userId, limit, offset);
  }
}
