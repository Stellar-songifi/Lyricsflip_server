import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Inject,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository, SelectQueryBuilder } from 'typeorm';
import { Cache } from 'cache-manager';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Lyrics } from './entities/lyrics.entity';
import { CreateLyricsDto } from './dto/create-lyrics.dto';
import { UpdateLyricsDto } from './dto/update-lyrics.dto';
import { User } from '../users/entities/user.entity';
import { cacheConfig } from '../config/cache.config';
import { Genre } from './entities/genre.enum';
import { MAX_PAGE_SIZE } from '../common/dto/pagination-query.dto';
import { normalizeDecade } from '../game/progression.util';
import { AdminLyricSortBy, SortOrder } from '../admin/dto/admin-query.dto';
import { snippetLength, truncateSnippet } from './snippet.util';

/**
 * Maximum length of a lyric snippet served to players. Full lyric text is
 * never exposed; only a short snippet plus answer metadata is returned.
 */
export const MAX_LYRIC_SNIPPET_LENGTH = 150;

/**
 * Maximum number of random lyrics a player may request in one call.
 * Smaller than MAX_PAGE_SIZE to limit the query cost.
 */
export const MAX_RANDOM_COUNT = 20;

/**
 * Cache key holding the current lyrics namespace version. Every lyric cache
 * key embeds this version, so bumping it invalidates all lyric entries at
 * once — atomically, without a scan, and across every instance sharing the
 * store (in-memory or Redis).
 */
export const LYRICS_NAMESPACE_KEY = 'lyrics:ns';

export interface AdminLyricsFilter {
  limit: number;
  offset: number;
  sortBy?: AdminLyricSortBy;
  sortOrder?: SortOrder;
  isActive?: boolean;
  source?: string;
}

/** Admin sort keys mapped to entity columns. */
const ADMIN_LYRIC_SORT_COLUMNS: Record<AdminLyricSortBy, string> = {
  [AdminLyricSortBy.CREATED_AT]: 'lyrics.createdAt',
  [AdminLyricSortBy.TITLE]: 'lyrics.songTitle',
  [AdminLyricSortBy.ARTIST]: 'lyrics.artist',
};

export interface LyricsCacheStats {
  keys: number;
  keysByType: {
    lyrics: number;
    random: number;
    category: number;
    search: number;
  };
  ttlMs: number;
}

/**
 * Filters shared by every lyric query (R4-077). Each public query method
 * builds on {@link LyricsService.applyFilters}, so a filter can't be honoured
 * by one method and silently dropped by another.
 */
export interface LyricsQueryFilter {
  genre?: string;
  decade?: number | string;
  artist?: string;
  /** Include inactive lyrics (admin tooling only). Defaults to false. */
  includeInactive?: boolean;
  limit?: number;
  offset?: number;
}

/** Why a lyric is inactive (R4-081). */
export enum DeactivationReason {
  /** Withdrawn with every other lyric from the same source (takedown). */
  SourceWithdrawal = 'source_withdrawal',
  /** Removed individually by an editor. */
  Removed = 'removed',
}

/** One field-level problem found while previewing an import row (R4-080). */
export interface ImportFieldError {
  field: string;
  message: string;
}


@Injectable()
export class LyricsService {
  private readonly cacheTtlMs: number;

  /**
   * Bumped on every invalidation. A read that started before a write must not
   * repopulate the cache with the data it loaded before that write. This is
   * only an in-process race guard; cross-instance invalidation is handled by
   * the shared namespace version key.
   */
  private cacheGeneration = 0;

  /**
   * All cache keys this instance has written, with the wall-clock time they
   * expire. Used by getCacheStats and the public clearCache to enumerate and
   * delete entries without a full-store scan.
   */
  private readonly trackedKeys = new Map<string, number>();

