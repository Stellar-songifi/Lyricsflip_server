import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  Address,
  Operation,
  Transaction,
  nativeToScVal,
  xdr,
} from '@stellar/stellar-sdk';
import { STELLAR_CONFIG } from '../stellar.constants';
import type { StellarConfig } from '../stellar.config';
import {
  StellarRpcService,
  SubmitResult,
  UnsignedTransaction,
} from './stellar-rpc.service';

/** Result of opening a pot, including the on-chain terms when readable. */
export interface OpenPotResult extends SubmitResult {
  /** Snapshot of the pot as stored on-chain, when it could be read back. */
  pot?: OnChainPot;
}
import type { TransactionSigner } from './transaction-signer';
import { Stroops, toBigInt } from '../amount.util';

/** Lifecycle of a pot, mirroring the contract's `PotStatus` enum. */
export enum PotStatus {
  OPEN = 'Open',
  FUNDED = 'Funded',
  RESOLVED = 'Resolved',
  REFUNDED = 'Refunded',
}

/** A pot as stored by the escrow contract. */
export interface OnChainPot {
  playerA: string;
  playerB: string;
  stake: Stroops;
  fundedA: boolean;
  fundedB: boolean;
  /** Whether player A has already reclaimed their stake via `claim_refund`. */
  claimedA: boolean;
  /** Whether player B has already reclaimed their stake via `claim_refund`. */
  claimedB: boolean;
  status: PotStatus;
  /** Ledger after which a player may reclaim their own stake via `claim_refund`. */
  deadlineLedger: number;
  /**
   * Fee (in basis points) snapshotted when the pot was opened. Resolution
   * charges this snapshot rather than the contract's current config, so
   * changing `set_fee` never alters the terms of an already-open pot.
   */
  feeBps: number;
}

/** Per-participant claim progress, independent of the pot's overall status. */
export interface ClaimProgress {
  playerA: boolean;
  playerB: boolean;
  /** Amount the caller can still reclaim, or `0` when nothing is outstanding. */
  remainingAmount: Stroops;
}

/**
 * Typed client for the LyricsFlip escrow contract.
 *
 * Every method here maps one-to-one onto a contract function, so the shape of
 * the on-chain API stays visible from TypeScript instead of being buried in
 * ad-hoc ScVal construction at each call site.
 */
@Injectable()
export class EscrowContractService {
  private readonly logger = new Logger(EscrowContractService.name);

  constructor(
    @Inject(STELLAR_CONFIG) private readonly config: StellarConfig,
    private readonly rpc: StellarRpcService,
  ) {}

  /**
   * Creates the pot for a session. Signed by the resolver, because only the
   * backend knows which two players a session belongs to.
   */
  async openPot(
    resolver: TransactionSigner,
    sessionId: string,
    playerAAddress: string,
    playerBAddress: string,
    stake: Stroops,
  ): Promise<OpenPotResult> {
    const transaction = await this.rpc.buildInvocation(
      resolver.publicKey(),
      this.config.escrowContractId,
      'open_pot',
      [
        this.sessionIdToScVal(sessionId),
        addressToScVal(playerAAddress),
        addressToScVal(playerBAddress),
        amountToScVal(stake),
      ],
    );

    this.logger.debug(
      `Opening pot for session ${sessionId} with stake ${stake}`,
    );

    const result = await this.rpc.signAndSubmit(transaction, resolver);

    // Surface the pot's immutable terms (deadline ledger and fee snapshot) so
    // the caller can persist them and avoid later `get_pot` lookups. This is
    // best-effort: the pot is already open on-chain, so a failed read must not
    // fail the open itself.
    if (result.success) {
      const pot = await this.getPot(sessionId);
      if (pot) {
        return { ...result, pot };
      }
    }

    return result;
  }

  /**
   * Builds the transaction that moves a player's stake into escrow.
   *
   * The contract requires the *player's* authorisation, so this returns a
   * prepared transaction rather than submitting one: in custodial mode the
   * caller signs it with the derived player key, and in non-custodial mode it
   * is serialised to XDR for the player's wallet.
   */
  async buildStake(
    sourcePublicKey: string,
    sessionId: string,
    playerAddress: string,
  ): Promise<Transaction> {
    // The stake is the one transaction a player, not the backend, has to
    // sign, so it gets its own — configurable — timeout: a player who takes
    // longer than the network default to open their wallet should still be
    // able to request a fresh one rather than being stuck (see buildUnsignedStake).
    return this.rpc.buildInvocation(
      sourcePublicKey,
      this.config.escrowContractId,
      'stake',
      [this.sessionIdToScVal(sessionId), addressToScVal(playerAddress)],
      this.config.stakeTxTimeoutSeconds,
    );
  }

