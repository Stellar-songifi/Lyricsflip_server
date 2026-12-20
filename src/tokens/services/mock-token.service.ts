import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, EntityManager } from 'typeorm';
import { randomBytes } from 'crypto';
import { User } from '../../users/entities/user.entity';
import { Wager, WagerStatus } from '../entities/wager.entity';
import {
  EscrowContext,
  ITokenService,
  ReconcileResult,
  SettlementStatus,
  TokenTransactionResult,
} from '../interfaces/token.interface';
import {
  Stroops,
  addStroops,
  fromStroops,
  isAtLeast,
  multiplyStroops,
  subtractStroops,
} from '../../stellar/amount.util';
import type { SettlementMode } from '../../stellar/stellar.config';

/**
 * In-database settlement backend.
 *
 * It holds the same escrow semantics as the Soroban contract — a pot is opened,
 * funded by both players, then resolved or refunded as a whole — but the funds
 * are rows in Postgres rather than tokens on Stellar. Tests and contributors
 * without a funded testnet account run against this; production runs against
 * {@link StellarTokenService}.
 *
 * Amounts are stroops (1e-7 of a LYRIC), matching the on-chain backend exactly,
 * so switching modes never changes what a wager is worth.
 *
 * Pot state is derived from the persisted `wagers` row (`status`,
 * `playerAStakeTxHash` and `playerBStakeTxHash`) rather than an in-process map,
 * so a pot survives restarts and is shared across instances. Pot mutations
 * happen inside the same transaction as the balance changes, using the existing
 * row lock pattern.
 *
 * `WagerService.createWager` persists the `PENDING` wager row *before* calling
 * {@link openEscrow}, so opening escrow adopts that row and moves it to
 * `AWAITING_STAKES` rather than inserting a second one.
 *
 * ## Lock ordering
 *
 * Every transaction in this service acquires row locks in one canonical global
 * order, so overlapping operations (e.g. two wagers sharing a participant, or a
 * settlement racing a grant) can never deadlock:
 *
 *   1. `users` rows, ordered by ascending `id` (lexicographic);
 *   2. `wagers` rows, ordered by ascending `sessionId` (lexicographic).
 *
 * All locks are taken with `SELECT ... FOR UPDATE` (`pessimistic_write`).
 * Helpers {@link lockUsers} and {@link lockWagers} sort and de-duplicate the
 * requested keys before issuing the queries, and every code path in this
 * service goes through them — never lock a wager before a user, and never lock
 * users in an arbitrary order.

 * ## Settlement parity with the Soroban contract
 *
 * The shared scenario vectors (`src/tokens/scenarios/escrow-scenarios.ts`) are
 * executed against both this backend and the Rust test harness. With fees
 * disabled, the normalized balance deltas must match exactly:
 *
 * - **Win**: both players stake `S`; the winner's delta is `+S` (they get their
 *   own stake back plus the loser's) and the loser's delta is `-S`.
 * - **Draw**: both players stake `S`; each player's delta is `0` (stake returned
 *   in full, no fee).
 * - **One-sided funding**: only one player stakes `S`; `releaseToWinner` fails
 *   with `BothMustStakeError` and `refundEscrow` returns `+S` to the single
 *   staker and `0` to the other player.
 *
 * Documented divergences (each has an explicit expectation in the vectors):
 *
 * - **Fees**: the mock backend never charges a protocol fee, so fee-enabled
 *   vectors expect a zero fee here and a non-zero fee on-chain.
 * - **Refund of a settled pot**: the contract rejects a second refund; the mock
 *   backend also rejects it (`PotSettledError`), so this matches.
 * - **One-sided release**: the contract requires both stakes before release;
 *   the mock backend mirrors this with `BothMustStakeError`.
 */
@Injectable()
export class MockTokenService implements ITokenService {
  readonly settlementMode: SettlementMode = 'mock';

  private readonly logger = new Logger(MockTokenService.name);

  constructor(
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    @InjectRepository(Wager)
    private readonly wagerRepository: Repository<Wager>,
  ) {}