  constructor(
    @InjectRepository(Lyrics)
    private readonly lyricsRepository: Repository<Lyrics>,
    @Inject(CACHE_MANAGER)
    private readonly cacheManager: Cache,
    private readonly dataSource: DataSource,
  ) {
    this.cacheTtlMs = cacheConfig.lyricsTtlMs;
  }

  /**
   * Read-through cache helper. Loads the value with `loader` on a miss and
   * stores it under `key` for `ttlMs`. A read that started before an
   * invalidation must not repopulate the cache with stale data, so the
   * generation is captured before loading and compared before writing.
   */
  private async getOrLoad<T>(
    key: string,
    ttlMs: number,
    loader: () => Promise<T>,
  ): Promise<T> {
    const cached = await this.cacheManager.get<T>(key);
    if (cached !== undefined && cached !== null) {
      return cached;
    }

    const generation = this.cacheGeneration;
    const value = await loader();

    if (generation === this.cacheGeneration) {
      await this.cacheManager.set(key, value, ttlMs);
    }

    return value;
  }

  /**
   * Reject snippets that exceed the content policy limit. Full lyric text is
   * never served to players, so the snippet is the only lyric surface and it
   * must stay short.
   */
  private assertSnippetWithinLimit(snippet: string): void {
    if (snippetLength(snippet) > MAX_LYRIC_SNIPPET_LENGTH) {
      throw new BadRequestException(
        `lyricSnippet must be at most ${MAX_LYRIC_SNIPPET_LENGTH} characters`,
      );
    }
  }

  /**
   * Read the current namespace version from the shared cache. Defaults to 0
   * when unset so the first write simply starts the counter.
   */
  private async getNamespaceVersion(): Promise<number> {
    const version = await this.cacheManager.get<number>(LYRICS_NAMESPACE_KEY);
    return typeof version === 'number' ? version : 0;
  }

  /**
   * Build a cache key scoped to the current namespace version. Callers must
   * resolve the version first so the key reflects the latest invalidation.
   */
  private namespacedKey(version: number, key: string): string {
    return `lyrics:v${version}:${key}`;
  }

  /**
   * Store a value under `key`, recording the key so clearCache and
   * getCacheStats can enumerate it without a full-store scan.
   */
  private async setTracked(
    key: string,
    value: unknown,
    ttlMs: number,
  ): Promise<void> {
    await this.cacheManager.set(key, value, ttlMs);
    this.trackedKeys.set(key, Date.now() + ttlMs);
  }

  /** Live keys: those whose recorded expiry is in the future. */
  private liveKeys(): string[] {
    const now = Date.now();
    return [...this.trackedKeys.entries()]
      .filter(([, exp]) => exp > now)
      .map(([k]) => k);
  }

  /**
   * Invalidate every lyric cache entry across all instances by advancing the
   * shared namespace version. Old keys become unreachable and expire via TTL.
   * Also deletes all tracked keys from the store so getCacheStats stays
   * accurate and the public clearCache can confirm an empty store.
   *
   * Returns `{ cleared: number }` when called publicly (via the controller).
   */
  async clearCache(): Promise<{ cleared: number }> {
    this.cacheGeneration += 1;

    const live = this.liveKeys();
    for (const key of live) {
      await this.cacheManager.del(key);
    }
    this.trackedKeys.clear();

    const current = await this.getNamespaceVersion();
    await this.cacheManager.set(
      LYRICS_NAMESPACE_KEY,
      current + 1,
      this.cacheTtlMs,
    );

    return { cleared: live.length };
  }

  /**
   * Alias for the controller's `POST /lyrics/cache/clear` endpoint.
   * Delegates to clearCache and discards the return value.
   */
  async invalidateCache(): Promise<void> {
    await this.clearCache();
  }