  /** Builds a stake transaction and serialises it for a wallet to sign. */
  async buildUnsignedStake(
    sessionId: string,
    playerAddress: string,
  ): Promise<UnsignedTransaction> {
    const transaction = await this.buildStake(
      playerAddress,
      sessionId,
      playerAddress,
    );

    return this.rpc.toUnsigned(transaction);
  }

  /**
   * Builds the transaction that lets a player reclaim their own stake once the
   * pot's `deadline_ledger` has passed.
   *
   * Like `stake`, the contract requires the *player's* authorisation, so this
   * returns a prepared transaction rather than submitting one.
   */
  async buildClaimRefund(
    sourcePublicKey: string,
    sessionId: string,
    playerAddress: string,
  ): Promise<Transaction> {
    return this.rpc.buildInvocation(
      sourcePublicKey,
      this.config.escrowContractId,
      'claim_refund',
      [this.sessionIdToScVal(sessionId), addressToScVal(playerAddress)],
      this.config.stakeTxTimeoutSeconds,
    );
  }

  /** Builds a `claim_refund` transaction and serialises it for a wallet to sign. */
  async buildUnsignedClaimRefund(
    sessionId: string,
    playerAddress: string,
  ): Promise<UnsignedTransaction> {
    const transaction = await this.buildClaimRefund(
      playerAddress,
      sessionId,
      playerAddress,
    );

    return this.rpc.toUnsigned(transaction);
  }

  /**
   * Submits a stake transaction a wallet signed and handed back.
   *
   * The envelope comes from the client, so it is checked before it goes
   * anywhere: it must be exactly one call to `stake(sessionId, playerAddress)`
   * on the escrow contract. Anything else — a payment, a no-op, another
   * player's stake — is rejected here and never reaches the network.
   */
  async submitSignedStake(
    signedXdr: string,
    sessionId: string,
    playerAddress: string,
    expectedHash?: string | null,
  ): Promise<SubmitResult> {
    let transaction: Transaction;
    try {
      transaction = this.rpc.fromXdr(signedXdr);
    } catch {
      throw new BadRequestException('Not a valid signed transaction envelope');
    }

    // Both checks run before anything touches the network: a superseded or
    // foreign envelope must never be submitted.
    if (
      expectedHash &&
      Buffer.from(transaction.hash()).toString('hex') !== expectedHash
    ) {
      throw new BadRequestException(
        'This stake transaction has expired. Request a new one via ' +
          'POST /game-sessions/:id/stake/transaction and sign that instead.',
      );
    }

    this.assertIsStake(transaction, sessionId, playerAddress);

    return this.rpc.submit(transaction);
  }

  /** Releases the pot to the winner. Resolver-signed. */
  async resolve(
    resolver: TransactionSigner,
    sessionId: string,
    winnerAddress: string,
  ): Promise<SubmitResult> {
    const transaction = await this.rpc.buildInvocation(
      resolver.publicKey(),
      this.config.escrowContractId,
      'resolve',
      [this.sessionIdToScVal(sessionId), addressToScVal(winnerAddress)],
    );

    this.logger.debug(
      `Resolving pot for session ${sessionId} in favour of ${winnerAddress}`,
    );

    return this.rpc.signAndSubmit(transaction, resolver);
  }

  /** Returns every staked amount to the player who staked it. Resolver-signed. */
  async refund(
    resolver: TransactionSigner,
    sessionId: string,
  ): Promise<SubmitResult> {
    const transaction = await this.rpc.buildInvocation(
      resolver.publicKey(),
      this.config.escrowContractId,
      'refund',
      [this.sessionIdToScVal(sessionId)],
    );

    this.logger.debug(`Refunding pot for session ${sessionId}`);

    return this.rpc.signAndSubmit(transaction, resolver);
  }

  /**
   * Reads a pot straight from contract storage.
   *
   * This is the source of truth for reconciliation: when a submission's outcome
   * is ambiguous, the pot's status says whether the funds actually moved.
   *
   * It is deliberately *not* used when listing historical wagers: the pot's
   * immutable details (deadline ledger, fee snapshot) are persisted locally
   * when the pot opens, so history pages perform zero pot lookups.
   */
  async getPot(sessionId: string): Promise<OnChainPot | null> {
    try {
      const raw = (await this.rpc.readContract(
        this.config.resolverPublicKey,
        this.config.escrowContractId,
        'get_pot',
        [this.sessionIdToScVal(sessionId)],
      )) as Record<string, unknown>;

      if (!raw) {
        return null;
      }

      return decodePot(raw);
    } catch (error) {
      this.logger.warn(
        `Could not read pot for session ${sessionId}: ${(error as Error).message}`,
      );
      return null;
    }
  }

