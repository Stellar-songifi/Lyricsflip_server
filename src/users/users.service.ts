import { lockPlayerPair, orderedPlayers } from '../social/player-pair';
import { submitPlayerReport } from '../moderation/player-report.store';
import { CreatePlayerReportDto } from '../moderation/player-report.dto';
import {
  Injectable,
  BadRequestException,
  ConflictException,
  Inject,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Not, Raw, Repository } from 'typeorm';
import * as bcrypt from 'bcrypt';
import { UpdateUserPreferencesDto } from './dto/update-user-preferences.dto';
import { User } from './entities/user.entity';
import { Cache } from 'cache-manager';
import { Wager, WagerStatus } from '../tokens/entities/wager.entity';
import {
  ITokenService,
  TOKEN_SERVICE,
} from '../tokens/interfaces/token.interface';
import { fromStroops } from '../stellar/amount.util';
import { GameHistory } from '../game-history/entities/game-history.entity';
import { GameRound } from '../game/entities/game-round.entity';
import { DailyChallengeAttempt } from '../challenges/entities/daily-challenge-attempt.entity';
import { currentDailyStreak } from '../challenges/daily-seed.util';
import { Room } from '../rooms/entities/room.entity';
import { RoomUser } from '../rooms/entities/room-user.entity';
import { Lyrics } from '../lyrics/entities/lyrics.entity';
import { Role } from '../auth/roles/role.enum';
import { UserBlock } from '../moderation/user-block.entity';
import { usernameRuleViolation } from '../common/validators/username.validator';

// Wager states that have not yet reached a final outcome. A user involved in
// any wager in one of these states cannot be deleted/deactivated, since doing
// so could leave a wager unresolvable or an escrowed stake unaccounted for.
const NON_TERMINAL_WAGER_STATUSES = [
  WagerStatus.PENDING,
  WagerStatus.AWAITING_STAKES,
  WagerStatus.STAKED,
  WagerStatus.SETTLING,
];
import { AdminUpdateUserDto, UpdateProfileDto } from './dto/update-user.dto';
import { MAX_PAGE_SIZE } from '../common/dto/pagination-query.dto';
import { Optional } from '@nestjs/common';
import { PublicUserDto } from './dto/public-user.dto';
import { AchievementsService } from '../achievements/achievements.service';
import {
  GameSession,
  GameSessionStatus,
} from '../game-sessions/entities/game-session.entity';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { EmailToken } from '../auth/entities/email-token.entity';
import { PasswordResetToken } from '../auth/entities/password-reset-token.entity';
import { Notification } from '../notifications/entities/notification.entity';
import { AuditLog } from '../audit/entities/audit-log.entity';
import { DeleteAccountDto } from './dto/delete-account.dto';
import { StellarAuthService } from '../auth/stellar-auth.service';
import { isVerifiedEmailRequired } from '../auth/verified-email.util';
import { cacheConfig } from '../config/cache.config';

/** Public profiles are cached briefly; they change only after a match. */
const PUBLIC_PROFILE_CACHE_TTL_MS = 60_000;

/** Symbol of the staking token; the balance is never XLM. */
const TOKEN_SYMBOL = 'LYRIC';
export type LeaderboardPeriod = 'weekly' | 'monthly' | 'all';
export type LeaderboardSort = 'xp' | 'level' | 'username';
export type LeaderboardOrder = 'ASC' | 'DESC';

const LEADERBOARD_PERIODS: LeaderboardPeriod[] = ['weekly', 'monthly', 'all'];
const LEADERBOARD_SORTS: LeaderboardSort[] = ['xp', 'level', 'username'];
const LEADERBOARD_ORDERS: LeaderboardOrder[] = ['ASC', 'DESC'];

// SQL column each supported sort ranks by. `xp` is replaced by the period
// aggregate on weekly and monthly boards.
const LEADERBOARD_SORT_COLUMNS: Record<LeaderboardSort, string> = {
  xp: 'users.xp',
  level: 'users.level',
  username: 'users.username',
};

