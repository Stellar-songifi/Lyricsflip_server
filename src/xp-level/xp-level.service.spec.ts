import { XpLevelService } from './xp-level.service';
import { UserLevel } from '../users/entities/user.entity';
import { Repository } from 'typeorm';

// The pure helpers (getLevelFromXp, calculateXpGain) do not touch the DB, so
// we pass a minimal mock repository to satisfy the constructor.
function makeService(): XpLevelService {
  const mockRepo = {} as jest.Mocked<Repository<any>>;
  return new XpLevelService(mockRepo);
}

describe('XpLevelService', () => {
  let service: XpLevelService;

  beforeEach(() => {
    service = makeService();
  });

  // -------------------------------------------------------------------------
  // getLevelFromXp — boundary tests for every threshold
  // -------------------------------------------------------------------------
  describe('getLevelFromXp', () => {
    it('returns level 1 / Gossip Rookie at 0 XP', () => {
      expect(service.getLevelFromXp(0)).toEqual({
        level: 1,
        levelTitle: UserLevel.GOSSIP_ROOKIE,
      });
    });

    it('stays at level 1 / Gossip Rookie at 99 XP (upper boundary)', () => {
      expect(service.getLevelFromXp(99)).toEqual({
        level: 1,
        levelTitle: UserLevel.GOSSIP_ROOKIE,
      });
    });

    it('advances to level 2 / Word Whisperer at 100 XP (lower boundary)', () => {
      expect(service.getLevelFromXp(100)).toEqual({
        level: 2,
        levelTitle: UserLevel.WORD_WHISPERER,
      });
    });

    it('stays at level 2 / Word Whisperer at 299 XP (upper boundary)', () => {
      expect(service.getLevelFromXp(299)).toEqual({
        level: 2,
        levelTitle: UserLevel.WORD_WHISPERER,
      });
    });

    it('advances to level 3 / Lyric Sniper at 300 XP (lower boundary)', () => {
      expect(service.getLevelFromXp(300)).toEqual({
        level: 3,
        levelTitle: UserLevel.LYRIC_SNIPER,
      });
    });

    it('stays at level 3 / Lyric Sniper at 599 XP (upper boundary)', () => {
      expect(service.getLevelFromXp(599)).toEqual({
        level: 3,
        levelTitle: UserLevel.LYRIC_SNIPER,
      });
    });

    it('advances to level 4 / Bar Genius at 600 XP (lower boundary)', () => {
      expect(service.getLevelFromXp(600)).toEqual({
        level: 4,
        levelTitle: UserLevel.BAR_GENIUS,
      });
    });

    it('stays at level 4 / Bar Genius at 999 XP (upper boundary)', () => {
      expect(service.getLevelFromXp(999)).toEqual({
        level: 4,
        levelTitle: UserLevel.BAR_GENIUS,
      });
    });

    it('advances to level 5 / Gossip Guru at 1000 XP (lower boundary)', () => {
      expect(service.getLevelFromXp(1000)).toEqual({
        level: 5,
        levelTitle: UserLevel.GOSSIP_GURU,
      });
    });

    it('stays at level 5 / Gossip Guru for very large XP values', () => {
      expect(service.getLevelFromXp(99999)).toEqual({
        level: 5,
        levelTitle: UserLevel.GOSSIP_GURU,
      });
    });
  });

  // -------------------------------------------------------------------------
  // calculateXpGain
  // -------------------------------------------------------------------------
  describe('calculateXpGain', () => {
    it('awards 10 XP per correct guess by default', () => {
      const result = service.calculateXpGain(0, 1);
      expect(result.xp).toBe(10);
    });

    it('triggers a level-up when crossing the 100 XP boundary', () => {
      // 90 XP + 1 correct guess (10 XP) = 100 XP → Word Whisperer
      const result = service.calculateXpGain(90, 1);
      expect(result.xp).toBe(100);
      expect(result.level).toBe(2);
      expect(result.levelTitle).toBe(UserLevel.WORD_WHISPERER);
    });

    it('handles multiple guesses at once', () => {
      const result = service.calculateXpGain(0, 5, 10);
      expect(result.xp).toBe(50);
      expect(result.level).toBe(1);
      expect(result.levelTitle).toBe(UserLevel.GOSSIP_ROOKIE);
    });

    it('supports a custom xpPerGuess value', () => {
      const result = service.calculateXpGain(0, 1, 300);
      expect(result.xp).toBe(300);
      expect(result.level).toBe(3);
      expect(result.levelTitle).toBe(UserLevel.LYRIC_SNIPER);
    });

    it('returns numeric level and levelTitle together', () => {
      const result = service.calculateXpGain(995, 1); // 995 + 10 = 1005
      expect(result.xp).toBe(1005);
      expect(result.level).toBe(5);
      expect(result.levelTitle).toBe(UserLevel.GOSSIP_GURU);
    });
  });

  // -------------------------------------------------------------------------
  // handleCorrectGuess — atomic XP awards under concurrency
  // -------------------------------------------------------------------------
  describe('handleCorrectGuess (concurrency)', () => {
    it('never loses writes: 20 parallel awards of 10 XP give exactly +200', async () => {
      // In-memory store simulating the users table. The atomic UPDATE is
      // modelled as a synchronous read-modify-write so that, even when many
      // awards are fired in parallel, each increment is applied exactly once.
      let storedXp = 0;
      let storedLevel = 1;

      const repo = {
        query: jest.fn(async (sql: string, params: any[]) => {
          if (/UPDATE\s+users\s+SET\s+xp\s*=\s*xp\s*\+/.test(sql)) {
            const amount = Number(params[0]);
            storedXp += amount;
            return [{ xp: storedXp, level: storedLevel }];
          }
          if (/UPDATE\s+users\s+SET\s+level/.test(sql)) {
            const newLevel = Number(params[0]);
            const newTitle = params[1];
            if (storedLevel < newLevel) {
              storedLevel = newLevel;
            }
            return [{ level: storedLevel, levelTitle: newTitle }];
          }
          return [];
        }),
      } as unknown as jest.Mocked<Repository<any>>;

      const concurrentService = new XpLevelService(repo);

      await Promise.all(
        Array.from({ length: 20 }, () =>
          concurrentService.handleCorrectGuess('user-1', 1),
        ),
      );

      expect(storedXp).toBe(200);
    });

    it('two concurrent awards increase XP by their sum (#701)', async () => {
      let storedXp = 0;
      let storedLevel = 1;

      const repo = {
        query: jest.fn(async (sql: string, params: any[]) => {
          if (/UPDATE\s+users\s+SET\s+xp\s*=\s*xp\s*\+/.test(sql)) {
            storedXp += Number(params[0]);
            return [{ xp: storedXp, level: storedLevel }];
          }
          if (/UPDATE\s+users\s+SET\s+level/.test(sql)) {
            const newLevel = Number(params[0]);
            if (storedLevel < newLevel) {
              storedLevel = newLevel;
            }
            return [{ level: storedLevel, levelTitle: params[1] }];
          }
          return [];
        }),
      } as unknown as jest.Mocked<Repository<any>>;

      const concurrentService = new XpLevelService(repo);

      await Promise.all([
        concurrentService.handleCorrectGuess('user-1', 1),
        concurrentService.handleCorrectGuess('user-1', 1),
      ]);

      expect(storedXp).toBe(20);
    });

    it('crossing one threshold emits exactly one level transition (#701)', async () => {
      let storedXp = 0;
      let storedLevel = 1;
      const transitions: number[] = [];

      const repo = {
        query: jest.fn(async (sql: string, params: any[]) => {
          if (/UPDATE\s+users\s+SET\s+xp\s*=\s*xp\s*\+/.test(sql)) {
            storedXp += Number(params[0]);
            return [{ xp: storedXp, level: storedLevel }];
          }
          if (/UPDATE\s+users\s+SET\s+level/.test(sql)) {
            const newLevel = Number(params[0]);
            if (storedLevel < newLevel) {
              storedLevel = newLevel;
              transitions.push(newLevel);
            }
            return [{ level: storedLevel, levelTitle: params[1] }];
          }
          return [];
        }),
      } as unknown as jest.Mocked<Repository<any>>;

      const concurrentService = new XpLevelService(repo);

      // Start at 90 XP so a single 10 XP award crosses the 100 XP threshold.
      storedXp = 90;

      await Promise.all([
        concurrentService.handleCorrectGuess('user-1', 1),
        concurrentService.handleCorrectGuess('user-1', 1),
      ]);

      expect(storedXp).toBe(110);
      expect(transitions).toEqual([2]);
    });
  });

  // -------------------------------------------------------------------------
  // #700 — single authoritative progression table
  // -------------------------------------------------------------------------
  describe('progression consistency (#700)', () => {
    const thresholds: Array<[number, number, UserLevel]> = [
      [0, 1, UserLevel.GOSSIP_ROOKIE],
      [100, 2, UserLevel.WORD_WHISPERER],
      [300, 3, UserLevel.LYRIC_SNIPER],
      [600, 4, UserLevel.BAR_GENIUS],
      [1000, 5, UserLevel.GOSSIP_GURU],
    ];

    it.each(thresholds)(
      'profile and game result agree at %i XP (level %i / %s)',
      (xp, level, title) => {
        const profile = service.getLevelFromXp(xp);
        const gameResult = service.calculateXpGain(xp, 0);

        expect(profile).toEqual({ level, levelTitle: title });
        expect(gameResult.level).toBe(profile.level);
        expect(gameResult.levelTitle).toBe(profile.levelTitle);
      },
    );

    it('retains the top valid title for XP above the maximum', () => {
      const result = service.getLevelFromXp(1_000_000);
      expect(result.level).toBe(5);
      expect(result.levelTitle).toBe(UserLevel.GOSSIP_GURU);
    });
  });

  // -------------------------------------------------------------------------
  // #702 — unified correct / partial / timed-out award rules
  // -------------------------------------------------------------------------
  describe('unified award rules (#702)', () => {
    it('awards identical XP for equivalent correct guesses through both entry points', async () => {
      const repo = {
        query: jest.fn(async (sql: string, params: any[]) => {
          if (/UPDATE\s+users\s+SET\s+xp\s*=\s*xp\s*\+/.test(sql)) {
            return [{ xp: Number(params[0]), level: 1 }];
          }
          if (/UPDATE\s+users\s+SET\s+level/.test(sql)) {
            return [{ level: Number(params[0]), levelTitle: params[1] }];
          }
          return [];
        }),
      } as unknown as jest.Mocked<Repository<any>>;

      const svc = new XpLevelService(repo);

      const viaCorrect = await svc.handleCorrectGuess('user-1', 1);
      const viaAward = await svc.awardGuessXp('user-1', 1);

      expect(viaCorrect.xp).toBe(viaAward.xp);
    });

    it('awards zero XP for an expired correct answer', async () => {
      const repo = {
        query: jest.fn(async (sql: string, params: any[]) => {
          if (/UPDATE\s+users\s+SET\s+xp\s*=\s*xp\s*\+/.test(sql)) {
            return [{ xp: Number(params[0]), level: 1 }];
          }
          if (/UPDATE\s+users\s+SET\s+level/.test(sql)) {
            return [{ level: Number(params[0]), levelTitle: params[1] }];
          }
          return [];
        }),
      } as unknown as jest.Mocked<Repository<any>>;

      const svc = new XpLevelService(repo);

      const result = await svc.handleCorrectGuess('user-1', 1, {
        expired: true,
      } as any);

      expect(result.xp).toBe(0);
    });
  });
});