  /**
   * Projects the caller's remaining claim into the wager view.
   *
   * Claim progress is tracked per participant so that, after one player has
   * called `claim_refund`, the other still sees their own outstanding amount
   * even though the pot's overall status has not changed.
   */
  getClaimProgress(pot: OnChainPot, callerAddress: string): ClaimProgress {
    const isPlayerA = callerAddress === pot.playerA;
    const isPlayerB = callerAddress === pot.playerB;

    if (!isPlayerA && !isPlayerB) {
      return {
        playerA: pot.claimedA,
        playerB: pot.claimedB,
        remainingAmount: '0',
      };
    }

    const claimed = isPlayerA ? pot.claimedA : pot.claimedB;
    const funded = isPlayerA ? pot.fundedA : pot.fundedB;

    return {
      playerA: pot.claimedA,
      playerB: pot.claimedB,
      remainingAmount: claimed || !funded ? '0' : pot.stake,
    };
  }

  /** Reads a player's balance of the staking token. */
  async getTokenBalance(address: string): Promise<Stroops> {
    const balance = await this.rpc.readContract(
      address,
      this.config.tokenContractId,
      'balance',
      [addressToScVal(address)],
    );

    return decodeBalance(balance);
  }

  /**
   * Throws unless the transaction is the single escrow `stake` call issued for
   * this session and player.
   */
  private assertIsStake(
    transaction: Transaction,
    sessionId: string,
    playerAddress: string,
  ): void {
    const reject = (reason: string): never => {
      throw new BadRequestException(
        `Transaction is not the stake issued for this session: ${reason}`,
      );
    };

    const operations = transaction.operations ?? [];
    if (operations.length !== 1) {
      reject('it must contain exactly one operation');
    }

    const [operation] = operations;
    if (operation.type !== 'invokeHostFunction') {
      reject('it is not a contract invocation');
    }

    const func = (operation as Operation.InvokeHostFunction).func;
    if (func.type !== 'hostFunctionTypeInvokeContract') {
      return reject('it is not a contract invocation');
    }

    const invocation = func.invokeContract;

    const contractId = Address.fromScAddress(
      invocation.contractAddress,
    ).toString();
    if (contractId !== this.config.escrowContractId) {
      reject('it calls the wrong contract');
    }

    if (invocation.functionName.toString() !== 'stake') {
      reject('it does not call stake');
    }

    const [sessionArg, playerArg] = invocation.args;
    if (!sessionArg || !playerArg) {
      reject('it is missing arguments');
    }

    const sessionValue = sessionArg.value();
    if (sessionValue.switch().name !== 'scvString') {
      reject('the session id is not a string');
    }
    if (sessionValue.str().toString() !== sessionId) {
      reject('it is for a different session');
    }

    const playerValue = playerArg.value();
    if (playerValue.switch().name !== 'scvAddress') {
      reject('the player is not an address');
    }
    if (Address.fromScVal(playerValue).toString() !== playerAddress) {
      reject('it is for a different player');
    }
  }

  private sessionIdToScVal(sessionId: string): xdr.ScVal {
    return nativeToScVal(sessionId, { type: 'string' });
  }
}

function addressToScVal(address: string): xdr.ScVal {
  return Address.fromString(address).toScVal();
}

function amountToScVal(amount: Stroops): xdr.ScVal {
  return nativeToScVal(toBigInt(amount), { type: 'i128' });
}

function requireField(
  raw: Record<string, unknown>,
  field: string,
): unknown {
  if (!(field in raw) || raw[field] === undefined || raw[field] === null) {
    throw new Error(
      `Escrow contract interface drift: required field "${field}" is missing from get_pot response`,
    );
  }
  return raw[field];
}

function decodePot(raw: Record<string, unknown>): OnChainPot {
  const status = String(requireField(raw, 'status'));
  if (!Object.values(PotStatus).includes(status as PotStatus)) {
    throw new Error(
      `Escrow contract interface drift: unknown PotStatus variant "${status}"`,
    );
  }

  return {
    playerA: String(requireField(raw, 'player_a')),
    playerB: String(requireField(raw, 'player_b')),
    stake: String(requireField(raw, 'stake')),
    fundedA: Boolean(requireField(raw, 'funded_a')),
    fundedB: Boolean(requireField(raw, 'funded_b')),
    claimedA: Boolean(requireField(raw, 'claimed_a')),
    claimedB: Boolean(requireField(raw, 'claimed_b')),
    feeBps: Number(raw.fee_bps ?? 0),
    status: status as PotStatus,
    deadlineLedger: Number(requireField(raw, 'deadline_ledger')),
  };
}

function decodeBalance(balance: unknown): Stroops {
  if (typeof balance === 'bigint') {
    return balance.toString();
  }
  if (typeof balance === 'number') {
    return String(balance);
  }
  if (typeof balance === 'string') {
    return balance;
  }
  throw new ServiceUnavailableException('Unexpected token balance response');
}
