import { EscrowContractService } from '../../stellar/services/escrow-contract.service';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';
import {
  DEFAULT_PAGE_SIZE,
  toPaginated,
} from '../../common/dto/paginated-response.dto';
import { WagerViewDto } from '../dto/wager-view.dto';
import { DataSource } from 'typeorm';
import { ErrorCode } from '../../common/exceptions/domain.exception';
import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  Inject,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import { DataSource, IsNull, Not, Repository } from 'typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Wager, WagerStatus } from '../entities/wager.entity';
import { User } from '../../users/entities/user.entity';
import {
  EscrowContext,
  ITokenService,
  SettlementStatus,
  TOKEN_SERVICE,
  TokenTransactionResult,
} from '../interfaces/token.interface';
import {
  Stroops,
  assertPositiveStroops,
  fromStroops,
  multiplyStroops,
} from '../../stellar/amount.util';
import type { UnsignedTransaction } from '../../stellar/services/stellar-rpc.service';
import { sanitizeForDisplay } from '../../common/utils/sanitize.util';
import { InFlightSettlementTracker } from './in-flight-settlement.tracker';
import {
  RealtimeEvent,
  WagerStakedPayload,
} from '../../realtime/realtime.events';

export interface CreateWagerDto {
  sessionId: string;
  playerAId: string;
  playerBId: string;
  /** Amount each player stakes, in token base units (stroops). */
  stake: Stroops;
}

export interface WagerResult {
  success: boolean;
  code?: ErrorCode;
  wager?: Wager;
  message?: string;
  /**
   * Transactions the players must sign in their wallets, present when the
   * wager is waiting on non-custodial signatures.
   */
  pendingSignatures?: Array<{
    userId: string;
    transaction: UnsignedTransaction;
  }>;
}

/**
 * Confirmed transfer amounts recorded alongside a settlement receipt.
 * `gross = fee + net` always holds for fee-bearing wins; refunds carry a zero
 * fee and `net` equal to the returned amount.
 */
export interface SettlementReceiptAmounts {
  grossStroops: Stroops;
  feeStroops: Stroops;
  netStroops: Stroops;
}

/**
 * Resolves the token decimals in effect for the active configuration. Used
 * only when snapshotting a new wager; historical rows keep their own snapshot.
 */
function resolveConfiguredDecimals(configService: ConfigService): number {
  const raw = configService.get<number | string>('TOKEN_DECIMALS');
  const parsed = typeof raw === 'string' ? Number(raw) : raw;
  return typeof parsed === 'number' && Number.isFinite(parsed) && parsed >= 0
    ? parsed
    : 7;
}

/**
 * Renders base units using a snapshot of the decimals that were in effect when
 * the wager was recorded. Rows of unknown origin fall back to the current
 * configuration so legacy activity is not reinterpreted silently.
 */
function displayFromStroops(
  stroops: Stroops,
  snapshotDecimals: number | null | undefined,
  fallbackDecimals: number,
): string {
  const decimals =
    typeof snapshotDecimals === 'number' && snapshotDecimals >= 0
      ? snapshotDecimals
      : fallbackDecimals;
  if (decimals === 7) {
    return fromStroops(stroops);
  }
  const divisor = 10 ** decimals;
  return (stroops / divisor).toFixed(decimals).replace(/\.?0+$/, '');
}

/**
 * Runs `worker` over `items` with at most `concurrency` in flight at once.
 */
async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  const limit = Math.max(1, Math.floor(concurrency));
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, () =>
    (async () => {
      while (cursor < items.length) {
        const index = cursor++;
        await worker(items[index]);
      }
    })(),
  );
  await Promise.all(runners);
}
/**
 * Persists a wager row. Kept as a module-level helper so persistence logic is
 * not entangled with the in-flight settlement methods.
 */
function saveWager(
  repository: Repository<Wager>,
  wager: Wager,
): Promise<Wager> {
  return repository.save(wager);
}

/**
 * Marks a wager as `SETTLING` with the chosen winner before any network call.
 */
function markSettling(
  repository: Repository<Wager>,
  wager: Wager,
  winnerId: string,
): Promise<Wager> {
  wager.status = WagerStatus.SETTLING;
  wager.winnerId = winnerId;
  wager.settledAt = new Date();
  return saveWager(repository, wager);
}

/**
 * Returns a wager to `STAKED` so settlement can be retried.
 */