  /**
   * Cache statistics for the admin dashboard: how many live entries remain,
   * broken down by type.
   */
  async getCacheStats(): Promise<LyricsCacheStats> {
    const live = this.liveKeys();
    const keysByType = {
      lyrics: 0,
      random: 0,
      category: 0,
      search: 0,
    };
    for (const key of live) {
      if (key.startsWith(cacheConfig.keys.lyrics) || key.includes(':lyrics:')) {
        keysByType.lyrics += 1;
      } else if (key.startsWith(cacheConfig.keys.randomLyrics)) {
        keysByType.random += 1;
      } else if (key.startsWith(cacheConfig.keys.lyricsByCategory)) {
        keysByType.category += 1;
      } else if (key.startsWith(cacheConfig.keys.search)) {
        keysByType.search += 1;
      }
    }
    return { keys: live.length, keysByType, ttlMs: this.cacheTtlMs };
  }

  /**
   * Load a value from cache or run `loader` to populate it. The generation
   * check ensures a read that started before an invalidation does not
   * repopulate the cache with stale data.
   */
  private async getOrLoad<T>(
    key: string,
    ttlMs: number,
    loader: () => Promise<T>,
  ): Promise<T> {
    const cached = await this.cacheManager.get<T>(key);
    if (cached !== null && cached !== undefined) {
      return cached;
    }

    const generationBefore = this.cacheGeneration;
    const value = await loader();

    if (this.cacheGeneration === generationBefore) {
      await this.setTracked(key, value, ttlMs);
    }

    return value;
  }

  /**
   * Public alias for {@link clearCache}. Exposed so admin flows and tests can
   * drop every lyric cache entry without reaching into a private method.
   */
  async invalidateCache(): Promise<void> {
    await this.clearCache();
  }

  /**
   * Report how many lyric cache entries exist and their TTL. Keys are counted
   * by type so operators can see which caches dominate the store.
   */
  async getCacheStats(): Promise<LyricsCacheStats> {
    const version = await this.getNamespaceVersion();
    const prefix = `lyrics:v${version}:`;
    const keysByType = { lyrics: 0, random: 0, category: 0, search: 0 };

    const store = this.cacheManager as unknown as {
      store?: { keys?: (pattern?: string) => Promise<string[]> };
    };
    const allKeys =
      typeof store.store?.keys === 'function'
        ? await store.store.keys(`${prefix}*`)
        : [];

    for (const key of allKeys) {
      const suffix = key.slice(prefix.length);
      if (suffix.startsWith(cacheConfig.keys.lyrics)) {
        keysByType.lyrics += 1;
      } else if (suffix.startsWith(cacheConfig.keys.random)) {
        keysByType.random += 1;
      } else if (suffix.startsWith(cacheConfig.keys.category)) {
        keysByType.category += 1;
      } else if (suffix.startsWith(cacheConfig.keys.search)) {
        keysByType.search += 1;
      }
    }

    return {
      keys: allKeys.length,
      keysByType,
      ttlMs: this.cacheTtlMs,
    };
  }

  /**
   * Public alias for {@link clearCache}. Exposed so admin flows and tests can
   * drop every lyric cache entry without reaching into a private method.
   */
  async invalidateCache(): Promise<void> {
    await this.clearCache();
  }

  /**
   * Report how many lyric cache entries exist and their TTL. Keys are counted
   * by type so operators can see which caches dominate the store.
   */
  async getCacheStats(): Promise<LyricsCacheStats> {
    const version = await this.getNamespaceVersion();
    const prefix = `lyrics:v${version}:`;
    const keysByType = { lyrics: 0, random: 0, category: 0, search: 0 };

    const store = this.cacheManager as unknown as {
      store?: { keys?: (pattern?: string) => Promise<string[]> };
    };
    const allKeys =
      typeof store.store?.keys === 'function'
        ? await store.store.keys(`${prefix}*`)
        : [];

    for (const key of allKeys) {
      const suffix = key.slice(prefix.length);
      if (suffix.startsWith(cacheConfig.keys.lyrics)) {
        keysByType.lyrics += 1;
      } else if (suffix.startsWith(cacheConfig.keys.random)) {
        keysByType.random += 1;
      } else if (suffix.startsWith(cacheConfig.keys.category)) {
        keysByType.category += 1;
      } else if (suffix.startsWith(cacheConfig.keys.search)) {
        keysByType.search += 1;
      }
    }

    return {
      keys: allKeys.length,
      keysByType,
      ttlMs: this.cacheTtlMs,
    };
  }