export interface LeaderboardOptions {
  limit?: number;
  offset?: number;
  sort?: LeaderboardSort;
  order?: LeaderboardOrder;
  period?: LeaderboardPeriod;
  genre?: string;
  includeAdmins?: boolean | string;
  userId?: string;
}

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    @InjectRepository(Wager)
    private readonly wagerRepository: Repository<Wager>,
    @Inject(CACHE_MANAGER)
    private cacheManager: Cache,
    @Inject(TOKEN_SERVICE)
    private readonly tokenService: ITokenService,
  ) {}

  // Property injection keeps the constructor stable. Optional because the
  // achievements persistence (R2-66) is not wired up on every deployment;
  // without it public profiles report no achievements.
  @Optional()
  @Inject(AchievementsService)
  private readonly achievementsService?: AchievementsService;

  // Optional so the constructor stays stable; used to re-authenticate
  // wallet-only accounts (no password) via a fresh SEP-10 signature.
  @Optional()
  @Inject(StellarAuthService)
  private readonly stellarAuthService?: StellarAuthService;

  async findAll(limit: number = 20, offset: number = 0) {
    return this.userRepository.find({
      order: { createdAt: 'ASC' },
      take: limit,
      skip: offset,
    });
  }

  async count(): Promise<number> {
    return this.userRepository.count();
  }

  async findOne(id: string) {
    const user = await this.userRepository.findOne({
      where: { id },
    });
    if (!user) {
      throw new NotFoundException(`User with ID ${id} not found`);
    }
    return user;
  }

  /**
   * The one canonical public view of a player (GET /users/:username/public):
   * the fields in PublicUserDto and nothing else. Looked up case-insensitively;
   * deactivated and anonymised accounts are 404. Cached for a minute.
   *
   * First-time players always receive the full shape with explicit empty
   * values: `wins: 0`, `losses: 0`, `winRate: 0`, `achievements: []`, and
   * `level`/`levelTitle` derived from their XP.
   */
  async findPublicProfile(username: string): Promise<PublicUserDto> {
    const cacheKey = `users:public:${username.toLowerCase()}`;
    const cached = await this.cacheManager.get<PublicUserDto>(cacheKey);
    if (cached) {
      return cached;
    }

    const user = await this.userRepository
      .createQueryBuilder('user')
      .where('LOWER(user.username) = LOWER(:username)', { username })
      .andWhere('user.isActive = true')
      .andWhere('user.username NOT LIKE :anonymised', {
        anonymised: 'deleted\\_%',
      })
      .getOne();
    if (!user) {
      throw new NotFoundException(`User with username ${username} not found`);
    }

    const [record, achievements] = await Promise.all([
      this.getHeadToHeadRecord(user.id),
      this.getPublicAchievements(user.id),
    ]);

    const wins = record?.wins ?? 0;
    const losses = record?.losses ?? 0;
    const completedGames = wins + losses;
    const winRate = completedGames > 0 ? wins / completedGames : 0;

    const level = user.level ?? 1;
    const levelTitle = this.getLevelTitle(level);

    const profile = PublicUserDto.from(
      user,
      { wins, losses, winRate, completedGames },
      achievements ?? [],
    );
    await this.cacheManager.set(cacheKey, profile, PUBLIC_PROFILE_CACHE_TTL_MS);
    return profile;
  }

  async getReferrals(userId: string) {
    const [user, referredSignups, rewards] = await Promise.all([
      this.userRepository.findOneOrFail({
        where: { id: userId },
        select: { referralCode: true },
      }),
      this.userRepository.countBy({ referredBy: userId }),
      this.userRepository.query<Array<{ awardedAt: Date }>>(
        `SELECT "awardedAt" FROM referral_rewards
         WHERE "referrerId" = $1 OR "referredId" = $1
         ORDER BY "awardedAt" DESC LIMIT 1`,
        [userId],
      ),
    ]);
    return {
      referralCode: user.referralCode,
      referredSignups,
      referralBadge: rewards[0] ? { awardedAt: rewards[0].awardedAt } : null,
    };
  }

  /**
   * Alias used by the controller for the public profile lookup. Delegates to
   * the canonical projection so controller and internal callers always see
   * identical fields.
   */
  async getPublicProfile(username: string): Promise<PublicUserDto> {
    return this.findPublicProfile(username);
  }

  /**
   * Wins and losses in completed two-player sessions. Wagered matches are
   * sessions too, so they are counted here once, not again from wagers.
   * Sessions that ended without a winner (draws) count as neither.
   *
   * A first-time player with no completed sessions gets `{ wins: 0,
   * losses: 0 }`.
   */
  private async getHeadToHeadRecord(
    userId: string,
  ): Promise<{ wins: number; losses: number }> {
    const row = await this.userRepository.manager
      .getRepository(GameSession)
      .createQueryBuilder('gs')
      .select('COUNT(*) FILTER (WHERE gs.winnerId = :userId)', 'wins')
      .addSelect(
        'COUNT(*) FILTER (WHERE gs.winnerId IS NOT NULL AND gs.winnerId <> :userId)',
        'losses',
      )
      .where('gs.status = :completed', {
        completed: GameSessionStatus.COMPLETED,
      })
      .andWhere('gs.playerTwoId IS NOT NULL')
      .andWhere('(gs."playerId" = :userId OR gs.playerTwoId = :userId)', {
        userId,
      })
      .getRawOne<{ wins: string; losses: string }>();

    return {
      wins: Number(row?.wins ?? 0),
      losses: Number(row?.losses ?? 0),
    };
  }

  /**
   * Public achievements for a player. Returns an empty list when the
   * optional AchievementsService is unavailable or the player has unlocked
   * nothing yet.
   */
  private async getPublicAchievements(userId: string) {
    if (!this.achievementsService) {
      return [];
    }
    const unlocked = (await this.achievementsService.listForUser(userId)) ?? [];
    return unlocked.map(({ code, name, description }) => ({
      code,
      name,
      description,
    }));
  }

  /**
   * Alias used by internal callers for the public profile lookup. Delegates
   * to the canonical projection.
   */
  async findByUsername(username: string): Promise<PublicUserDto> {
    return this.findPublicProfile(username);
  }

  /**
   * Returns the richer self-service profile for the authenticated user:
   * the user record, its level title, the linked wallet, a balance summary
   * and gameplay stats.
   */
  async getProfile(userId: string) {
    const user = await this.findOne(userId);

    const [balance, wagerStats] = await Promise.all([
      this.getTokenBalance(userId),
      this.getWagerStats(userId),
    ]);

    const level = user.level ?? 1;
    const stats = {
      xp: user.xp ?? 0,
      level,
      ...wagerStats,
    };

    const { lastDailyAttemptDate, ...profile } = user;
    return {
      ...profile,
      dailyStreak: currentDailyStreak(user.dailyStreak, lastDailyAttemptDate),
      ...user,
      emailVerified: Boolean(user.emailVerifiedAt),
      levelTitle: this.getLevelTitle(level),
      wallet: user.stellarAddress
        ? {
            address: user.stellarAddress,
            verified: Boolean(user.stellarAddressVerifiedAt),
          }
        : null,
      ...balance,
      stats,
    };
  }

  async getUserTokenBalance(userId: string) {
    const stroops = await this.tokenService.getUserBalance(userId);
    return { stroops, display: fromStroops(stroops) };
  }

  /**
   * The same balance /users/me/balance reports: the mock balance
   * in mock mode, the token contract in stellar mode. A failed RPC call must
   * not take the whole profile down, so it yields `balance: null` and a
   * reason instead.
   */
  private async getTokenBalance(userId: string): Promise<{
    balance: { stroops: string; display: string; symbol: string } | null;
    balanceUnavailableReason?: string;
  }> {
    try {
      const balance = await this.getUserTokenBalance(userId);
      return {
        balance: {
          ...balance,
          symbol: TOKEN_SYMBOL,
        },
      };
    } catch (error) {
      this.logger.warn(
        `Could not read token balance for user ${userId}: ${(error as Error).message}`,
      );
      return {
        balance: null,
        balanceUnavailableReason: 'Token balance is temporarily unavailable',
      };
    }
  }

  /**
   * Wins, losses and wager totals, counted from the wagers table in one
   * aggregate query. Only wagers paid out (WON) have a winner and a loser;
   * refunded wagers count towards the total but neither side's record.
   */
  private async getWagerStats(userId: string) {
    const row = await this.wagerRepository
      .createQueryBuilder('wager')
      .select(
        'COUNT(*) FILTER (WHERE wager.status = :won AND wager.winnerId = :userId)',
        'totalWins',
      )
      .addSelect(
        'COUNT(*) FILTER (WHERE wager.status = :won AND wager.winnerId <> :userId)',
        'totalLosses',
      )
      .addSelect(
        'COUNT(*) FILTER (WHERE wager.status = :refunded)',
        'totalRefunded',
      )
      .addSelect('COUNT(*)', 'totalWagers')
      .addSelect(
        'COALESCE(SUM(wager.stakeStroops) FILTER (WHERE wager.status = :won), 0)::text',
        'totalStakedStroops',
      )
      .where('(wager.playerAId = :userId OR wager.playerBId = :userId)', {
        userId,
      })
      .setParameters({ won: WagerStatus.WON, refunded: WagerStatus.REFUNDED })
      .getRawOne<{
        totalWins: string;
        totalLosses: string;
        totalRefunded: string;
        totalWagers: string;
        totalStakedStroops: string;
      }>();

    return {
      totalWins: Number(row?.totalWins ?? 0),
      totalLosses: Number(row?.totalLosses ?? 0),
      totalRefunded: Number(row?.totalRefunded ?? 0),
      totalWagers: Number(row?.totalWagers ?? 0),
      totalStakedStroops: row?.totalStakedStroops ?? '0',
    };
  }

  /**
   * Alias used by the controller for the authenticated user's profile.
   */
  async getSelfProfile(userId: string) {
    return this.getProfile(userId);
  }

  /**
   * Self-service profile update for the authenticated user. Validates the
   * username format and enforces uniqueness before persisting.
   */
  async updateProfile(userId: string, dto: UpdateProfileDto) {
    const user = await this.findOne(userId);

    if (dto.username && dto.username !== user.username) {
      const violation = usernameRuleViolation(dto.username);
      if (violation) {
        throw new BadRequestException(violation);
      }
      await this.assertUnused(
        { username: dto.username },
        userId,
        'Username already exists',
      );
    }

    Object.assign(user, dto);
    await this.userRepository.save(user);
    await this.cacheManager.del(`user:${userId}`);

    return this.getProfile(userId);
  }

  private getLevelTitle(level: number): string {
    if (level >= 50) return 'Legend';
    if (level >= 30) return 'Master';
    if (level >= 20) return 'Expert';
    if (level >= 10) return 'Veteran';
    if (level >= 5) return 'Apprentice';
    return 'Rookie';
  }

  async reportPlayer(
    reporterId: string,
    playerId: string,
    report: CreatePlayerReportDto,
  ): Promise<void> {
    await submitPlayerReport(this.userRepository.manager, reporterId, playerId, report);
  }

  async blockPlayer(blockerId: string, blockedId: string): Promise<void> {
    if (blockerId === blockedId) {
      throw new BadRequestException('Cannot block your own account');
    }
    if (!(await this.userRepository.existsBy({ id: blockedId }))) {
      throw new NotFoundException('Player not found');
    }
    const [first, second] = orderedPlayers(blockerId, blockedId);
    await this.userRepository.manager.transaction(async (manager) => {
      await lockPlayerPair(manager, first, second);
      await manager.createQueryBuilder().insert().into(UserBlock)
        .values({ blockerId, blockedId }).orIgnore().execute();
      await manager.query(
        'DELETE FROM friendships WHERE "firstId" = $1 AND "secondId" = $2',
        [first, second],
      );
    });
  }

  async unblockPlayer(blockerId: string, blockedId: string): Promise<void> {
    await this.userRepository.manager.delete(UserBlock, {
      blockerId,
      blockedId,
    });
  }

  async update(
    id: string,
    updateUserDto: UpdateProfileDto | AdminUpdateUserDto,
  ) {
    return this.userRepository.manager.transaction(async (manager) => {
      const repository = manager.getRepository(User);
      const user = await repository.findOne({
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!user) {
        throw new NotFoundException(`User with ID ${id} not found`);
      }

      const originalUsername = user.username;
      const before = { role: user.role, isActive: user.isActive };
      const { username } = updateUserDto;
      const email = 'email' in updateUserDto ? updateUserDto.email : undefined;
      if (username && username !== user.username) {
        const violation = usernameRuleViolation(username);
        if (violation) {
          throw new BadRequestException(violation);
        }
        await this.assertUnusedWithRepository(
          repository,
          { username },
          id,
          'Username already exists',
        );
      }
      if (email && email !== user.email) {
        await this.assertUnusedWithRepository(
          repository,
          { email },
          id,
          'Email already exists',
        );
      }

      const nextRole =
        'role' in updateUserDto && updateUserDto.role !== undefined
          ? updateUserDto.role
          : user.role;
      const nextIsActive =
        'isActive' in updateUserDto && updateUserDto.isActive !== undefined
          ? updateUserDto.isActive
          : user.isActive;

      if (
        before.role === Role.Admin &&
        before.isActive &&
        (nextRole !== Role.Admin || !nextIsActive)
      ) {
        const activeAdminCount = await repository.count({
          where: { role: Role.Admin, isActive: true },
        });
        if (activeAdminCount <= 1) {
          throw new ConflictException(
            'The last active admin cannot be demoted or deactivated',
          );
        }
      }

      Object.assign(user, updateUserDto);
      const saved = await repository.save(user);
      const after = { role: saved.role, isActive: saved.isActive };
      Object.defineProperty(saved, 'auditContext', {
        value:
          saved.username === originalUsername
            ? { before, after }
            : {
                before: { ...before, username: originalUsername },
                after: { ...after, username: saved.username },
              },
        enumerable: false,
      });
      await this.cacheManager.del(`user:${id}`);
      return saved;
    });
  }

  private async assertUnusedWithRepository(
    repository: Repository<User>,
    where: { username: string } | { email: string },
    ownId: string,
    message: string,
  ): Promise<void> {
    const [column, value] =
      'username' in where
        ? ['username', where.username]
        : ['email', where.email];
    const taken = await repository.exists({
      where: {
        [column]: Raw((alias) => `LOWER(${alias}) = LOWER(:value)`, { value }),
        id: Not(ownId),
      },
    });
    if (taken) {
      throw new ConflictException(message);
    }
  }

  /**
   * Usernames and emails are unique case-insensitively (see the LOWER()
   * unique indexes), so the check is too: renaming to "ALICE" while "alice"
   * exists is a 409, not a unique-index 500.
   */
  private async assertUnused(
    where: { username: string } | { email: string },
    ownId: string,
    message: string,
  ): Promise<void> {
    const [column, value] =
      'username' in where
        ? ['username', where.username]
        : ['email', where.email];
    const taken = await this.userRepository.exists({
      where: {
        [column]: Raw((alias) => `LOWER(${alias}) = LOWER(:value)`, { value }),
        id: Not(ownId),
      },
    });
    if (taken) {
      throw new ConflictException(message);
    }
  }

  /**
   * Soft-deletes a user: deactivates and anonymizes the account instead of
   * removing the row. A hard delete would cascade into the user's lyric
   * catalogue, game history and wagers (or fail outright on FK constraints),
   * so the account is deactivated and its identifying fields scrubbed while
   * every row that references the user id is preserved.
   */
  async remove(id: string) {
    const activeWager = await this.wagerRepository.findOne({
      where: [
        { playerAId: id, status: In(NON_TERMINAL_WAGER_STATUSES) },
        { playerBId: id, status: In(NON_TERMINAL_WAGER_STATUSES) },
      ],
    });
    if (activeWager) {
      throw new ConflictException(
        'User has an in-progress wager and cannot be deleted until it is resolved',
      );
    }

    const auditResult = await this.userRepository.manager.transaction(
      async (manager) => {
        const repository = manager.getRepository(User);
        const user = await repository.findOne({
          where: { id },
          lock: { mode: 'pessimistic_write' },
        });
        if (!user) {
          throw new NotFoundException(`User with ID ${id} not found`);
        }

        const before = { role: user.role, isActive: user.isActive };
        if (before.role === Role.Admin && before.isActive) {
          const activeAdminCount = await repository.count({
            where: { role: Role.Admin, isActive: true },
          });
          if (activeAdminCount <= 1) {
            throw new ConflictException(
              'The last active admin cannot be deleted',
            );
          }
        }

        // Revoke every refresh token and bump tokenVersion so any access token
        // already issued stops validating immediately (R2-28).
        await manager.delete(RefreshToken, { userId: id });
        user.tokenVersion = (user.tokenVersion ?? 0) + 1;

        user.isActive = false;
        user.email = `deleted-${user.id}@deleted.lyricsflip.local`;
        user.username = `deleted_${user.id}`;
        user.name = null;
        user.stellarAddress = null;
        user.stellarAddressVerifiedAt = null;

        const saved = await manager.save(user);
        const after = { role: saved.role, isActive: saved.isActive };
        return { before, after };
      },
    );

    await this.erasePersonalData(id);
    await this.cacheManager.del(`user:${id}`);

    const result = { message: 'User deactivated successfully' };
    Object.defineProperty(result, 'auditContext', {
      value: auditResult,
      enumerable: false,
    });
    return result;
  }

  /**
   * Self-service account deletion. Requires re-authentication so a stolen
   * access token alone cannot delete the account: either the current password
   * or, for wallet-only (SEP-10) accounts that have no usable password, a
   * fresh SEP-10 signature over a challenge.
   */
  async deleteAccount(userId: string, dto: DeleteAccountDto) {
    const user = await this.userRepository.findOne({
      where: { id: userId },
      select: ['id', 'passwordHash', 'stellarAddress'],
    });
    if (!user) {
      throw new NotFoundException(`User with ID ${userId} not found`);
    }

    const hasPassword =
      typeof user.passwordHash === 'string' && user.passwordHash.length > 0;

    if (dto.password) {
      const matches =
        hasPassword && (await bcrypt.compare(dto.password, user.passwordHash));
      if (!matches) {
        throw new UnauthorizedException('Invalid password');
      }
    } else if (dto.challenge && dto.signature) {
      if (!this.stellarAuthService) {
        throw new UnauthorizedException(
          'Signature re-authentication is unavailable',
        );
      }
      if (!user.stellarAddress) {
        throw new UnauthorizedException('Account has no linked wallet');
      }
      const verified = await this.stellarAuthService.verifySignature(
        user.stellarAddress,
        dto.challenge,
        dto.signature,
      );
      if (!verified) {
        throw new UnauthorizedException('Invalid signature');
      }
    } else {
      throw new BadRequestException(
        'Provide either the current password or a SEP-10 signature',
      );
    }

    return this.remove(userId);
  }

  /**
   * Exports every row of personal data held for a user, for data-portability
   * requests (GDPR/NDPR). Tables included, and the column that ties each one
   * to the user:
   *
   *   users                     id (the profile itself)
   *   game_history              playerId
   *   game_sessions             playerId / playerTwoId
   *   game_rounds               userId
   *   wagers                    playerAId / playerBId
   *   daily_challenge_attempts  userId
   *   room_users                userId (room participation, guesses)
   *   rooms                     hostId
   *   refresh_tokens            userId (sessions; the token hash is omitted)
   *   notifications             userId
   *   audit_logs                actorId, or targetType 'user' + targetId
   *   lyrics                    createdById (lyrics the user added)
   *
   * Deliberately left out: email_tokens and password_reset_tokens, which hold
   * only short-lived secret hashes, not information about the person.
   *
   * There is no catch-all here: if any table fails to load, the request fails
   * with a 5xx rather than returning an export that looks complete but is not.
   */
  async exportData(id: string) {
    const user = await this.findOne(id);
    const manager = this.userRepository.manager;

    const [
      gameHistory,
      gameSessions,
      gameRounds,
      wagers,
      dailyChallengeAttempts,
      roomParticipation,
      roomsHosted,
      sessions,
      notifications,
      auditEntries,
      lyricsAdded,
    ] = await Promise.all([
      manager.getRepository(GameHistory).find({
        where: { playerId: id },
        order: { createdAt: 'DESC' },
      }),
      manager.getRepository(GameSession).find({
        where: [{ player: { id } }, { playerTwoId: id }],
      }),
      manager.getRepository(GameRound).find({ where: { userId: id } }),
      this.wagerRepository.find({
        where: [{ playerAId: id }, { playerBId: id }],
        order: { createdAt: 'DESC' },
      }),
      manager.getRepository(DailyChallengeAttempt).find({
        where: { userId: id },
      }),
      manager.getRepository(RoomUser).find({ where: { userId: id } }),
      manager.getRepository(Room).find({ where: { hostId: id } }),
      manager.getRepository(RefreshToken).find({
        where: { userId: id },
        select: ['id', 'createdAt', 'expiresAt', 'revokedAt'],
        order: { createdAt: 'DESC' },
      }),
      manager.getRepository(Notification).find({
        where: { userId: id },
        order: { createdAt: 'DESC' },
      }),
      manager.getRepository(AuditLog).find({
        where: [{ actorId: id }, { targetType: 'user', targetId: id }],
        order: { timestamp: 'DESC' },
      }),
      manager.getRepository(Lyrics).find({
        where: { createdBy: { id } },
        select: ['id', 'artist', 'songTitle', 'isActive', 'createdAt'],
      }),
    ]);

    return {
      exportedAt: new Date().toISOString(),
      profile: {
        id: user.id,
        email: user.email,
        username: user.username,
        name: user.name,
        stellarAddress: user.stellarAddress,
        preferredGenre: user.preferredGenre,
        preferredDecade: user.preferredDecade,
        xp: user.xp,
        level: user.level,
        isActive: user.isActive,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
      },
      gameHistory,
      gameSessions,
      gameRounds,
      wagers,
      dailyChallengeAttempts,
      roomParticipation,
      roomsHosted,
      sessions,
      notifications,
      auditEntries,
      lyricsAdded,
    };
  }

  /**
   * Update user preferences (genre and decade)
   * @param userId The ID of the user to update
   * @param preferencesDto The preferences to update
   * @returns Updated user with preferences
   */
  async updatePreferences(
    userId: string,
    preferencesDto: UpdateUserPreferencesDto,
  ): Promise<User> {
    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException(`User with ID ${userId} not found`);
    }

    // Update only the provided preferences
    if (preferencesDto.preferredGenre !== undefined) {
      user.preferredGenre = preferencesDto.preferredGenre;
    }
    if (preferencesDto.preferredDecade !== undefined) {
      user.preferredDecade = preferencesDto.preferredDecade;
    }

    // Clear cache for this user if needed
    await this.cacheManager.del(`user:${userId}`);

    return this.userRepository.save(user);
  }

  /**
   * Get user preferences
   * @param userId The ID of the user
   * @returns User preferences
   */
  async getUserPreferences(
    userId: string,
  ): Promise<{ preferredGenre?: string; preferredDecade?: string }> {
    const user = await this.userRepository.findOne({
      where: { id: userId },
      select: ['preferredGenre', 'preferredDecade'],
    });

    if (!user) {
      throw new NotFoundException(`User with ID ${userId} not found`);
    }

    return {
      preferredGenre: user.preferredGenre,
      preferredDecade: user.preferredDecade,
    };
  }

  /**
   * Leaderboard page: `{ data, meta }`, plus `myRank` when a user id is
   * given. Ranks are computed with competition ranking
   * (`RANK() OVER (ORDER BY <score>)`) so tied users share the same rank,
   * matching the rank reported by `getMyRank`.
   *
   * Period boards rank XP earned inside the window: weekly boards from the
   * start of the current UTC week (Monday 00:00) and monthly boards from the
   * first day of the current UTC month, aggregated from the `xpChange` values
   * recorded in `game_history`. The `all` period keeps ranking the stored
   * lifetime `xp` total, so a recent high scorer can outrank the lifetime
   * leader on a short board without changing the all-time board.
   *
   * Accepts either an options object or the legacy positional
   * `(limit, offset, period)` arguments.
   */
  async getLeaderboard(
    optionsOrLimit: LeaderboardOptions | number = {},
    offsetArg: number = 0,
    periodArg: LeaderboardPeriod = 'all',
  ) {
    let limit: number;
    let offset: number;
    let period: LeaderboardPeriod;
    let sort: LeaderboardSort;
    let order: LeaderboardOrder;
    let userId: string | undefined;

    if (typeof optionsOrLimit === 'number') {
      limit = optionsOrLimit;
      offset = offsetArg;
      period = periodArg;
      sort = 'xp';
      order = 'DESC';
    } else {
      limit = optionsOrLimit.limit ?? 20;
      offset = optionsOrLimit.offset ?? 0;
      period = optionsOrLimit.period ?? 'all';
      sort = optionsOrLimit.sort ?? 'xp';
      order = optionsOrLimit.order ?? 'DESC';
      userId = optionsOrLimit.userId;
    }

    if (!LEADERBOARD_PERIODS.includes(period)) {
      throw new BadRequestException(
        `Invalid leaderboard period: ${period}. Expected one of ${LEADERBOARD_PERIODS.join(', ')}`,
      );
    }
    if (!LEADERBOARD_SORTS.includes(sort)) {
      throw new BadRequestException(
        `Invalid leaderboard sort: ${sort}. Expected one of ${LEADERBOARD_SORTS.join(', ')}`,
      );
    }
    if (!LEADERBOARD_ORDERS.includes(order)) {
      throw new BadRequestException(
        `Invalid leaderboard order: ${order}. Expected one of ${LEADERBOARD_ORDERS.join(', ')}`,
      );
    }
    if (!Number.isInteger(limit) || limit < 1 || offset < 0) {
      throw new BadRequestException(
        'Leaderboard limit must be a positive integer and offset non-negative',
      );
    }

    const safeLimit = Math.min(limit, MAX_PAGE_SIZE);
    const safeOffset = Math.max(offset, 0);

    // Cached per page: the same board is requested over and over, and the
    // TTL comes from cacheConfig so it is expressed in milliseconds.
    const cacheKey = [
      'leaderboard',
      sort,
      order,
      period,
      safeLimit,
      safeOffset,
      isVerifiedEmailRequired() ? 'verified' : 'all',
    ].join(':');
    const cached = await this.cacheManager.get<Record<string, unknown>>(cacheKey);
    if (cached) {
      return cached;
    }

    const fragments = this.leaderboardFragments(sort, period);
    const conditions = this.rankedUserConditions();
    const score = fragments.scoreExpression;
    const xp = fragments.xpExpression;

    const rows = await this.userRepository.query(
      `SELECT users.id, users.username, ${xp} AS xp, users.level,
              users."levelTitle",
              RANK() OVER (ORDER BY ${score} ${order}, users.id ASC) AS rank
         FROM users
         ${fragments.join}
        WHERE ${conditions.join(' AND ')}
        ORDER BY ${score} ${order}, users.id ASC
        LIMIT $${fragments.parameters.length + 1}
        OFFSET $${fragments.parameters.length + 2}`,
      [...fragments.parameters, safeLimit, safeOffset],
    );

    const totals = await this.userRepository.query(
      `SELECT COUNT(*)::int AS total
         FROM users
         ${fragments.join}
        WHERE ${conditions.join(' AND ')}`,
      fragments.parameters,
    );

    const result = {
      data: rows.map((row: any) => ({
        ...row,
        xp: Number(row.xp),
        rank: Number(row.rank),
      })),
      meta: {
        total: Number(totals[0]?.total ?? 0),
        limit: safeLimit,
        offset: safeOffset,
        sort,
        order,
      },
      ...(userId ? { myRank: await this.rankOfUser(userId, fragments) } : {}),
    };

    await this.cacheManager.set(cacheKey, result, cacheConfig.leaderboardTtlMs);
    return result;
  }

  /**
   * Conditions shared by every ranked population: active accounts, plus
   * verified ones when AUTH_REQUIRE_VERIFIED_EMAIL is on. The leaderboard
   * page and getMyRank rank exactly this population, so an excluded account
   * can never shift a rank shown on either endpoint.
   */
  private rankedUserConditions(): string[] {
    const conditions = ['users."isActive" = true'];
    if (isVerifiedEmailRequired()) {
      conditions.push('users."emailVerifiedAt" IS NOT NULL');
    }
    return conditions;
  }

  /**
   * SQL pieces both the leaderboard page and getMyRank rank by. Weekly and
   * monthly boards join an aggregate of the `xpChange` values recorded in
   * `game_history` since the start of the window; the `all` board ranks the
   * stored lifetime total, so no join is needed.
   */
  private leaderboardFragments(
    sort: LeaderboardSort,
    period: LeaderboardPeriod,
  ): {
    scoreExpression: string;
    xpExpression: string;
    join: string;
    parameters: unknown[];
  } {
    const periodStart = this.leaderboardPeriodStart(period);
    if (!periodStart) {
      return {
        scoreExpression: LEADERBOARD_SORT_COLUMNS[sort],
        xpExpression: 'users.xp',
        join: '',
        parameters: [],
      };
    }

    return {
      // Ranking by xp on a period board ranks the period aggregate; the
      // other sorts keep ranking their own column.
      scoreExpression:
        sort === 'xp'
          ? 'period_scores."periodXp"'
          : LEADERBOARD_SORT_COLUMNS[sort],
      xpExpression: 'period_scores."periodXp"',
      join: `JOIN (
         SELECT gh."playerId" AS "userId", SUM(gh."xpChange") AS "periodXp"
           FROM game_history gh
          WHERE gh."createdAt" >= $1
          GROUP BY gh."playerId"
       ) period_scores ON period_scores."userId" = users.id`,
      parameters: [periodStart],
    };
  }

  /**
   * UTC start of the window a period ranks; null for 'all', which ranks the
   * stored lifetime total. Weekly windows start Monday 00:00 UTC and monthly
   * windows on the first day of the current UTC month. The window is
   * half-open (`createdAt >= start`), so a change recorded exactly at the
   * cutoff is counted once, by this period only.
   */
  private leaderboardPeriodStart(period: LeaderboardPeriod): Date | null {
    const now = new Date();
    if (period === 'weekly') {
      const start = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
      );
      const daysSinceMonday = (start.getUTCDay() + 6) % 7;
      start.setUTCDate(start.getUTCDate() - daysSinceMonday);
      return start;
    }
    if (period === 'monthly') {
      return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    }
    return null;
  }

  /**
   * Competition rank of one user among the same population, scored by the
   * same expression as the board it is reported next to. Users outside the
   * ranked population - inactive, unverified while verification is required,
   * or without activity inside a period window - are unranked and get null.
   */
  private async rankOfUser(
    userId: string,
    fragments: {
      scoreExpression: string;
      join: string;
      parameters: unknown[];
    },
  ): Promise<number | null> {
    const rows = await this.userRepository.query(
      `SELECT rank FROM (
         SELECT users.id AS id,
                RANK() OVER (ORDER BY ${fragments.scoreExpression} DESC, users.id ASC) AS rank
           FROM users
           ${fragments.join}
          WHERE ${this.rankedUserConditions().join(' AND ')}
       ) ranked
       WHERE ranked.id = $${fragments.parameters.length + 1}`,
      [...fragments.parameters, userId],
    );

    return rows.length ? Number(rows[0].rank) : null;
  }

  /**
   * Rank of a single user on the lifetime board, inside the same ranked
   * population and with the same competition ranking as the leaderboard
   * page, so tied users see the same rank in both places. A player outside
   * that population is unranked and gets `rank: null`.
   */
  async getMyRank(userId: string) {
    const fragments = this.leaderboardFragments('xp', 'all');
    return { rank: await this.rankOfUser(userId, fragments) };
  }

  /**
   * Applies the retention policy (docs/DATA_ARCHIVING.md) to a deleted
   * account's rows outside the users table:
   *
   *   deleted     refresh_tokens, email_tokens, password_reset_tokens,
   *               notifications - no legal reason to keep them
   *   ip cleared  audit_logs where the user was the actor - the rows stay,
   *               as the audit record of what was done, but not from where
   *   kept        wagers (financial record), game_history, game_sessions,
   *               game_rounds, room_users - linked only by id to the
   *               anonymised users row, so they no longer identify anyone
   */
  private async erasePersonalData(userId: string): Promise<void> {
    await this.userRepository.manager.transaction(async (manager) => {
      await manager.delete(RefreshToken, { userId });
      await manager.delete(EmailToken, { userId });
      await manager.delete(PasswordResetToken, { userId });
      await manager.delete(Notification, { userId });
      await manager.update(AuditLog, { actorId: userId }, { ip: null });
    });
  }
}