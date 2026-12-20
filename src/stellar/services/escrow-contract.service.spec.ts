import {
  BadRequestException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  Account,
  Address,
  Asset,
  Contract,
  Keypair,
  Networks,
  Operation,
  StrKey,
  Transaction,
  TransactionBuilder,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { EscrowContractService, PotStatus } from './escrow-contract.service';
import { StellarRpcService, SubmitResult } from './stellar-rpc.service';
import type { StellarConfig } from '../stellar.config';

const SESSION_ID = '3f1e4b2a-9c8d-4e7f-a1b2-c3d4e5f60718';

describe('EscrowContractService', () => {
  let service: EscrowContractService;
  let rpc: jest.Mocked<
    Pick<
      StellarRpcService,
      | 'buildInvocation'
      | 'signAndSubmit'
      | 'readContract'
      | 'toUnsigned'
      | 'fromXdr'
      | 'submit'
    >
  >;
  let config: StellarConfig;
  let resolver: Keypair;
  let playerA: string;
  let playerB: string;

  const confirmed: SubmitResult = {
    hash: 'abc123',
    confirmed: true,
    ledger: 42,
  };
  const preparedTransaction = { prepared: true } as unknown as Transaction;

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'debug').mockImplementation();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();

    resolver = Keypair.random();
    playerA = Keypair.random().publicKey();
    playerB = Keypair.random().publicKey();
    config = {
      escrowContractId: StrKey.encodeContract(Keypair.random().rawPublicKey()),
      tokenContractId: StrKey.encodeContract(Keypair.random().rawPublicKey()),
      resolverPublicKey: resolver.publicKey(),
    } as StellarConfig;

    rpc = {
      buildInvocation: jest.fn().mockResolvedValue(preparedTransaction),
      signAndSubmit: jest.fn().mockResolvedValue(confirmed),
      readContract: jest.fn(),
      toUnsigned: jest.fn(),
      fromXdr: jest.fn(),
      submit: jest.fn().mockResolvedValue(confirmed),
    };

    service = new EscrowContractService(
      config,
      rpc as unknown as StellarRpcService,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  /** Decodes the ScVal arguments a call was built with. */
  const argsOf = (call: number = 0) =>
    rpc.buildInvocation.mock.calls[call][3].map((arg) => scValToNative(arg));

  describe('session key encoding', () => {
    it('encodes the session UUID as the contract 16-byte key', async () => {
      await service.openPot(resolver, SESSION_ID, playerA, playerB, '10');

      const sessionKey = argsOf()[0] as Buffer;
      expect(Buffer.isBuffer(sessionKey)).toBe(true);
      expect(sessionKey).toHaveLength(16);
      expect(sessionKey.toString('hex')).toBe(SESSION_ID.replace(/-/g, ''));
    });

    it('accepts a UUID without dashes', async () => {
      await service.refund(resolver, SESSION_ID.replace(/-/g, ''));

      expect((argsOf()[0] as Buffer).toString('hex')).toBe(
        SESSION_ID.replace(/-/g, ''),
      );
    });

    it('rejects a session ID that is not a UUID', async () => {
      // A truncated or non-hex key would silently collide with another pot.
      await expect(service.refund(resolver, 'session-1')).rejects.toThrow(
        /is not a UUID/,
      );

      await expect(
        service.refund(resolver, 'zzzzzzzz-9c8d-4e7f-a1b2-c3d4e5f60718'),
      ).rejects.toThrow(/is not a UUID/);
    });
  });

  describe('openPot', () => {
    it('invokes open_pot as the resolver with both players and the stake', async () => {
      const result = await service.openPot(
        resolver,
        SESSION_ID,
        playerA,
        playerB,
        '105000000',
      );

      expect(rpc.buildInvocation).toHaveBeenCalledWith(
        resolver.publicKey(),
        config.escrowContractId,
        'open_pot',
        expect.any(Array),
      );

      const [, a, b, stake] = argsOf();
      expect(a).toBe(playerA);
      expect(b).toBe(playerB);
      expect(stake).toBe(105000000n);
      expect(result).toEqual(confirmed);
    });

    it('signs with the resolver key', async () => {
      await service.openPot(resolver, SESSION_ID, playerA, playerB, '10');

      expect(rpc.signAndSubmit).toHaveBeenCalledWith(preparedTransaction, [
        resolver,
      ]);
    });

    it('rejects a stake that is not a whole number of stroops', async () => {
      await expect(
        service.openPot(resolver, SESSION_ID, playerA, playerB, '10.5'),
      ).rejects.toThrow(/expected a whole number/);
    });
  });

  describe('stake', () => {
    it('builds the stake transaction from the given source account', async () => {
      await service.buildStake(playerA, SESSION_ID, playerA);

      expect(rpc.buildInvocation).toHaveBeenCalledWith(
        playerA,
        config.escrowContractId,
        'stake',
        expect.any(Array),
      );
      expect(argsOf()[1]).toBe(playerA);
    });

    it('never submits a stake itself, since the player must authorise it', async () => {
      await service.buildStake(playerA, SESSION_ID, playerA);

      expect(rpc.signAndSubmit).not.toHaveBeenCalled();
      expect(rpc.submit).not.toHaveBeenCalled();
    });

    it('serialises an unsigned stake for the player wallet', async () => {
      const unsigned = {
        xdr: 'AAAA...',
        networkPassphrase: 'Test SDF Network ; September 2015',
        hash: 'deadbeef',
      };
      rpc.toUnsigned.mockReturnValue(unsigned);

      const result = await service.buildUnsignedStake(SESSION_ID, playerA);

      // The player pays their own fee, so they are the source account too.
      expect(rpc.buildInvocation).toHaveBeenCalledWith(
        playerA,
        config.escrowContractId,
        'stake',
        expect.any(Array),
      );
      expect(rpc.toUnsigned).toHaveBeenCalledWith(preparedTransaction);
      expect(result).toEqual(unsigned);
    });
  });

  describe('submitSignedStake', () => {
    let wallet: Keypair;

    /** A stake call, with any part swapped out to build a forgery. */
    const stakeCall = ({
      contractId = config.escrowContractId,
      method = 'stake',
      sessionId = SESSION_ID,
      player = wallet.publicKey(),
    } = {}) =>
      new Contract(contractId).call(
        method,
        xdr.ScVal.scvBytes(Buffer.from(sessionId.replace(/-/g, ''), 'hex')),
        new Address(player).toScVal(),
      );

    /** A signed envelope, as a wallet would hand it back. */
    const signedEnvelope = (...operations: xdr.Operation[]) => {
      const builder = new TransactionBuilder(
        new Account(wallet.publicKey(), '1'),
        { fee: '100', networkPassphrase: Networks.TESTNET },
      );
      operations.forEach((operation) => builder.addOperation(operation));
      const transaction = builder.setTimeout(180).build();
      transaction.sign(wallet);
      return transaction.toXDR();
    };

    beforeEach(() => {
      wallet = Keypair.random();
      rpc.fromXdr.mockImplementation(
        (envelope: string) => new Transaction(envelope, Networks.TESTNET),
      );
    });

    it('submits the stake issued for this session and player without re-signing it', async () => {
      const result = await service.submitSignedStake(
        signedEnvelope(stakeCall()),
        SESSION_ID,
        wallet.publicKey(),
      );

      expect(rpc.submit).toHaveBeenCalledTimes(1);
      expect(rpc.signAndSubmit).not.toHaveBeenCalled();
      expect(result).toEqual(confirmed);
    });

    it('rejects a superseded stake without ever submitting it', async () => {
      const superseded = signedEnvelope(stakeCall());
      const latestHash = 'f'.repeat(64);

      await expect(
        service.submitSignedStake(
          superseded,
          SESSION_ID,
          wallet.publicKey(),
          latestHash,
        ),
      ).rejects.toThrow(BadRequestException);

      expect(rpc.submit).not.toHaveBeenCalled();
      expect(rpc.signAndSubmit).not.toHaveBeenCalled();
    });

    it.each([
      [
        'a different session',
        () => stakeCall({ sessionId: '00000000-0000-4000-8000-000000000000' }),
      ],
      [
        'the wrong contract',
        () =>
          stakeCall({
            contractId: StrKey.encodeContract(Keypair.random().rawPublicKey()),
          }),
      ],
      [
        'the wrong player',
        () => stakeCall({ player: Keypair.random().publicKey() }),
      ],
      ['the wrong function', () => stakeCall({ method: 'resolve' })],
      [
        'a payment',
        () =>
          Operation.payment({
            destination: Keypair.random().publicKey(),
            asset: Asset.native(),
            amount: '1',
          }),
      ],
    ])('rejects %s before it reaches the network', async (_, operation) => {
      await expect(
        service.submitSignedStake(
          signedEnvelope(operation()),
          SESSION_ID,
          wallet.publicKey(),
        ),
      ).rejects.toThrow(BadRequestException);
      expect(rpc.submit).not.toHaveBeenCalled();
    });

    it('rejects a stake bundled with other operations', async () => {
      await expect(
        service.submitSignedStake(
          signedEnvelope(stakeCall(), stakeCall()),
          SESSION_ID,
          wallet.publicKey(),
        ),
      ).rejects.toThrow(BadRequestException);
      expect(rpc.submit).not.toHaveBeenCalled();
    });

    it('rejects an envelope that does not parse', async () => {
      await expect(
        service.submitSignedStake('not-xdr', SESSION_ID, wallet.publicKey()),
      ).rejects.toThrow(BadRequestException);
      expect(rpc.submit).not.toHaveBeenCalled();
    });
  });

  describe('resolve and refund', () => {
    it('resolves to the winner as the resolver', async () => {
      const winner = Keypair.random().publicKey();

      await service.resolve(resolver, SESSION_ID, winner);

      expect(rpc.buildInvocation).toHaveBeenCalledWith(
        resolver.publicKey(),
        config.escrowContractId,
        'resolve',
        expect.any(Array),
      );
      expect(argsOf()[1]).toBe(winner);
      expect(rpc.signAndSubmit).toHaveBeenCalledWith(preparedTransaction, [
        resolver,
      ]);
    });

    it('refunds with the session as the only argument', async () => {
      await service.refund(resolver, SESSION_ID);

      expect(rpc.buildInvocation).toHaveBeenCalledWith(
        resolver.publicKey(),
        config.escrowContractId,
        'refund',
        expect.any(Array),
      );
      expect(argsOf()).toHaveLength(1);
    });
  });

  describe('getPot', () => {
    it('maps the contract snake_case fields onto the typed pot', async () => {
      rpc.readContract.mockResolvedValue({
        player_a: playerA,
        player_b: playerB,
        stake: 105000000n,
        funded_a: true,
        funded_b: false,
        status: 'Funded',
      });

      expect(await service.getPot(SESSION_ID)).toEqual({
        playerA,
        playerB,
        stake: '105000000',
        fundedA: true,
        fundedB: false,
        status: PotStatus.FUNDED,
        claimedA: false,
        claimedB: false,
      });
    });

    it('reads the pot without submitting a transaction', async () => {
      rpc.readContract.mockResolvedValue({ status: 'Open' });

      await service.getPot(SESSION_ID);

      expect(rpc.readContract).toHaveBeenCalledWith(
        config.resolverPublicKey,
        config.escrowContractId,
        'get_pot',
        expect.any(Array),
      );
      expect(rpc.signAndSubmit).not.toHaveBeenCalled();
    });

    it('returns null when the pot does not exist', async () => {
      rpc.readContract.mockResolvedValue(null);

      expect(await service.getPot(SESSION_ID)).toBeNull();
    });

    it('returns null rather than throwing when the read fails', async () => {
      // getPot is the reconciliation path; an unreachable RPC must not turn a
      // settled wager into an exception.
      rpc.readContract.mockRejectedValue(new Error('rpc unreachable'));

      expect(await service.getPot(SESSION_ID)).toBeNull();
    });
  });

  describe('claim progress', () => {
    const potWithClaims = (claimedA: boolean, claimedB: boolean) => ({
      player_a: playerA,
      player_b: playerB,
      stake: 105000000n,
      funded_a: true,
      funded_b: true,
      claimed_a: claimedA,
      claimed_b: claimedB,
      status: 'Refunded',
    });

    it('reports the full stake as remaining for both players before any claim', async () => {
      rpc.readContract.mockResolvedValue(potWithClaims(false, false));

      const viewA = await service.getPot(SESSION_ID, playerA);
      const viewB = await service.getPot(SESSION_ID, playerB);

      expect(viewA?.remainingClaim).toBe('105000000');
      expect(viewB?.remainingClaim).toBe('105000000');
    });

    it('reports the remaining claim from each caller perspective after the first claim', async () => {
      rpc.readContract.mockResolvedValue(potWithClaims(true, false));

      const viewA = await service.getPot(SESSION_ID, playerA);
      const viewB = await service.getPot(SESSION_ID, playerB);

      expect(viewA?.remainingClaim).toBe('0');
      expect(viewB?.remainingClaim).toBe('105000000');
    });

    it('reports no remaining claim once both participants have claimed', async () => {
      rpc.readContract.mockResolvedValue(potWithClaims(true, true));

      const viewA = await service.getPot(SESSION_ID, playerA);
      const viewB = await service.getPot(SESSION_ID, playerB);

      expect(viewA?.remainingClaim).toBe('0');
      expect(viewB?.remainingClaim).toBe('0');
    });
  });

  describe('contract interface drift', () => {
    // Fixtures are generated from the Rust contract so that a renamed or
    // removed field surfaces here instead of at response-decoding time.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fixtures = require('../../../test/fixtures/escrow-contract-fixtures.json') as {
      pots: Record<string, Record<string, unknown>>;
      config: Record<string, unknown>;
    };

    it.each(Object.values(PotStatus))(
      'round-trips the %s pot fixture with both players intact',
      async (status) => {
        const fixture = fixtures.pots[status];
        expect(fixture).toBeDefined();
        rpc.readContract.mockResolvedValue(fixture);

        const pot = await service.getPot(SESSION_ID);

        expect(pot).not.toBeNull();
        expect(pot?.status).toBe(status);
        expect(pot?.playerA).toBe(fixture.player_a);
        expect(pot?.playerB).toBe(fixture.player_b);
        expect(pot?.stake).toBe(String(fixture.stake));
      },
    );

    it('decodes the configuration fixture', async () => {
      rpc.readContract.mockResolvedValue(fixtures.config);

      const decoded = await service.getConfig();

      expect(decoded).toEqual(fixtures.config);
    });

    it.each(['player_a', 'player_b', 'stake', 'status'])(
      'fails with the field name when %s is missing from the pot fixture',
      async (field) => {
        const fixture = { ...fixtures.pots[PotStatus.FUNDED] };
        delete fixture[field];
        rpc.readContract.mockResolvedValue(fixture);

        await expect(service.getPot(SESSION_ID)).rejects.toThrow(
          new RegExp(field),
        );
      },
    );
  });

  describe('getTokenBalance', () => {
    it('reads the balance as the address being queried', async () => {
      rpc.readContract.mockResolvedValue(105000000n);

      const balance = await service.getTokenBalance(playerA);

      expect(rpc.readContract).toHaveBeenCalledWith(
        playerA,
        config.tokenContractId,
        'balance',
        expect.any(Array),
      );
      expect(balance).toBe('105000000');
    });

    it('accepts the numeric shapes the SDK may decode an i128 into', async () => {
      for (const [raw, expected] of [
        [105000000n, '105000000'],
        [105000000, '105000000'],
        ['105000000', '105000000'],
      ] as [unknown, string][]) {
        rpc.readContract.mockResolvedValue(raw);
        expect(await service.getTokenBalance(playerA)).toBe(expected);
      }
    });

    it('treats an absent balance as zero', async () => {
      rpc.readContract.mockResolvedValue(null);
      expect(await service.getTokenBalance(playerA)).toBe('0');

      rpc.readContract.mockResolvedValue(undefined);
      expect(await service.getTokenBalance(playerA)).toBe('0');
    });

    it('refuses to stringify an unexpected return shape into a balance', async () => {
      // String({}) is "[object Object]", which would sail through as a balance.
      rpc.readContract.mockResolvedValue({ unexpected: true });

      await expect(service.getTokenBalance(playerA)).rejects.toThrow(
        ServiceUnavailableException,
      );
    });
  });
});