  async create(createLyricsDto: CreateLyricsDto, user: User): Promise<Lyrics> {
    // Derive lyricSnippet from content when the caller did not supply one.
    // The entity column is non-nullable so we must guarantee a value here.
    const lyricSnippet = LyricsService.deriveSnippet(createLyricsDto);

    this.assertSnippetWithinLimit(lyricSnippet);
    if (!lyricSnippet) {
      throw new BadRequestException(
        'Either lyricSnippet or content must be provided',
      );
    }

    // Full lyric text is only used above to derive the snippet; it is never
    // stored (R2-89, CONTENT_POLICY.md).
    const fields = { ...createLyricsDto };
    delete fields.content;

    const lyrics = this.lyricsRepository.create({
      ...fields,
      content: null as unknown as string,
      lyricSnippet,
      addedBy: user?.id ?? null,
      // Store decades in the canonical "1990s" format used by the seed and
      // the MusicDecade preference enum.
      decade: createLyricsDto.decade
        ? normalizeDecade(createLyricsDto.decade.toString()) ?? undefined
        : undefined,
      createdBy: user,
    });
    const savedLyrics = (await this.lyricsRepository.save(lyrics)) as Lyrics;

    await this.clearCache();

    return savedLyrics;
  }


  /**
   * The snippet a lyric is stored with: the caller's snippet, or the start of
   * `content` cut on a complete character boundary (R4-082).
   */
  static deriveSnippet(item: { lyricSnippet?: string; content?: string | null }): string {
    return (
      item.lyricSnippet?.trim() ||
      truncateSnippet(item.content ?? '', MAX_LYRIC_SNIPPET_LENGTH)
    );
  }

  // ---------------------------------------------------------------------
  // Queries (R4-077): one implementation per operation, all built on
  // applyFilters so genre/decade/artist/active/pagination behave the same
  // everywhere.
  // ---------------------------------------------------------------------

  /** Validate a genre filter, throwing a 400 listing the valid values. */
  private static assertGenre(genre: string): Genre {
    const validGenres = Object.values(Genre);
    if (!validGenres.includes(genre as Genre)) {
      throw new BadRequestException(`Invalid genre. Valid genres are: ${validGenres.join(', ')}`);
    }
    return genre as Genre;
  }

  /** Normalise a decade filter to "1990s", throwing a 400 when invalid. */
  private static assertDecade(decade: number | string): string {
    const decadeStr = normalizeDecade(decade.toString());
    if (!decadeStr) {
      throw new BadRequestException('Invalid decade. Please provide a decade such as 1990 or 1990s');
    }
    return decadeStr;
  }

  private static hasValue(value: unknown): boolean {
    return value !== undefined && value !== null && value !== '';
  }

  /** Clamp pagination so no caller can pull the whole table. */
  static page(limit?: number, offset?: number): { take: number; skip: number } {
    return {
      take: Math.min(Math.max(limit ?? MAX_PAGE_SIZE, 1), MAX_PAGE_SIZE),
      skip: Math.max(offset ?? 0, 0),
    };
  }

  /** Apply every supported filter to a `lyrics` query builder. */
  private applyFilters(query: SelectQueryBuilder<Lyrics>, filter: LyricsQueryFilter): SelectQueryBuilder<Lyrics> {
    if (!filter.includeInactive) {
      query.andWhere('lyrics.isActive = :isActive', { isActive: true });
    }
    if (LyricsService.hasValue(filter.genre)) {
      query.andWhere('lyrics.genre = :genre', { genre: LyricsService.assertGenre(filter.genre as string) });
    }
    if (LyricsService.hasValue(filter.decade)) {
      query.andWhere('lyrics.decade = :decade', { decade: LyricsService.assertDecade(filter.decade as string) });
    }
    if (LyricsService.hasValue(filter.artist)) {
      const artist = (filter.artist as string).trim();
      if (!artist) throw new BadRequestException('artist is required');
      query.andWhere('lyrics.artist = :artist', { artist });
    }
    return query;
  }