function returnToStaked(
  repository: Repository<Wager>,
  wager: Wager,
  message: string,
): Promise<Wager> {
  wager.status = WagerStatus.STAKED;
  wager.resultMessage = message;
  return saveWager(repository, wager);
}

@Injectable()
export class WagerService {
  private readonly logger = new Logger(WagerService.name);

  constructor(
    @InjectRepository(Wager)
    private readonly wagerRepository: Repository<Wager>,
    private readonly dataSource: DataSource,
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    @Inject(TOKEN_SERVICE)
    private readonly tokenService: ITokenService,
    private readonly configService: ConfigService,
    private readonly settlementTracker: InFlightSettlementTracker,
    @Optional() private readonly escrow?: EscrowContractService,
    @Optional() private readonly eventEmitter?: EventEmitter2,
  ) {}

  /**
   * How long a wager may sit `AWAITING_STAKES` before {@link WagerRefundJob}
   * refunds it. Configurable via `WAGER_STAKE_DEADLINE_MINUTES`, default 15.
   */
  private get stakeDeadlineMs(): number {
    const minutes =
      this.configService.get<number>('WAGER_STAKE_DEADLINE_MINUTES') ?? 15;
    return minutes * 60_000;
  }

  /**
   * Maximum number of concurrent on-chain pot lookups allowed while
   * backfilling legacy rows. Configurable via
   * `WAGER_LEGACY_LOOKUP_CONCURRENCY`, default 4.
   */
  private get legacyLookupConcurrency(): number {
    const configured = this.configService.get<number>(
      'WAGER_LEGACY_LOOKUP_CONCURRENCY',
    );
    return typeof configured === 'number' && configured > 0
      ? Math.floor(configured)
      : 4;
  }

  /** Active Stellar network, snapshotted onto new wager rows. */
  private get activeNetwork(): string {
    return this.configService.get<string>('STELLAR_NETWORK', 'testnet');
  }

  /** Active token decimals, snapshotted onto new wager rows. */
  private get activeDecimals(): number {
    return resolveConfiguredDecimals(this.configService);
  }

