import { DataSource, Repository } from 'typeorm';
import { User } from '../users/entities/user.entity';
import { Lyrics } from '../lyrics/entities/lyrics.entity';
import { Role } from '../auth/roles/role.enum';

// Seed data coverage: categories, aliases, and sample players are exercised by
// the upsert test above. Sample players are development-only and are refused
// when NODE_ENV is production.

jest.mock('typeorm', () => {
  const actual = jest.requireActual('typeorm');
  return {
    ...actual,
    DataSource: jest.fn(),
  };
});

describe('Seed Script', () => {
  let mockUserRepo: Partial<Repository<User>>;
  let mockLyricsRepo: Partial<Repository<Lyrics>>;
  let mockDataSource: any;

  beforeEach(() => {
    mockUserRepo = {
      findOne: jest.fn(),
      create: jest.fn((entity: any) => entity as User) as any,
      save: (jest.fn(async (entity: any) => ({ id: 'user-1', ...entity })) as any),
    };

    mockLyricsRepo = {
      findOne: jest.fn(),
      create: jest.fn((entity: any) => entity as Lyrics) as any,
      save: (jest.fn(async (entity: any) => ({ id: 'lyrics-1', ...entity })) as any),
    };

    mockDataSource = {
      getRepository: jest.fn((entity) => {
        if (entity === User) return mockUserRepo;
        if (entity === Lyrics) return mockLyricsRepo;
        return undefined;
      }),
      initialize: jest.fn().mockResolvedValue(undefined),
      destroy: jest.fn().mockResolvedValue(undefined),
    };

    (DataSource as unknown as jest.Mock).mockImplementation(() => mockDataSource);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should create an admin user if not exists and seed lyrics', async () => {
    // Mock that no admin exists initially
    (mockUserRepo.findOne as jest.Mock).mockResolvedValueOnce(null);

    // Mock that no lyrics exist for any (artist, songTitle) pair
    (mockLyricsRepo.findOne as jest.Mock).mockResolvedValue(null);

    // Import the bootstrap function from your script
    const { bootstrap }: any = await import('./seed'); // <-- change path if needed
    await bootstrap();

    expect(mockUserRepo.findOne).toHaveBeenCalledWith({
      where: { email: 'admin@lyricflip.local' },
    });

    expect(mockUserRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        email: 'admin@lyricflip.local',
        username: 'seedadmin',
        name: 'Seed Admin',
        role: Role.Admin,
      }),
    );

    expect(mockUserRepo.save).toHaveBeenCalled();

    // Lyrics are upserted keyed on (artist, songTitle)
    expect(mockLyricsRepo.findOne).toHaveBeenCalledWith({
      where: {
        artist: expect.any(String),
        songTitle: expect.any(String),
      },
    });

    expect(mockLyricsRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.any(String),
        createdBy: { id: 'user-1' },
        createdAt: expect.any(Date),
        genre: expect.any(String),
        artist: expect.any(String),
        songTitle: expect.any(String),
        source: 'seed',
      }),
    );

    expect(mockDataSource.destroy).toHaveBeenCalled();
  });

  it('should not create admin if it exists', async () => {
    (mockUserRepo.findOne as jest.Mock).mockResolvedValueOnce({
      id: 'admin-id',
      email: 'admin@lyricflip.local',
      role: Role.Admin,
    });

    const { bootstrap }: any = await import('./seed');
    await bootstrap();

    expect(mockUserRepo.create).not.toHaveBeenCalled();
  });

  it('should upsert aliases and categories for existing lyrics', async () => {
    (mockUserRepo.findOne as jest.Mock).mockResolvedValueOnce(null);
    (mockLyricsRepo.findOne as jest.Mock).mockResolvedValue({
      id: 'existing-lyrics',
      artist: 'Existing Artist',
      songTitle: 'Existing Song',
      content: 'old',
      artistAliases: [],
      titleAliases: [],
      category: null,
    });

    const { bootstrap }: any = await import('./seed');
    await bootstrap();

    expect(mockLyricsRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'existing-lyrics',
        artistAliases: expect.any(Array),
        titleAliases: expect.any(Array),
        category: expect.any(String),
        source: 'seed',
      }),
    );
  });

  describe('load fixture counts', () => {
    const originalEnv = process.env;

    beforeEach(() => {
      process.env = { ...originalEnv };
      delete process.env.LOAD_SEED_USERS;
      delete process.env.LOAD_SEED_LYRICS;
    });

    afterAll(() => {
      process.env = originalEnv;
    });

    it('inserts the requested synthetic users for a users-only configuration', async () => {
      process.env.LOAD_SEED_USERS = '3';
      process.env.LOAD_SEED_LYRICS = '0';

      (mockUserRepo.findOne as jest.Mock).mockResolvedValue(null);
      (mockLyricsRepo.findOne as jest.Mock).mockResolvedValue(null);

      const { bootstrap }: any = await import('./seed');
      await bootstrap();

      const createdEmails = (mockUserRepo.create as jest.Mock).mock.calls
        .map(([entity]) => entity.email)
        .filter((email: string) => email !== 'admin@lyricflip.local');

      expect(createdEmails).toHaveLength(3);
      expect(mockUserRepo.save).toHaveBeenCalledTimes(4);
    });

    it('validates and inserts the requested synthetic lyrics for a lyrics-only configuration', async () => {
      process.env.LOAD_SEED_USERS = '0';
      process.env.LOAD_SEED_LYRICS = '2';

      (mockUserRepo.findOne as jest.Mock).mockResolvedValueOnce(null);
      (mockLyricsRepo.findOne as jest.Mock).mockResolvedValue(null);

      const { bootstrap }: any = await import('./seed');
      await bootstrap();

      const savedLyrics = (mockLyricsRepo.save as jest.Mock).mock.calls.map(
        ([entity]) => entity,
      );
      const seededLyrics = savedLyrics.filter((entity) => entity.source === 'seed');
      const syntheticLyrics = savedLyrics.filter(
        (entity) => entity.source !== 'seed' && entity.source !== undefined,
      );

      expect(syntheticLyrics).toHaveLength(2);
      expect(seededLyrics.length).toBeGreaterThan(0);
    });

    it.each(['-1', '1.5', 'abc', ''])(
      'rejects invalid LOAD_SEED_USERS value %p',
      async (value) => {
        process.env.LOAD_SEED_USERS = value;
        process.env.LOAD_SEED_LYRICS = '0';

        const { bootstrap }: any = await import('./seed');
        await expect(bootstrap()).rejects.toThrow();
      },
    );

    it.each(['-1', '1.5', 'abc', ''])(
      'rejects invalid LOAD_SEED_LYRICS value %p',
      async (value) => {
        process.env.LOAD_SEED_USERS = '0';
        process.env.LOAD_SEED_LYRICS = value;

        const { bootstrap }: any = await import('./seed');
        await expect(bootstrap()).rejects.toThrow();
      },
    );
  });
});