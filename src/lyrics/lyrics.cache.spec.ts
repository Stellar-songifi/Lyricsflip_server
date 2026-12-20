import { LyricsService } from './lyrics.service';

// R4-076: one cache implementation. A warm read is served from cache; after
// clearCache the loader runs again and getCacheStats reflects both steps.
describe('LyricsService cache (R4-076)', () => {
  function setup() {
    const store = new Map<string, unknown>();
    const cache = {
      get: jest.fn(async (k: string) => store.get(k)),
      set: jest.fn(async (k: string, v: unknown) => void store.set(k, v)),
      del: jest.fn(async (k: string) => void store.delete(k)),
    };
    const row = { id: 1, isActive: true, artist: 'A' };
    const repo = { findOne: jest.fn(async () => ({ ...row })) };
    const svc = new LyricsService(repo as any, cache as any, {} as any);
    return { svc, repo };
  }

  it('reloads after clear and keeps statistics in step', async () => {
    const { svc, repo } = setup();

    await svc.findOne(1);
    await svc.findOne(1);
    expect(repo.findOne).toHaveBeenCalledTimes(1);
    expect((await svc.getCacheStats()).keysByType.lyrics).toBe(1);

    expect(await svc.clearCache()).toEqual({ cleared: 1 });
    expect((await svc.getCacheStats()).keys).toBe(0);

    await svc.findOne(1);
    expect(repo.findOne).toHaveBeenCalledTimes(2);
    expect((await svc.getCacheStats()).keys).toBe(1);
  });

  it('invalidateCache goes through the same clear', async () => {
    const { svc, repo } = setup();
    await svc.findOne(1);

    await svc.invalidateCache();
    await svc.findOne(1);

    expect(repo.findOne).toHaveBeenCalledTimes(2);
  });
});