  /**
   * Opens an escrow pot for a session and stakes player one into it.
   *
   * Player two is only staked once they accept, through {@link acceptWager};
   * until then the wager stays in `AWAITING_STAKES`. In non-custodial mode the
   * result carries player one's unsigned transaction instead of a stake.
   */
  async createWager(createWagerDto: CreateWagerDto): Promise<WagerResult> {
    const { sessionId, playerAId, playerBId } = createWagerDto;

    let stake: Stroops;
    try {
      stake = assertPositiveStroops(createWagerDto.stake, 'Stake');
    } catch (error) {
      return { success: false, message: (error as Error).message };
    }

    this.logger.debug(
      `Creating wager for session ${sessionId}: ${playerAId} vs ${playerBId} at ${fromStroops(stake)} LYRIC each`,
    );

    const context: EscrowContext = { sessionId, playerAId, playerBId, stake };

    try {
      const [playerA, playerB] = await Promise.all([
        this.requireUser(playerAId, 'Player A'),
        this.requireUser(playerBId, 'Player B'),
      ]);

      if (playerAId === playerBId) {
        return {
          success: false,
          message: 'A player cannot wager against themselves',
        };
      }

      const existingWager = await this.wagerRepository.findOne({
        where: { sessionId },
      });

      if (existingWager) {
        return {
          success: false,
          message: 'Wager already exists for this session',
        };
      }

      const [playerAFunded, playerBFunded] = await Promise.all([
        this.tokenService.hasSufficientTokens(playerAId, stake),
        this.tokenService.hasSufficientTokens(playerBId, stake),
      ]);

      if (!playerAFunded) {
        return {
          success: false,
          code: ErrorCode.INSUFFICIENT_BALANCE,
          message: `${sanitizeForDisplay(playerA.username)} has insufficient LYRIC for this wager (${fromStroops(stake)} required)`,
        };
      }

      if (!playerBFunded) {
        return {
          success: false,
          code: ErrorCode.INSUFFICIENT_BALANCE,
          message: `${sanitizeForDisplay(playerB.username)} has insufficient LYRIC for this wager (${fromStroops(stake)} required)`,
        };
      }

      // Step 1 — record the intent. Committed before anything touches the
      // network, so a pot that is opened on-chain always has a row pointing at
      // it even if the process dies immediately afterwards.
      let wager = this.wagerRepository.create({
        sessionId,
        playerA,
        playerAId,
        playerB,
        playerBId,
        stakeStroops: stake,
        totalPotStroops: multiplyStroops(stake, 2),
        status: WagerStatus.PENDING,
        settlementMode: this.tokenService.settlementMode,
        network: this.activeNetwork,
        tokenDecimals: this.activeDecimals,
      });
      wager = await this.wagerRepository.save(wager);

      // Step 2 — open the pot on-chain.
      const escrowResult = await this.tokenService.openEscrow(context);

      if (!escrowResult.success) {
        await this.markFailed(
          wager,
          `Could not open escrow: ${escrowResult.message}`,
        );
        return { success: false, message: escrowResult.message };
      }

      wager.escrowTxHash = escrowResult.txHash ?? null;
      wager.status = WagerStatus.AWAITING_STAKES;
      // Persist the claim deadline ledger reported by the pot open so listing
      // never has to call getPot for immutable historical details.
      const openedDeadlineLedger = this.extractDeadlineLedger(escrowResult);
      if (openedDeadlineLedger !== null) {
        wager.claimDeadlineLedger = openedDeadlineLedger;
      }
      wager = await this.wagerRepository.save(wager);

      // Step 3 — stake player one only. Player two has not agreed to anything
      // yet, so their funds are not touched until they accept (acceptWager).
      const stakeA = await this.tokenService.stakeTokens(playerAId, context);

      if (stakeA.status === SettlementStatus.PENDING_SIGNATURE) {
        // The stake has not landed yet: remember which transaction we handed
        // out so confirmStake only accepts a signature over this one, and set
        // the deadline so WagerRefundJob can sweep a player who never signs.
        wager.playerALatestStakeHash =
          stakeA.unsignedTransaction?.hash ?? null;
        wager.stakeDeadline = new Date(Date.now() + this.stakeDeadlineMs);
        wager.resultMessage =
          'Sign your stake transaction in your wallet. Player two stakes when they accept.';
        wager = await this.wagerRepository.save(wager);

        return {
          success: true,
          wager,
          message: wager.resultMessage,
          pendingSignatures: [
            {
              userId: playerAId,
              transaction: stakeA.unsignedTransaction as UnsignedTransaction,
            },
          ],
        };
      }

      if (!stakeA.success) {
        const refund = await this.tokenService.refundEscrow(context);

        await this.markFailed(
          wager,
          `Staking failed (${stakeA.message}). ` +
            (refund.success
              ? 'Any stake that landed has been refunded.'
              : `Refund also failed: ${refund.message}. Needs operator attention.`),
        );

        return { success: false, wager, message: wager.resultMessage };
      }

      wager.playerAStakeTxHash = stakeA.txHash ?? null;
      wager.resultMessage = `You staked ${fromStroops(stake)} LYRIC. Waiting for your opponent to accept.`;
      wager = await this.wagerRepository.save(wager);

      return { success: true, wager, message: wager.resultMessage };
    } catch (error) {
      this.logger.error('Error creating wager', (error as Error).stack);
      return {
        success: false,
        message: `Failed to create wager: ${(error as Error).message}`,
      };
    }
  }

  async findById(id: string): Promise<Wager> {
    const wager = await this.wagerRepository.findOne({ where: { id } });
    if (!wager) {
      throw new NotFoundException(`Wager ${id} not found`);
    }
    return wager;
  }