  /**
   * The single filtered, paginated lyric listing. Every list-style method
   * below delegates here.
   */
  async findLyrics(filter: LyricsQueryFilter = {}): Promise<Lyrics[]> {
    const { take, skip } = LyricsService.page(filter.limit, filter.offset);
    return this.applyFilters(
      this.lyricsRepository.createQueryBuilder('lyrics').leftJoinAndSelect('lyrics.createdBy', 'user'),
      filter,
    )
      .orderBy('lyrics.id', 'ASC')
      .take(take)
      .skip(skip)
      .getMany();
  }

  /** Paginated list of active lyrics, optionally filtered by genre and decade. */
  async findAll(
    genre?: string,
    decade?: number | string,
    limit: number = MAX_PAGE_SIZE,
    offset: number = 0,
  ): Promise<Lyrics[]> {
    return this.findLyrics({ genre, decade, limit, offset });
  }

  /**
   * Up to `count` random active lyrics, optionally filtered by genre and
   * decade. `count` is validated at the controller (1–20); the service also
   * clamps it as a defence-in-depth measure.
   */
  async getRandomLyrics(count: number = 1, genre?: string, decade?: number | string): Promise<Lyrics[]> {
    const safeCount = Math.min(Math.max(count, 1), MAX_RANDOM_COUNT);
    const genreKey = LyricsService.hasValue(genre) ? genre : 'all';
    const decadeKey = LyricsService.hasValue(decade) ? String(decade) : 'all';
    const cacheKey = this.namespacedKey(
      await this.getNamespaceVersion(),
      `${cacheConfig.keys.randomLyrics}${safeCount}:${genreKey}:${decadeKey}`,
    );

    return this.getOrLoad(cacheKey, cacheConfig.randomLyricsTtlMs, () =>
      this.applyFilters(this.lyricsRepository.createQueryBuilder('lyrics'), { genre, decade })
        .orderBy('RANDOM()')
        .limit(safeCount)
        .getMany(),
    );
  }

  /**
   * Active lyrics in one category. `type` is `'genre'` or `'decade'`; `value`
   * is the filter value. Paginated, at most MAX_PAGE_SIZE rows.
   */
  async getLyricsByCategory(
    type: 'genre' | 'decade',
    value: string,
    limit: number = MAX_PAGE_SIZE,
    offset: number = 0,
  ): Promise<Lyrics[]> {
    if (type !== 'genre' && type !== 'decade') {
      throw new BadRequestException("Category type must be 'genre' or 'decade'");
    }
    const { take, skip } = LyricsService.page(limit, offset);
    const cacheKey = this.namespacedKey(
      await this.getNamespaceVersion(),
      `${cacheConfig.keys.lyricsByCategory}${type}:${value}:${take}:${skip}`,
    );

    return this.getOrLoad(cacheKey, this.cacheTtlMs, () =>
      this.findLyrics({ [type]: value, limit: take, offset: skip }),
    );
  }

  /**
   * Admin-only: lyrics by an artist regardless of active state, optionally
   * narrowed by genre/decade and paginated. Searching by artist is searching
   * by answer, so it must never be player-accessible.
   */
  async findByArtist(artist: string, filter: Omit<LyricsQueryFilter, 'artist'> = {}): Promise<Lyrics[]> {
    if (!artist?.trim()) {
      throw new BadRequestException('artist is required');
    }
    return this.findLyrics({ includeInactive: true, ...filter, artist });
  }

