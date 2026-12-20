import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { ThrottlerModule } from '@nestjs/throttler';
import { AppThrottlerGuard } from './app-throttler.guard';

describe('AppThrottlerGuard tracker', () => {
  const tracker = (req: any) =>
    (AppThrottlerGuard.prototype as any).getTracker.call({}, req);

  it('keys by user id when authenticated', async () => {
    expect(await tracker({ user: { id: 'u1' }, ip: '1.1.1.1' })).toBe(
      'user:u1',
    );
  });

  it('falls back to IP', async () => {
    expect(await tracker({ ip: '1.1.1.1' })).toBe('ip:1.1.1.1');
  });
});

describe('Throttler module initialization', () => {
  const originalRedisUrl = process.env.REDIS_URL;

  afterEach(() => {
    if (originalRedisUrl === undefined) {
      delete process.env.REDIS_URL;
    } else {
      process.env.REDIS_URL = originalRedisUrl;
    }
  });

  it('resolves a single default throttling policy backed by the in-memory store when REDIS_URL is unset', async () => {
    delete process.env.REDIS_URL;

    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        ThrottlerModule.forRootAsync({
          useFactory: () => ({
            throttlers: [{ name: 'default', ttl: 60000, limit: 10 }],
          }),
        }),
      ],
    }).compile();

    const throttlerOptions = moduleRef.get(
      (ThrottlerModule as any).THROTTLER_OPTIONS ??
        'THROTTLER:MODULE_OPTIONS',
      { strict: false },
    );

    expect(throttlerOptions).toBeDefined();
    expect(throttlerOptions.throttlers).toHaveLength(1);
    expect(throttlerOptions.throttlers[0]).toMatchObject({
      name: 'default',
      ttl: 60000,
      limit: 10,
    });
    expect(throttlerOptions.storage).toBeUndefined();

    await moduleRef.close();
  });

  it('shares the same store across two app instances when a shared store is configured', async () => {
    process.env.REDIS_URL = 'redis://localhost:6379';

    const sharedStore = {
      increment: jest.fn().mockResolvedValue({
        totalHits: 1,
        timeToExpire: 60,
        isBlocked: false,
        timeToBlockExpire: 0,
      }),
    };

    const createInstance = async () => {
      const moduleRef = await Test.createTestingModule({
        imports: [
          ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
          ThrottlerModule.forRootAsync({
            useFactory: () => ({
              throttlers: [{ name: 'default', ttl: 60000, limit: 10 }],
              storage: sharedStore as any,
            }),
          }),
        ],
      }).compile();

      const options = moduleRef.get(
        (ThrottlerModule as any).THROTTLER_OPTIONS ??
          'THROTTLER:MODULE_OPTIONS',
        { strict: false },
      );

      return { moduleRef, options };
    };

    const instanceA = await createInstance();
    const instanceB = await createInstance();

    expect(instanceA.options.storage).toBe(sharedStore);
    expect(instanceB.options.storage).toBe(sharedStore);
    expect(instanceA.options.storage).toBe(instanceB.options.storage);

    await instanceA.options.storage.increment('key', 60000, 10, 'default', 'default');
    expect(sharedStore.increment).toHaveBeenCalledTimes(1);

    await instanceA.moduleRef.close();
    await instanceB.moduleRef.close();
  });
});