  async confirmStake(
    sessionId: string,
    userId: string,
    signedXdr: string,
  ): Promise<WagerResult> {
    let wager = await this.requireWager(sessionId);

    if (wager.status !== WagerStatus.AWAITING_STAKES) {
      return {
        success: false,
        wager,
        message: `This wager is not awaiting stakes (status: ${wager.status})`,
      };
    }

    if (userId !== wager.playerAId && userId !== wager.playerBId) {
      throw new BadRequestException('You are not a player in this wager');
    }

    const isPlayerA = userId === wager.playerAId;
    const expectedHash = isPlayerA
      ? wager.playerALatestStakeHash
      : wager.playerBLatestStakeHash;

    // The backend checks the envelope against the latest hash offered to
    // this player before submitting anything, so a superseded transaction is
    // rejected (400) without ever reaching the network.
    const result = await this.tokenService.confirmStake(
      userId,
      signedXdr,
      this.contextFor(wager),
      expectedHash,
    );

    // Only a confirmed stake counts. A failed or still-pending transaction
    // still has a hash; keep it aside for reconciliation instead.
    if (result.status !== SettlementStatus.CONFIRMED) {
      if (result.txHash) {
        if (isPlayerA) wager.playerAPendingStakeHash = result.txHash;
        else wager.playerBPendingStakeHash = result.txHash;
        wager = await this.wagerRepository.save(wager);
      }

      return {
        success: false,
        wager,
        message: result.message || 'The stake transaction did not confirm',
      };
    }

    if (isPlayerA) {
      wager.playerAStakeTxHash = result.txHash ?? null;
      wager.playerAPendingStakeHash = null;
    } else {
      wager.playerBStakeTxHash = result.txHash ?? null;
      wager.playerBPendingStakeHash = null;
    }

    wager.resultMessage =
      'Stake confirmed. Waiting for your opponent to sign theirs.';
    wager = await this.wagerRepository.save(wager);

    // Move to STAKED only once both stakes are recorded. The conditional
    // update makes the transition happen exactly once even when both players
    // confirm concurrently.
    const resultMessage = `Wager on! Pot: ${fromStroops(wager.totalPotStroops)} LYRIC`;
    const transition = await this.wagerRepository.update(
      {
        id: wager.id,
        status: WagerStatus.AWAITING_STAKES,
        playerAStakeTxHash: Not(IsNull()),
        playerBStakeTxHash: Not(IsNull()),
      },
      { status: WagerStatus.STAKED, stakeDeadline: null, resultMessage },
    );

    if (transition.affected) {
      wager.status = WagerStatus.STAKED;
      wager.stakeDeadline = null;
      wager.resultMessage = resultMessage;
      this.eventEmitter?.emit(RealtimeEvent.WAGER_STAKED, {
        wagerId: wager.id,
        sessionId: wager.sessionId,
        playerAId: wager.playerAId,
        playerBId: wager.playerBId,
        stakeStroops: wager.stakeStroops,
        totalPotStroops: wager.totalPotStroops,
      } satisfies WagerStakedPayload);
    }

    return { success: true, wager, message: wager.resultMessage };
  }

  /**
   * Conditionally transitions a wager to `settled` using a single UPDATE so
   * concurrent callers cannot double-settle. Emits `wager.settled` after commit.
   */
  async resolveWagerWithWinner(
    sessionId: string,
    winnerId: string,
  ): Promise<WagerResult> {
    const wager = await this.requireWager(sessionId);

    if (
      wager.status === WagerStatus.WON ||
      wager.status === WagerStatus.REFUNDED
    ) {
      return {
        success: true,
        wager,
        message: 'Wager already settled',
      };
    }

    if (wager.status !== WagerStatus.STAKED) {
      return {
        success: false,
        wager,
        message: `Cannot settle a wager in status ${wager.status}`,
      };
    }

    if (winnerId !== wager.playerAId && winnerId !== wager.playerBId) {
      throw new BadRequestException('Winner is not a player in this wager');
    }

    if (this.settlementTracker.isInFlight(sessionId)) {
      return {
        success: false,
        wager,
        message: 'A settlement for this wager is already in progress',
      };
    }

    this.settlementTracker.begin(sessionId);

    try {
      // Step 1 — commit the intent before touching the network.
      wager = await markSettling(this.wagerRepository, wager, winnerId);

      // Step 2 — pay out, outside any database transaction.
      const payout = await this.tokenService.payout(
        winnerId,
        wager.totalPotStroops,
        this.contextFor(wager),
      );

      wager.settlementTxHash = payout.txHash ?? null;

      if (payout.status === SettlementStatus.PENDING_SIGNATURE) {
        // The payout has not landed yet. Leave the wager in SETTLING so
        // reconcileWager can confirm it once the signature is submitted.
        wager.resultMessage =
          'Payout transaction is awaiting a wallet signature.';
        wager = await this.wagerRepository.save(wager);

        return {
          success: true,
          wager,
          message: wager.resultMessage,
          pendingSignatures: payout.unsignedTransaction
            ? [
                {
                  userId: winnerId,
                  transaction: payout.unsignedTransaction,
                },
              ]
            : undefined,
        };
      }

      if (!payout.success) {
        // The payout failed outright. Put the wager back so an operator can
        // retry rather than leaving it stuck in SETTLING.
        wager = await returnToStaked(
          this.wagerRepository,
          wager,
          `Payout failed: ${payout.message}`,
        );

        return { success: false, wager, message: wager.resultMessage };
      }

      // Step 3 — commit the observed outcome.
      wager.status = WagerStatus.WON;
      const winAmounts = this.buildWinReceiptAmounts(wager, payout);
      this.applySettlementReceipt(wager, winAmounts);
      wager.resultMessage = `Winner paid ${displayFromStroops(
        winAmounts.netStroops,
        wager.tokenDecimals,
        this.activeDecimals,
      )} LYRIC`;
      wager = await this.wagerRepository.save(wager);

      return { success: true, wager, message: wager.resultMessage };
    } finally {
      this.settlementTracker.end(sessionId);
    }
  }

