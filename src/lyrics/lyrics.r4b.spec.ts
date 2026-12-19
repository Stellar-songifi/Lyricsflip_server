import { BadRequestException } from '@nestjs/common';
import { LyricsService } from './lyrics.service';
import { catalogKey } from './catalog-key';

function makeService(repo: any, dataSource: any = { transaction: jest.fn() }) {
  const cache = { get: jest.fn(async () => undefined), set: jest.fn(), del: jest.fn(), store: { keys: jest.fn(async () => []) } };
  const svc = new LyricsService(repo, cache as any, dataSource);
  jest.spyOn(svc, 'clearCache').mockResolvedValue({ cleared: 0 });
  return svc;
}

const stored = () => ({
  id: 7,
  artist: 'Adele',
  songTitle: 'Hello',
  lyricSnippet: 'Hello, it is me',
  decade: '2010s',
  genre: 'Pop',
  isActive: true,
  catalogKey: catalogKey('Adele', 'Hello'),
});

describe('R4-078: one update path', () => {
  it('a decade-only edit keeps the stored snippet', async () => {
    const row = stored();
    const repo = { findOne: jest.fn(async () => row), save: jest.fn(async (r) => r) };
    const svc = makeService(repo);

    const updated = await svc.update(7, { decade: 2000 } as any, {} as any);

    expect(updated.lyricSnippet).toBe('Hello, it is me');
    expect(updated.decade).toBe('2000s');
    expect(svc.clearCache).toHaveBeenCalledTimes(1);
  });

  it('an invalid snippet leaves storage and cache untouched', async () => {
    const row = stored();
    const repo = { findOne: jest.fn(async () => row), save: jest.fn() };
    const svc = makeService(repo);

    await expect(
      svc.update(7, { lyricSnippet: 'x'.repeat(10_000) } as any, {} as any),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(repo.save).not.toHaveBeenCalled();
    expect(svc.clearCache).not.toHaveBeenCalled();
    expect(row.lyricSnippet).toBe('Hello, it is me');
  });

  it.each([
    [{ songTitle: 'Hello Again' }, { lyricSnippet: 'Hello, it is me', catalogKey: catalogKey('Adele', 'Hello Again') }],
    [{ content: 'Brand new opening line and more' }, { lyricSnippet: 'Brand new opening line and more', content: null }],
    [{ genre: 'NotAGenre' }, 'error'],
    [{ decade: 'someday' }, 'error'],
  ])('patch %j', (patch, expected) => {
    const svc = makeService({});
    if (expected === 'error') {
      expect(() => svc.normalizeLyricFields(patch as any, stored() as any)).toThrow(BadRequestException);
    } else {
      expect(svc.normalizeLyricFields(patch as any, stored() as any)).toMatchObject(expected as object);
    }
  });
});

describe('R4-079: repeatable bulk import', () => {
  function importHarness(existing: any[] = []) {
    const rows = [...existing];
    let nextId = 100;
    const repository = {
      find: jest.fn(async ({ where }: any) => {
        const keys: string[] = where.catalogKey._value ?? where.catalogKey.value;
        return rows.filter((r) => keys.includes(r.catalogKey)).sort((a, b) => a.id - b.id);
      }),
      create: (v: any) => ({ ...v }),
      save: jest.fn(async (v: any) => {
        if (!v.id) {
          v.id = nextId++;
          rows.push(v);
        }
        return v;
      }),
    };
    const manager = { query: jest.fn(), getRepository: () => repository };
    const dataSource = { transaction: (fn: any) => fn(manager) };
    return { rows, manager, svc: makeService({}, dataSource) };
  }

  const file = [
    { artist: 'Adele', songTitle: 'Hello', lyricSnippet: 'Hello from the other side', decade: 2010, genre: 'Pop', source: 'seed' },
    { artist: 'Queen', songTitle: 'Bohemian Rhapsody', lyricSnippet: 'Is this the real life', decade: 1970, genre: 'Rock', source: 'seed' },
  ] as any[];

  it('replaying a file leaves the same number of songs and reports skips', async () => {
    const { rows, svc, manager } = importHarness();
    const first = await svc.bulkUpsert(file);
    expect(first).toMatchObject({ inserted: 2, updated: 0, skipped: 0 });

    const replay = await svc.bulkUpsert(file);
    expect(replay).toMatchObject({ inserted: 0, updated: 0, skipped: 2 });
    expect(rows).toHaveLength(2);
    expect(manager.query).toHaveBeenCalledWith(expect.stringContaining('pg_advisory_xact_lock'));
  });

  it('overlapping imports keep one row per normalised key and count updates separately', async () => {
    const { rows, svc } = importHarness();
    await svc.bulkUpsert([file[0]]);
    const overlap = await svc.bulkUpsert([
      { ...file[0], artist: '  adele ', songTitle: 'HELLO', lyricSnippet: 'Hello, can you hear me' },
      file[1],
      { ...file[1], artist: 'QUEEN' },
    ]);
    expect(overlap).toMatchObject({ inserted: 1, updated: 1, skipped: 1 });
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.catalogKey === catalogKey('Adele', 'Hello')).lyricSnippet).toBe('Hello, can you hear me');
  });

  it('create-only mode skips known keys', async () => {
    const { svc } = importHarness();
    await svc.bulkUpsert([file[0]]);
    await expect(
      svc.bulkUpsert([{ ...file[0], lyricSnippet: 'changed' }], undefined, 'create-only'),
    ).resolves.toMatchObject({ inserted: 0, updated: 0, skipped: 1 });
  });
});