  async openEscrow(context: EscrowContext): Promise<TokenTransactionResult> {
    try {
      await this.userRepository.manager.transaction(
        async (manager: EntityManager) => {
          const [wager] = await this.lockWagers(manager, [context.sessionId]);

          if (!wager) {
            throw new NoPotError(context.sessionId);
          }

          if (wager.status === WagerStatus.SETTLED) {
            throw new PotSettledError();
          }

          if (wager.status === WagerStatus.AWAITING_STAKES) {
            // Already opened (idempotent retry) — nothing to do.
            return;
          }

          if (wager.status !== WagerStatus.PENDING) {
            throw new InvalidPotStateError(wager.status);
          }

          wager.status = WagerStatus.AWAITING_STAKES;
          await manager.save(wager);
        },
      );

      return {
        success: true,
        status: SettlementStatus.CONFIRMED,
        txHash: this.fakeTxHash(),
        message: `Escrow opened for ${fromStroops(context.stake)} LYRIC per player`,
      };
    } catch (error) {
      if (
        error instanceof NoPotError ||
        error instanceof PotSettledError ||
        error instanceof InvalidPotStateError
      ) {
        return this.failure(error.message);
      }

      this.logger.error(
        `Error opening escrow for session ${context.sessionId}`,
        (error as Error).stack,
      );
      return this.failure(
        `Failed to open escrow: ${(error as Error).message}`,
      );
    }
  }

  async stakeTokens(
    userId: string,
    context: EscrowContext,
  ): Promise<TokenTransactionResult> {
    const isPlayerA = userId === context.playerAId;
    const isPlayerB = userId === context.playerBId;

    if (!isPlayerA && !isPlayerB) {
      return this.failure('User is not a player in this wager');
    }

    try {
      const newBalance = await this.userRepository.manager.transaction(
        async (manager: EntityManager) => {
          // Canonical lock order: users (sorted by id) first, then wagers
          // (sorted by sessionId).
          const users = await this.lockUsers(manager, [userId]);
          const user = users.get(userId);

          if (!user) {
            throw new NotFoundException(`User with ID ${userId} not found`);
          }

          const [wager] = await this.lockWagers(manager, [context.sessionId]);

          if (!wager) {
            throw new NoPotError(context.sessionId);
          }

          if (wager.status === WagerStatus.SETTLED) {
            throw new PotSettledError();
          }

          if (wager.status !== WagerStatus.AWAITING_STAKES) {
            throw new InvalidPotStateError(wager.status);
          }

          if (
            (isPlayerA && wager.playerAStakeTxHash) ||
            (isPlayerB && wager.playerBStakeTxHash)
          ) {
            throw new AlreadyStakedError();
          }

          if (!isAtLeast(user.mockBalance, context.stake)) {
            throw new InsufficientBalanceError(user.mockBalance, context.stake);
          }

          user.mockBalance = subtractStroops(user.mockBalance, context.stake);
          await manager.save(user);

          const stakeHash = this.fakeTxHash();
          if (isPlayerA) {
            wager.playerAStakeTxHash = stakeHash;
          } else {
            wager.playerBStakeTxHash = stakeHash;
          }
          await manager.save(wager);

          return user.mockBalance;
        },
      );

      this.logger.debug(
        `Staked ${fromStroops(context.stake)} LYRIC for ${userId}; balance now ${fromStroops(newBalance)}`,
      );

      return {
        success: true,
        status: SettlementStatus.CONFIRMED,
        txHash: this.fakeTxHash(),
        newBalance,
        message: `Staked ${fromStroops(context.stake)} LYRIC`,
      };
    } catch (error) {
      if (
        error instanceof InsufficientBalanceError ||
        error instanceof NoPotError ||
        error instanceof PotSettledError ||
        error instanceof AlreadyStakedError ||
        error instanceof InvalidPotStateError ||
        error instanceof NotFoundException
      ) {
        return this.failure(error.message);
      }

      this.logger.error(
        `Error staking for user ${userId}`,
        (error as Error).stack,
      );
      return this.failure(`Failed to stake: ${(error as Error).message}`);
    }
  }

  /**
   * The mock backend has no wallets, so nothing ever needs a client signature
   * and this can only be reached by a caller that ignored `status`.
   */
  async confirmStake(): Promise<TokenTransactionResult> {
    return this.failure(
      'The mock settlement backend signs stakes itself; there is nothing to confirm',
    );
  }