  /**
   * Refunds both stakes and records the match as a draw.
   */
  async resolveWagerAsDraw(sessionId: string): Promise<WagerResult> {
    const wager = await this.requireWager(sessionId);

    if (
      wager.status === WagerStatus.REFUNDED ||
      wager.status === WagerStatus.WON
    ) {
      return { success: true, wager, message: 'Wager already settled' };
    }

    if (wager.status !== WagerStatus.STAKED) {
      return {
        success: false,
        wager,
        message: `Cannot settle a wager in status ${wager.status}`,
      };
    }

    if (this.settlementTracker.isInFlight(sessionId)) {
      return {
        success: false,
        wager,
        message: 'A settlement for this wager is already in progress',
      };
    }

    this.settlementTracker.begin(sessionId);

    try {
      // Step 1 — commit the intent before touching the network.
      wager.status = WagerStatus.SETTLING;
      wager.winnerId = null;
      wager.settledAt = new Date();
      wager = await saveWager(this.wagerRepository, wager);

      // Step 2 — refund both stakes, outside any database transaction.
      const refund = await this.tokenService.refundEscrow(
        this.contextFor(wager),
      );

      wager.settlementTxHash = refund.txHash ?? null;

      if (refund.status === SettlementStatus.PENDING_SIGNATURE) {
        wager.resultMessage =
          'Refund transaction is awaiting a wallet signature.';
        wager = await saveWager(this.wagerRepository, wager);

        return {
          success: true,
          wager,
          message: wager.resultMessage,
          pendingSignatures: refund.unsignedTransaction
            ? [
                {
                  userId: wager.playerAId,
                  transaction: refund.unsignedTransaction,
                },
              ]
            : undefined,
        };
      }

      if (!refund.success) {
        wager = await returnToStaked(
          this.wagerRepository,
          wager,
          `Refund failed: ${refund.message}`,
        );

        return { success: false, wager, message: wager.resultMessage };
      }

      // Step 3 — commit the observed outcome.
      wager.status = WagerStatus.REFUNDED;
      const refundAmounts = this.buildRefundReceiptAmounts(wager, refund);
      this.applySettlementReceipt(wager, refundAmounts);
      wager.resultMessage = 'Draw — both stakes refunded';
      wager = await saveWager(this.wagerRepository, wager);

      return { success: true, wager, message: wager.resultMessage };
    } finally {
      this.settlementTracker.end(sessionId);
    }
  }

  /**
   * Resolves a wager left in `SETTLING` by a crash or an unconfirmed payout.
   *
   * Looks the recorded settlement transaction up on-chain: if it landed the
   * wager is finalised, if it did not the wager is returned to `STAKED` so it
   * can be settled again.
   */
  async reconcileWager(sessionId: string): Promise<WagerResult> {
    const wager = await this.requireWager(sessionId);

    if (wager.status !== WagerStatus.SETTLING) {
      return {
        success: true,
        wager,
        message: `Nothing to reconcile (status: ${wager.status})`,
      };
    }

    if (!wager.settlementTxHash) {
      // No transaction was ever recorded, so nothing can have landed.
      const saved = await returnToStaked(
        this.wagerRepository,
        wager,
        'Settlement was never submitted; retry settlement.',
      );

      return { success: false, wager: saved, message: saved.resultMessage };
    }

    const confirmed = await this.tokenService.isTransactionConfirmed(
      wager.settlementTxHash,
    );

    if (!confirmed) {
      const saved = await returnToStaked(
        this.wagerRepository,
        wager,
        'Settlement transaction did not land; wager returned for retry.',
      );

      return { success: false, wager: saved, message: saved.resultMessage };
    }

    wager.status = wager.winnerId ? WagerStatus.WON : WagerStatus.REFUNDED;
    if (!wager.settlementGrossStroops) {
      const amounts = wager.winnerId
        ? this.buildWinReceiptAmounts(wager, null)
        : this.buildRefundReceiptAmounts(wager, null);
      this.applySettlementReceipt(wager, amounts);
    }
    wager.resultMessage = wager.winnerId
      ? `Winner paid ${displayFromStroops(
          wager.settlementNetStroops ?? wager.totalPotStroops,
          wager.tokenDecimals,
          this.activeDecimals,
        )} LYRIC`
      : 'Draw — both stakes refunded';
    const saved = await this.wagerRepository.save(wager);

    return { success: true, wager: saved, message: saved.resultMessage };
  }