  /**
   * Admin-only case-insensitive search over snippet, title and artist of
   * active lyrics. Paginated, at most MAX_PAGE_SIZE rows.
   */
  async searchLyrics(q: string, limit: number = 20, offset: number = 0): Promise<Lyrics[]> {
    const term = q?.trim();
    if (!term) {
      throw new BadRequestException('Search query is required');
    }

    const { take, skip } = LyricsService.page(limit, offset);
    const cacheKey = this.namespacedKey(
      await this.getNamespaceVersion(),
      `${cacheConfig.keys.search}${term.toLowerCase()}:${take}:${skip}`,
    );

    return this.getOrLoad(cacheKey, cacheConfig.searchTtlMs, () =>
      this.applyFilters(
        this.lyricsRepository.createQueryBuilder('lyrics').leftJoinAndSelect('lyrics.createdBy', 'user'),
        {},
      )
        .andWhere(
          '(lyrics.lyricSnippet ILIKE :term OR lyrics.songTitle ILIKE :term OR lyrics.artist ILIKE :term)',
          { term: `%${term}%` },
        )
        .orderBy('lyrics.id', 'ASC')
        .take(take)
        .skip(skip)
        .getMany(),
    );
  }

  /**
   * Count lyrics, optionally filtered by active state. Used by the admin
   * listing to populate pagination metadata.
   */
  async count(isActive?: boolean): Promise<number> {
    if (isActive === undefined) {
      return this.lyricsRepository.count();
    }

    return this.lyricsRepository.count({ where: { isActive } });
  }

  /**
   * Admin listing: every lyric regardless of state unless `isActive` is set,
   * optionally narrowed to one source. Returns the page and the total count
   * for the same filter.
   */
  async findAllForAdmin(
    filter: AdminLyricsFilter,
  ): Promise<{ data: Lyrics[]; total: number }> {
    const query = this.lyricsRepository.createQueryBuilder('lyrics');

    if (filter.isActive !== undefined) {
      query.andWhere('lyrics.isActive = :isActive', {
        isActive: filter.isActive,
      });
    }
    if (filter.source) {
      query.andWhere('lyrics.source = :source', {
        source: LyricsService.normalizeSource(filter.source),
      });
    }

    const sortColumn =
      ADMIN_LYRIC_SORT_COLUMNS[filter.sortBy ?? AdminLyricSortBy.CREATED_AT];
    const [data, total] = await query
      .orderBy(sortColumn, filter.sortOrder ?? SortOrder.DESC)
      .addOrderBy('lyrics.id', 'ASC')
      .take(Math.min(Math.max(filter.limit, 1), MAX_PAGE_SIZE))
      .skip(Math.max(filter.offset, 0))
      .getManyAndCount();

    return { data, total };
  }

  /**
   * Deactivates every active lyric from one source in a single statement,
   * e.g. after a rights holder's takedown request. Each row records that it
   * was withdrawn with its source (R4-081), so the inactive list can tell a
   * takedown apart from an ordinary removal and restore can ask for an
   * explicit decision. Returns the ids that were deactivated.
   */
  async deactivateBySource(
    source: string,
  ): Promise<{ source: string; deactivated: number; ids: number[] }> {
    const normalized = LyricsService.normalizeSource(source);
    if (!normalized) {
      throw new BadRequestException('source is required');
    }

    const result = await this.lyricsRepository
      .createQueryBuilder()
      .update(Lyrics)
      .set({
        isActive: false,
        deactivationReason: DeactivationReason.SourceWithdrawal,
        deactivatedAt: new Date(),
      })
      .where({ source: normalized, isActive: true })
      .returning(['id'])
      .execute();

    const ids = (result.raw as Array<{ id: number }>).map((row) => row.id);
    if (ids.length > 0) {
      await this.clearCache();
    }

    return { source: normalized, deactivated: ids.length, ids };
  }