  async releaseToWinner(
    winnerId: string,
    context: EscrowContext,
  ): Promise<TokenTransactionResult> {
    if (winnerId !== context.playerAId && winnerId !== context.playerBId) {
      return this.failure('The winner must be one of the wagering players');
    }

    const payout = multiplyStroops(context.stake, 2);

    try {
      const newBalance = await this.userRepository.manager.transaction(
        async (manager: EntityManager) => {
          // Canonical lock order: users (sorted by id) first, then wagers
          // (sorted by sessionId).
          const users = await this.lockUsers(manager, [winnerId]);
          const winner = users.get(winnerId);

          if (!winner) {
            throw new NotFoundException(`User with ID ${winnerId} not found`);
          }

          const [wager] = await this.lockWagers(manager, [context.sessionId]);

          if (!wager) {
            throw new NoPotError(context.sessionId);
          }

          if (wager.status === WagerStatus.SETTLED) {
            throw new PotSettledError();
          }

          if (!wager.playerAStakeTxHash || !wager.playerBStakeTxHash) {
            throw new BothMustStakeError();
          }

          winner.mockBalance = addStroops(winner.mockBalance, payout);
          await manager.save(winner);

          wager.status = WagerStatus.SETTLED;
          await manager.save(wager);

          return winner.mockBalance;
        },
      );

      return {
        success: true,
        status: SettlementStatus.CONFIRMED,
        txHash: this.fakeTxHash(),
        newBalance,
        message: `You won ${fromStroops(payout)} LYRIC!`,
      };
    } catch (error) {
      if (
        error instanceof NoPotError ||
        error instanceof PotSettledError ||
        error instanceof BothMustStakeError ||
        error instanceof NotFoundException
      ) {
        return this.failure(error.message);
      }

      this.logger.error(
        `Error releasing pot to winner ${winnerId}`,
        (error as Error).stack,
      );
      return this.failure(
        `Failed to release the pot: ${(error as Error).message}`,
      );
    }
  }

  async refundEscrow(context: EscrowContext): Promise<TokenTransactionResult> {
    try {
      const refunded = await this.userRepository.manager.transaction(
        async (manager: EntityManager) => {
          // Canonical lock order: users (sorted by id) first, then wagers
          // (sorted by sessionId). Both players are locked up front in sorted
          // id order so concurrent refunds of overlapping wagers cannot
          // deadlock on the participant rows.
          const users = await this.lockUsers(manager, [
            context.playerAId,
            context.playerBId,
          ]);

          const [wager] = await this.lockWagers(manager, [context.sessionId]);

          if (!wager) {
            throw new NoPotError(context.sessionId);
          }

          if (wager.status === WagerStatus.SETTLED) {
            throw new PotSettledError();
          }

          // One-sided funding is refunded to whichever players actually staked;
          // each staker's normalized delta is +stake and non-stakers are 0.
          const refunds: string[] = [];
          if (wager.playerAStakeTxHash) refunds.push(context.playerAId);
          if (wager.playerBStakeTxHash) refunds.push(context.playerBId);

          for (const userId of refunds) {
            const user = users.get(userId);

            if (!user) {
              throw new NotFoundException(`User with ID ${userId} not found`);
            }

            user.mockBalance = addStroops(user.mockBalance, context.stake);
            await manager.save(user);
          }

          wager.playerAStakeTxHash = null;
          wager.playerBStakeTxHash = null;
          wager.status = WagerStatus.SETTLED;
          await manager.save(wager);

          return refunds.length;
        },
      );

      return {
        success: true,
        status: SettlementStatus.CONFIRMED,
        txHash: this.fakeTxHash(),
        message: `Refunded ${fromStroops(context.stake)} LYRIC to ${refunded} player(s)`,
      };
    } catch (error) {
      if (
        error instanceof NoPotError ||
        error instanceof PotSettledError ||
        error instanceof NotFoundException
      ) {
        return this.failure(error.message);
      }

      this.logger.error(
        `Error refunding pot for session ${context.sessionId}`,
        (error as Error).stack,
      );
      return this.failure(`Failed to refund: ${(error as Error).message}`);
    }
  }

  /**
   * The mock backend keeps its ledger in Postgres, so there is nothing to
   * reconcile against an external chain. Report the stored state so callers
   * (and the admin tooling) can still see what the backend believes.
   */
  async reconcile(sessionId: string): Promise<ReconcileResult> {
    const wager = await this.wagerRepository.findOne({
      where: { sessionId },
    });

    if (!wager) {
      return {
        success: false,
        status: SettlementStatus.FAILED,
        message: `No pot found for session ${sessionId}`,
      };
    }

    const playerAStaked = Boolean(wager.playerAStakeTxHash);
    const playerBStaked = Boolean(wager.playerBStakeTxHash);

    return {
      success: true,
      status: SettlementStatus.CONFIRMED,
      message: `Mock pot ${sessionId} is ${wager.status} (A staked: ${playerAStaked}, B staked: ${playerBStaked})`,
      onChainState: {
        sessionId,
        status: wager.status,
        playerAStaked,
        playerBStaked,
      },
    };
  }