  /**
   * Settles a wager from a match outcome: a winner, or a draw when
   * `winnerId` is null.
   */
  async settle(sessionId: string, winnerId: string | null): Promise<WagerResult> {
    return winnerId
      ? this.resolveWagerWithWinner(sessionId, winnerId)
      : this.resolveWagerAsDraw(sessionId);
  }

  async getWagerBySessionId(sessionId: string): Promise<Wager | null> {
    return this.wagerRepository.findOne({
      where: { sessionId },
      relations: { playerA: true, playerB: true },
      select: { playerA: { username: true }, playerB: { username: true } },
    });
  }

  async getUserWagers(userId: string): Promise<Wager[]> {
    return this.findUserWagers(userId);
  }

  async findUserWagers(
    userId: string,
    limit?: number,
    offset?: number,
  ): Promise<Wager[]> {
    return this.wagerRepository.find(
      this.historyOptions(userId, limit, offset),
    );
  }

  async getUserWagerPage(userId: string, query: PaginationQueryDto) {
    const limit = query.limit ?? DEFAULT_PAGE_SIZE;
    const offset = query.offset ?? 0;

    // Stored history is the source of truth: fetch rows and the original total
    // independently so ledger enrichment can never shrink or reject the page.
    const [wagers, total] = await this.wagerRepository.findAndCount(
      this.historyOptions(userId, limit, offset),
    );

    // Optional ledger enrichment is isolated per row. A failing pot lookup
    // degrades only that entry's freshness, never the whole page.
    const settled = await Promise.allSettled(
      wagers.map((wager) => this.toView(wager, userId)),
    );

    const data = settled.map((result, index) => {
      if (result.status === 'fulfilled') {
        return result.value;
      }
      const wager = wagers[index];
      this.logger.warn(
        `Ledger enrichment failed for wager ${wager.id}: ${(result.reason as Error)?.message}`,
      );
      return this.toViewFromStored(wager, userId, 'unavailable');
    });

    return toPaginated(data, total, limit, offset);
  }

  private historyOptions(userId: string, limit?: number, offset?: number) {
    return {
      where: [{ playerAId: userId }, { playerBId: userId }],
      relations: { playerA: true, playerB: true },
      select: { playerA: { username: true }, playerB: { username: true } },
      order: { createdAt: 'DESC', id: 'DESC' } as const,
      take: limit,
      skip: offset,
    };
  }

  /**
   * Backfills `claimDeadlineLedger` for legacy Stellar rows that were recorded
   * before the deadline was persisted at pot-open time. Lookups are bounded by
   * {@link legacyLookupConcurrency} so a large legacy page cannot fan out into
   * unbounded RPC traffic.
   */
  async backfillClaimDeadlines(
    limit = 100,
  ): Promise<{ scanned: number; updated: number }> {
    if (!this.escrow) {
      return { scanned: 0, updated: 0 };
    }

    const legacyRows = await this.wagerRepository.find({
      where: {
        settlementMode: 'stellar',
        escrowTxHash: Not(IsNull()),
        claimDeadlineLedger: IsNull(),
      },
      order: { createdAt: 'ASC', id: 'ASC' } as const,
      take: limit,
    });

    let updated = 0;
    await runWithConcurrency(
      legacyRows,
      this.legacyLookupConcurrency,
      async (wager) => {
        try {
          const pot = await this.escrow?.getPot(wager.sessionId);
          const deadlineLedger = pot?.deadlineLedger ?? null;
          if (deadlineLedger === null) {
            return;
          }
          await this.wagerRepository.update(
            { id: wager.id, claimDeadlineLedger: IsNull() },
            { claimDeadlineLedger: deadlineLedger },
          );
          updated += 1;
        } catch (error) {
          this.logger.warn(
            `Failed to backfill claim deadline for wager ${wager.id}: ${(error as Error).message}`,
          );
        }
      },
    );

    return { scanned: legacyRows.length, updated };
  }

