import { ConflictException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { LyricsService, DeactivationReason, MAX_LYRIC_SNIPPET_LENGTH } from './lyrics.service';
import { CreateLyricsDto } from './dto/create-lyrics.dto';
import { snippetLength, truncateSnippet } from './snippet.util';

function recordingQueryBuilder(rows: unknown[] = []) {
  const calls: Array<[string, unknown[]]> = [];
  const qb: any = {};
  for (const m of ['leftJoinAndSelect', 'where', 'andWhere', 'orderBy', 'take', 'skip', 'limit']) {
    qb[m] = (...args: unknown[]) => {
      calls.push([m, args]);
      return qb;
    };
  }
  qb.getMany = async () => rows;
  return { qb, calls };
}

function makeService(repo: any) {
  const cache = { get: jest.fn(async () => undefined), set: jest.fn(), del: jest.fn() };
  return new LyricsService(repo, cache as any, { transaction: jest.fn() } as any);
}

describe('R4-077: one query implementation', () => {
  it('combines artist, genre and pagination in findByArtist', async () => {
    const { qb, calls } = recordingQueryBuilder([{ id: 3 }]);
    const svc = makeService({ createQueryBuilder: () => qb });

    const result = await svc.findByArtist('  Adele ', { genre: 'Pop', limit: 2, offset: 4 });

    expect(result).toEqual([{ id: 3 }]);
    const wheres = calls.filter(([m]) => m === 'andWhere').map(([, a]) => a[1]);
    expect(wheres).toEqual([{ genre: 'Pop' }, { artist: 'Adele' }]);
    expect(calls).toContainEqual(['take', [2]]);
    expect(calls).toContainEqual(['skip', [4]]);
  });

  it('applies the decade filter for the decade category instead of treating it as a genre', async () => {
    const { qb, calls } = recordingQueryBuilder();
    const svc = makeService({ createQueryBuilder: () => qb });

    await svc.getLyricsByCategory('decade', '1990');

    expect(calls).toContainEqual(['andWhere', ['lyrics.decade = :decade', { decade: '1990s' }]]);
  });
});

describe('R4-080: import preview', () => {
  it('reports every bad row, not just the first', () => {
    const svc = makeService({});
    const rows = [
      { artist: 'A', songTitle: 'ok', lyricSnippet: 'fine', decade: '1990s' },
      { artist: 'B', songTitle: 'no snippet' },
      { artist: 'C', songTitle: 'ok too', lyricSnippet: 'also fine' },
      { artist: 'D', songTitle: 'bad decade', lyricSnippet: 'x', decade: 'sometime' },
    ] as unknown as CreateLyricsDto[];

    const bad = rows
      .map((row, i) => ({ line: i + 2, errors: svc.previewImportRow(row) }))
      .filter((r) => r.errors.length > 0);

    expect(bad.map((r) => r.line)).toEqual([3, 5]);
    expect(bad[0].errors[0].field).toBe('lyricSnippet');
    expect(bad[1].errors[0].field).toBe('decade');
  });
});

describe('R4-081: withdrawal intent', () => {
  const withdrawn = () => ({
    id: 7,
    isActive: false,
    source: 'label-x',
    deactivationReason: DeactivationReason.SourceWithdrawal,
    deactivatedAt: new Date(),
  });

  it('asks for an explicit decision before restoring a source withdrawal', async () => {
    const repo = { findOne: jest.fn(async () => withdrawn()), save: jest.fn(async (r) => r) };
    const svc = makeService(repo);

    await expect(svc.restore(7)).rejects.toBeInstanceOf(ConflictException);
    expect(repo.save).not.toHaveBeenCalled();

    const restored = await svc.restore(7, { confirmSourceWithdrawal: true });
    expect(restored).toMatchObject({ isActive: true, deactivationReason: null });
  });

  it('restoring an ordinary removal saves only that row', async () => {
    const row = { id: 8, isActive: false, deactivationReason: DeactivationReason.Removed };
    const repo = { findOne: jest.fn(async () => row), save: jest.fn(async (r) => r) };
    const svc = makeService(repo);

    await svc.restore(8);

    expect(repo.save).toHaveBeenCalledTimes(1);
    expect(repo.save).toHaveBeenCalledWith(expect.objectContaining({ id: 8, isActive: true }));
  });
});

describe('R4-082: Unicode-aware snippets', () => {
  const astronaut = '👩🏽\u200d🚀';
  const eAcute = 'é';

  it.each([
    ['emoji', astronaut],
    ['combining mark', eAcute],
  ])('cuts %s content on a whole character at the limit', (_name, ch) => {
    const content = 'a'.repeat(MAX_LYRIC_SNIPPET_LENGTH - 1) + ch + ch;
    const snippet = truncateSnippet(content, MAX_LYRIC_SNIPPET_LENGTH);

    expect(snippetLength(snippet)).toBe(MAX_LYRIC_SNIPPET_LENGTH);
    expect(snippet.endsWith(ch)).toBe(true);
  });

  it('a generated clue passes single-create validation', async () => {
    const content = astronaut.repeat(MAX_LYRIC_SNIPPET_LENGTH + 10);
    const lyricSnippet = LyricsService.deriveSnippet({ content });
    const dto = plainToInstance(CreateLyricsDto, {
      artist: 'A',
      songTitle: 'T',
      lyricSnippet,
      genre: 'Pop',
      decade: '1990s',
      source: 'test',
    });

    const errors = await validate(dto);
    expect(errors.filter((e) => e.property === 'lyricSnippet')).toEqual([]);
  });
});