  /**
   * Credit (or set) a user's mock balance. Used by the admin mock-balance
   * endpoint; the increment is atomic and the user row is locked for the
   * duration of the transaction.
   */
  async grantMockBalance(
    userId: string,
    amount: Stroops,
    mode: 'increment' | 'set' = 'increment',
  ): Promise<TokenTransactionResult> {
    try {
      const newBalance = await this.userRepository.manager.transaction(
        async (manager: EntityManager) => {
          // Canonical lock order: users (sorted by id) first, then wagers
          // (sorted by sessionId). This path only touches a user row.
          const users = await this.lockUsers(manager, [userId]);
          const user = users.get(userId);

          if (!user) {
            throw new NotFoundException(`User with ID ${userId} not found`);
          }

          user.mockBalance =
            mode === 'set'
              ? amount
              : addStroops(user.mockBalance, amount);

          await manager.save(user);
          return user.mockBalance;
        },
      );

      this.logger.log(
        `Granted mock balance to ${userId} (${mode} ${fromStroops(amount)} LYRIC); balance now ${fromStroops(newBalance)}`,
      );

      return {
        success: true,
        status: SettlementStatus.CONFIRMED,
        txHash: this.fakeTxHash(),
        newBalance,
        message: `Mock balance ${mode === 'set' ? 'set to' : 'increased by'} ${fromStroops(amount)} LYRIC`,
      };
    } catch (error) {
      if (error instanceof NotFoundException) {
        return this.failure(error.message);
      }

      this.logger.error(
        `Error granting mock balance to ${userId}`,
        (error as Error).stack,
      );
      return this.failure(
        `Failed to grant mock balance: ${(error as Error).message}`,
      );
    }
  }

  async getUserBalance(userId: string): Promise<Stroops> {
    const user = await this.userRepository.findOne({ where: { id: userId } });

    if (!user) {
      throw new NotFoundException(`User with ID ${userId} not found`);
    }

    return user.mockBalance;
  }

  async hasSufficientTokens(userId: string, amount: Stroops): Promise<boolean> {
    const user = await this.userRepository.findOne({ where: { id: userId } });

    if (!user) {
      return false;
    }

    return isAtLeast(user.mockBalance, amount);
  }

  /**
   * Lock one or more `users` rows in the canonical global lock order
   * (ascending `id`). Duplicate ids are collapsed. Returns a map keyed by id;
   * ids that do not exist are simply absent from the map.
   */
  private async lockUsers(
    manager: EntityManager,
    userIds: string[],
  ): Promise<Map<string, User>> {
    const sortedIds = [...new Set(userIds)].sort();

    if (sortedIds.length === 0) {
      return new Map();
    }

    const users = await manager
      .createQueryBuilder(User, 'user')
      .setLock('pessimistic_write')
      .where('user.id IN (:...userIds)', { userIds: sortedIds })
      .orderBy('user.id', 'ASC')
      .getMany();

    return new Map(users.map((user) => [user.id, user]));
  }

  /**
   * Lock one or more `wagers` rows in the canonical global lock order
   * (ascending `sessionId`). Duplicate session ids are collapsed. Returns the
   * locked wagers in ascending `sessionId` order; session ids that do not
   * exist are simply absent.
   */
  private async lockWagers(
    manager: EntityManager,
    sessionIds: string[],
  ): Promise<Wager[]> {
    const sortedIds = [...new Set(sessionIds)].sort();

    if (sortedIds.length === 0) {
      return [];
    }

    return manager
      .createQueryBuilder(Wager, 'wager')
      .setLock('pessimistic_write')
      .where('wager.sessionId IN (:...sessionIds)', { sessionIds: sortedIds })
      .orderBy('wager.sessionId', 'ASC')
      .getMany();
  }

  private failure(message: string): TokenTransactionResult {
    return {
      success: false,
      status: SettlementStatus.FAILED,
      message,
    };
  }

  private fakeTxHash(): string {
    return `mock_${randomBytes(16).toString('hex')}`;
  }
}

class InsufficientBalanceError extends Error {
  constructor(balance: Stroops, required: Stroops) {
    super(
      `Insufficient balance: have ${fromStroops(balance)}, need ${fromStroops(required)}`,
    );
  }
}

class NoPotError extends Error {
  constructor(sessionId: string) {
    super(`No pot open for session ${sessionId}`);
  }
}

class PotSettledError extends Error {
  constructor() {
    super('This pot has already been settled');
  }
}

class AlreadyStakedError extends Error {
  constructor() {
    super('This player has already staked');
  }
}

class BothMustStakeError extends Error {
  constructor() {
    super('Both players must stake before the pot can be released');
  }
}

class InvalidPotStateError extends Error {
  constructor(status: WagerStatus) {
    super(`Pot is in state ${status} and cannot be used for this operation`);
  }
}