  async toView(wager: Wager, userId: string): Promise<WagerViewDto> {
    const isStellar = wager.settlementMode === 'stellar';

    let pot: Awaited<ReturnType<EscrowContractService['getPot']>> | null = null;
    let freshness: WagerViewDto['freshness'] = 'fresh';

    if (isStellar && wager.escrowTxHash) {
      if (!this.escrow) {
        freshness = 'unavailable';
      } else {
        try {
          pot = await this.escrow.getPot(wager.sessionId);
        } catch (error) {
          this.logger.warn(
            `Pot lookup failed for wager ${wager.id}: ${(error as Error)?.message}`,
          );
          freshness = 'unavailable';
        }
      }
    }

    return this.buildView(wager, userId, pot, freshness);
  }

  /**
   * Builds a view from stored data only, used when ledger enrichment fails.
   * The freshness flag distinguishes unavailable ledger data from a genuinely
   * absent deadline.
   */
  private toViewFromStored(
    wager: Wager,
    userId: string,
    freshness: WagerViewDto['freshness'],
  ): WagerViewDto {
    return this.buildView(wager, userId, null, freshness);
  }

  private buildView(
    wager: Wager,
    userId: string,
    pot: Awaited<ReturnType<EscrowContractService['getPot']>> | null,
    freshness: WagerViewDto['freshness'],
  ): WagerViewDto {
    const isStellar = wager.settlementMode === 'stellar';
    // Prefer the network snapshotted when the wager was recorded so a later
    // configuration change cannot rewrite historical explorer links.
    const network =
      wager.network ??
      this.configService.get<string>('STELLAR_NETWORK', 'testnet');
    const fallbackDecimals = this.activeDecimals;

    const transaction = (hash: string | null | undefined) =>
      hash
        ? {
            hash,
            explorerUrl:
              isStellar && (network === 'public' || network === 'testnet')
                ? `https://stellar.expert/explorer/${network}/tx/${encodeURIComponent(hash)}`
                : null,
          }
        : null;

    const opponent =
      wager.playerAId === userId
        ? wager.playerB
        : wager.playerBId === userId
          ? wager.playerA
          : null;

    const grossStroops =
      wager.settlementGrossStroops ?? wager.totalPotStroops;
    const feeStroops = wager.settlementFeeStroops ?? 0;
    const netStroops =
      wager.settlementNetStroops ?? Math.max(0, grossStroops - feeStroops);
    // Project the caller's remaining claim independently of the pot status so
    // each participant can tell whether their own refund is still outstanding.
    const remainingClaim = this.computeRemainingClaim(wager, userId, pot);

    return {
      id: wager.id,
      sessionId: wager.sessionId,
      stake: {
        stroops: wager.stakeStroops,
        display: displayFromStroops(
          wager.stakeStroops,
          wager.tokenDecimals,
          fallbackDecimals,
        ),
      },
      totalPot: {
        stroops: wager.totalPotStroops,
        display: displayFromStroops(
          wager.totalPotStroops,
          wager.tokenDecimals,
          fallbackDecimals,
        ),
      },
      grossPot: {
        stroops: grossStroops,
        display: displayFromStroops(
          grossStroops,
          wager.tokenDecimals,
          fallbackDecimals,
        ),
      },
      platformFee: {
        stroops: feeStroops,
        display: displayFromStroops(
          feeStroops,
          wager.tokenDecimals,
          fallbackDecimals,
        ),
      },
      netPayout: {
        stroops: netStroops,
        display: displayFromStroops(
          netStroops,
          wager.tokenDecimals,
          fallbackDecimals,
        ),
      },
      opponentUsername: opponent?.username ?? null,
      status: wager.status,
      escrow: transaction(wager.escrowTxHash),
      playerAStake: transaction(wager.playerAStakeTxHash),
      playerBStake: transaction(wager.playerBStakeTxHash),
      settlement: transaction(wager.settlementTxHash),
      claimDeadlineLedger: wager.claimDeadlineLedger ?? null,
      stakeDeadline: wager.stakeDeadline ?? null,
      freshness,
      remainingClaim,
    };
  }