  /** Sources are stored trimmed and lower-cased; see CreateLyricsDto. */
  static normalizeSource(source: string): string {
    return source.trim().toLowerCase();
  }

  async findOne(id: number): Promise<Lyrics> {
    if (!id || id <= 0) {
      throw new BadRequestException('Invalid lyrics ID');
    }

    const version = await this.getNamespaceVersion();
    const cacheKey = this.namespacedKey(
      version,
      `${cacheConfig.keys.lyrics}${id}`,
    );

    return this.getOrLoad(cacheKey, this.cacheTtlMs, async () => {
      const dbLyrics = await this.lyricsRepository.findOne({
        where: { id, isActive: true },
        relations: ['createdBy'],
      });

      if (!dbLyrics) {
        throw new NotFoundException('Lyrics not found');
      }

      return dbLyrics;
    });
  }

  /**
   * Load a lyric regardless of its active state. Admin-only: used by the
   * restore flow, which must be able to see soft-deleted (inactive) lyrics.
   * Bypasses the cache so a stale active-only entry cannot mask the row.
   */
  async findOneIncludingInactive(id: number): Promise<Lyrics> {
    if (!id || id <= 0) {
      throw new BadRequestException('Invalid lyrics ID');
    }

    const dbLyrics = await this.lyricsRepository.findOne({
      where: { id },
      relations: ['createdBy'],
    });

    if (!dbLyrics) {
      throw new NotFoundException('Lyrics not found');
    }

    return dbLyrics;
  }

  /**
   * Restore a soft-deleted lyric. Only this row changes; other withdrawn
   * lyrics keep their state and reason. A lyric withdrawn as part of a
   * source-wide takedown needs an explicit `confirmSourceWithdrawal` so it
   * isn't brought back by an editor who thinks it was an ordinary removal
   * (R4-081). Throws ConflictException when the lyric is already active.
   */
  async restore(
    id: number,
    options: { confirmSourceWithdrawal?: boolean } = {},
  ): Promise<Lyrics> {
    const lyrics = await this.findOneIncludingInactive(id);

    if (lyrics.isActive) {
      throw new ConflictException('Lyrics is already active');
    }
    if (
      lyrics.deactivationReason === DeactivationReason.SourceWithdrawal &&
      !options.confirmSourceWithdrawal
    ) {
      throw new ConflictException(
        `Lyric ${id} was withdrawn with every lyric from source "${lyrics.source}". ` +
          'Confirm the source withdrawal no longer applies (confirmSourceWithdrawal=true) to restore it.',
      );
    }

    lyrics.isActive = true;
    lyrics.deactivationReason = null;
    lyrics.deactivatedAt = null;
    const restored = await this.lyricsRepository.save(lyrics);

    await this.clearCache();

    return restored;
  }

  /**
   * Soft-delete a lyric by setting isActive to false, recording that it was
   * removed individually rather than withdrawn with its source.
   */
  async remove(id: number): Promise<void> {
    if (!id || id <= 0) {
      throw new BadRequestException('Invalid lyrics ID');
    }

    const lyrics = await this.lyricsRepository.findOne({
      where: { id, isActive: true },
    });

    if (!lyrics) {
      throw new NotFoundException('Lyrics not found');
    }

    lyrics.isActive = false;
    lyrics.deactivationReason = DeactivationReason.Removed;
    lyrics.deactivatedAt = new Date();
    await this.lyricsRepository.save(lyrics);

    await this.clearCache();
  }

  /**
   * Look up a lyric by its artist and title. Used by the import flow to
   * detect duplicates before inserting.
   */
  async findByArtistAndTitle(
    artist: string,
    title: string,
  ): Promise<Lyrics | null> {
    return this.lyricsRepository.findOne({
      where: { artist, songTitle: title },
    });
  }