  /**
   * Extracts the claim deadline ledger from an escrow open result, tolerating
   * the different shapes the token/escrow services may return.
   */
  private extractDeadlineLedger(result: unknown): number | null {
    if (!result || typeof result !== 'object') {
      return null;
    }
    const candidate = result as Record<string, unknown>;
    const direct =
      candidate.deadlineLedger ??
      candidate.claimDeadlineLedger ??
      (candidate.pot as Record<string, unknown> | undefined)?.deadlineLedger;
    return typeof direct === 'number' && Number.isFinite(direct)
      ? direct
      : null;
  }

  /**
   * Builds the settlement receipt amounts for a win. Uses the confirmed
   * transfer amounts when the token service reports them, otherwise derives
   * the fee from the gross pot so `gross = fee + net` always holds.
   */
  private buildWinReceiptAmounts(
    wager: Wager,
    payout: TokenTransactionResult | null,
  ): SettlementReceiptAmounts {
    const grossStroops = wager.totalPotStroops;
    const reported = payout as unknown as Record<string, unknown> | null;
    const reportedFee = reported?.feeStroops;
    const reportedNet = reported?.netStroops ?? reported?.amountStroops;

    let feeStroops: Stroops;
    if (typeof reportedFee === 'number' && Number.isFinite(reportedFee)) {
      feeStroops = Math.max(0, reportedFee);
    } else if (
      typeof reportedNet === 'number' &&
      Number.isFinite(reportedNet)
    ) {
      feeStroops = Math.max(0, grossStroops - reportedNet);
    } else {
      feeStroops = 0;
    }

    const netStroops = Math.max(0, grossStroops - feeStroops);
    return { grossStroops, feeStroops, netStroops };
  }

  /**
   * Builds the settlement receipt amounts for a refund: zero fee and the
   * returned amount as net.
   */
  private buildRefundReceiptAmounts(
    wager: Wager,
    refund: TokenTransactionResult | null,
  ): SettlementReceiptAmounts {
    const reported = refund as unknown as Record<string, unknown> | null;
    const reportedNet = reported?.netStroops ?? reported?.amountStroops;
    const returned =
      typeof reportedNet === 'number' && Number.isFinite(reportedNet)
        ? Math.max(0, reportedNet)
        : wager.totalPotStroops;
    return { grossStroops: returned, feeStroops: 0, netStroops: returned };
  }

  private applySettlementReceipt(
    wager: Wager,
    amounts: SettlementReceiptAmounts,
  ): void {
    wager.settlementGrossStroops = amounts.grossStroops;
    wager.settlementFeeStroops = amounts.feeStroops;
    wager.settlementNetStroops = amounts.netStroops;
  }
  /**
   * Computes the amount the requesting participant can still claim from the
   * pot, based on the decoded on-chain claim state. Returns `null` when the
   * caller is not a participant, the pot is unavailable, or both participants
   * have already claimed.
   */
  private computeRemainingClaim(
    wager: Wager,
    userId: string,
    pot: Awaited<ReturnType<EscrowContractService['getPot']>> | null | undefined,
  ): { stroops: Stroops; display: string } | null {
    if (!pot) {
      return null;
    }

    const isPlayerA = wager.playerAId === userId;
    const isPlayerB = wager.playerBId === userId;
    if (!isPlayerA && !isPlayerB) {
      return null;
    }

    const claims = (
      pot as unknown as {
        claimed?: { playerA?: boolean; playerB?: boolean };
        playerAClaimed?: boolean;
        playerBClaimed?: boolean;
      }
    );

    const playerAClaimed =
      claims.claimed?.playerA ?? claims.playerAClaimed ?? false;
    const playerBClaimed =
      claims.claimed?.playerB ?? claims.playerBClaimed ?? false;

    if (playerAClaimed && playerBClaimed) {
      return null;
    }

    const callerClaimed = isPlayerA ? playerAClaimed : playerBClaimed;
    if (callerClaimed) {
      return null;
    }

    const stroops = wager.stakeStroops;
    return { stroops, display: fromStroops(stroops) };
  }

  /**
   * Records a wager as failed with an operator-visible reason.
   */
  private async markFailed(wager: Wager, message: string): Promise<Wager> {
    wager.status = WagerStatus.FAILED;
    wager.resultMessage = message;
    this.logger.warn(`Wager ${wager.sessionId} failed: ${message}`);
    return saveWager(this.wagerRepository, wager);
  }
}