  /**
   * Return the (artist, songTitle) pairs that already exist, as
   * `${artist}\u0000${songTitle}` keys. Used by the import to split rows
   * into creates and updates.
   */
  async findExistingKeys(
    keys: Array<{ artist: string; songTitle: string }>,
  ): Promise<Set<string>> {
    const artists = Array.from(
      new Set((keys ?? []).map((k) => k.artist?.trim()).filter(Boolean)),
    );
    if (artists.length === 0) {
      return new Set();
    }

    const existing = await this.lyricsRepository.find({
      where: { artist: In(artists) },
      select: ['artist', 'songTitle'],
    });

    return new Set(existing.map((row) => `${row.artist}\u0000${row.songTitle}`));
  }

  /**
   * Run the import normalizers on one row without writing anything (R4-080).
   * Returns field-specific problems; an empty list means bulkUpsert will
   * accept the row. The admin import preview and bulkUpsert share this, so a
   * row that passes the preview is stored exactly the same way later.
   */
  previewImportRow(item: CreateLyricsDto): ImportFieldError[] {
    const errors: ImportFieldError[] = [];
    const lyricSnippet = LyricsService.deriveSnippet(item);

    if (!lyricSnippet) {
      errors.push({ field: 'lyricSnippet', message: 'Either lyricSnippet or content must be provided' });
    } else if (snippetLength(lyricSnippet) > MAX_LYRIC_SNIPPET_LENGTH) {
      errors.push({
        field: 'lyricSnippet',
        message: `must be at most ${MAX_LYRIC_SNIPPET_LENGTH} characters (got ${snippetLength(lyricSnippet)})`,
      });
    }
    if (item.decade !== undefined && item.decade !== null && !normalizeDecade(item.decade.toString())) {
      errors.push({ field: 'decade', message: 'must be a decade such as 1990 or 1990s' });
    }
    if (item.genre && !Object.values(Genre).includes(item.genre as Genre)) {
      errors.push({ field: 'genre', message: `must be one of: ${Object.values(Genre).join(', ')}` });
    }

    return errors;
  }

  /**
   * Insert many lyrics in a single transaction. Used by the R2-87 import so a
   * partial failure leaves no half-imported catalogue behind. Callers should
   * run previewImportRow first so a bad row is reported with its line number
   * instead of aborting the whole catalogue here.
   */
  async bulkUpsert(items: CreateLyricsDto[], user?: User): Promise<Lyrics[]> {
    if (!items || items.length === 0) {
      return [];
    }

    const saved = await this.dataSource.transaction(async (manager) => {
      const repository = manager.getRepository(Lyrics);
      const entities = items.map((item, index) => {
        const errors = this.previewImportRow(item);
        if (errors.length > 0) {
          throw new BadRequestException(
            `Item ${index + 1}: ${errors.map((e) => `${e.field} ${e.message}`).join('; ')}`,
          );
        }

        const fields = { ...item };
        delete fields.content;

        return repository.create({
          ...fields,
          content: null,
          lyricSnippet: LyricsService.deriveSnippet(item),
          addedBy: user?.id ?? null,
          decade: item.decade ? normalizeDecade(item.decade.toString()) : item.decade,
          createdBy: user,
        });
      });

      return repository.save(entities);
    });

    await this.clearCache();

    return saved;
  }

  async update(
    id: number,
    updateLyricsDto: UpdateLyricsDto,
    user: User,
  ): Promise<Lyrics> {
    if (!id || id <= 0) {
      throw new BadRequestException('Invalid lyrics ID');
    }

    const lyrics = await this.lyricsRepository.findOne({
      where: { id, isActive: true },
      relations: ['createdBy'],
    });

    if (!lyrics) {
      throw new NotFoundException('Lyrics not found');
    }

    Object.assign(lyrics, updateLyricsDto);
    lyrics.updatedAt = new Date();

    if (updateLyricsDto.decade) {
      lyrics.decade = normalizeDecade(updateLyricsDto.decade.toString());
    }

    const updated = await this.lyricsRepository.save(lyrics);

    await this.clearCache();

    return updated;
  }
}
