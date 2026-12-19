import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Repository } from 'typeorm';
import { GameHistoryService } from './game-history.service';
import { GameHistoryController } from './game-history.controller';
import { GameHistory } from './entities/game-history.entity';
import { User } from '../users/entities/user.entity';
import { Role } from '../auth/roles/role.enum';
import { ROLES_KEY } from '../auth/roles/roles.decorator';
import { Cache } from 'cache-manager';

const noCache = {
  get: jest.fn().mockResolvedValue(undefined),
  set: jest.fn().mockResolvedValue(undefined),
  del: jest.fn().mockResolvedValue(undefined),
};

describe('Game history authorization', () => {
  const owner = { id: 'owner-1', role: Role.User } as User;
  const stranger = { id: 'stranger-1', role: Role.User } as User;
  const admin = { id: 'admin-1', role: Role.Admin } as User;

  const record = {
    id: 'history-1',
    playerId: owner.id,
    player: { id: owner.id, passwordHash: 'hash' },
    lyricId: 7,
    lyric: {
      artist: 'Artist',
      songTitle: 'Song',
      lyricSnippet: 'snippet',
      createdBy: { id: 'admin-1', passwordHash: 'hash' },
    },
    gameSession: null,
    guessType: 'artist',
    guessValue: 'Artist',
    isCorrect: true,
    pointsAwarded: 100,
    xpChange: 10,
    createdAt: new Date(),
  } as unknown as GameHistory;

  let repository: jest.Mocked<Pick<Repository<GameHistory>, 'findOne'>>;
  let service: GameHistoryService;

  beforeEach(() => {
    repository = { findOne: jest.fn().mockResolvedValue(record) };
    service = new GameHistoryService(
      repository as unknown as Repository<GameHistory>,
      noCache as unknown as Cache,
    );
  });

  describe('findOne', () => {
    it('lets the player read their own record', async () => {
      await expect(service.findOne('history-1', owner)).resolves.toMatchObject({
        id: 'history-1',
      });
    });

    it('lets an admin read any record', async () => {
      await expect(service.findOne('history-1', admin)).resolves.toMatchObject({
        id: 'history-1',
      });
    });

    it("rejects another user's record", async () => {
      await expect(service.findOne('history-1', stranger)).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('reports a missing record as not found', async () => {
      repository.findOne.mockResolvedValue(null);

      await expect(service.findOne('missing', owner)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('does not load or return any user entity', async () => {
      const result = await service.findOne('history-1', owner);

      expect(repository.findOne).toHaveBeenCalledWith(
        expect.objectContaining({ relations: ['lyric', 'gameSession'] }),
      );
      expect(result).not.toHaveProperty('player');
      expect(result.lyric).not.toHaveProperty('createdBy');
      expect(JSON.stringify(result)).not.toContain('passwordHash');
    });
  });

  it('restricts GET /game-history/users/:userId to admins', () => {
    const roles = new Reflector().get<Role[]>(
      ROLES_KEY,
      GameHistoryController.prototype.getUserHistory,
    );

    expect(roles).toEqual([Role.Admin]);
  });
});

describe('GameHistoryService.getUserStats', () => {
  // The aggregate row Postgres returns for this history, oldest first:
  // correct, correct, wrong, correct, correct, correct (best streak 3).
  const row = {
    totalGames: '6',
    correctGuesses: '5',
    totalPointsEarned: '500',
    totalXpGained: '50',
    bestStreak: '3',
  };

  let query: jest.Mock;
  let cache: { get: jest.Mock; set: jest.Mock; del: jest.Mock };
  let service: GameHistoryService;

  beforeEach(() => {
    query = jest.fn().mockResolvedValue([row]);
    cache = {
      get: jest.fn().mockResolvedValue(undefined),
      set: jest.fn().mockResolvedValue(undefined),
      del: jest.fn().mockResolvedValue(undefined),
    };
    service = new GameHistoryService(
      { query } as unknown as Repository<GameHistory>,
      cache as unknown as Cache,
    );
  });

  it('computes every stat from one query', async () => {
    await expect(service.getUserStats('user-1')).resolves.toEqual({
      totalGames: 6,
      correctGuesses: 5,
      incorrectGuesses: 1,
      accuracy: 83.33,
      totalPointsEarned: 500,
      totalXpGained: 50,
      bestStreak: 3,
      averagePointsPerGame: 83.33,
    });
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][1]).toEqual(['user-1']);
  });

  it('returns zeros for a player with no history', async () => {
    query.mockResolvedValue([
      {
        totalGames: '0',
        correctGuesses: '0',
        totalPointsEarned: '0',
        totalXpGained: '0',
        bestStreak: '0',
      },
    ]);
    await expect(service.getUserStats('user-1')).resolves.toMatchObject({
      totalGames: 0,
      accuracy: 0,
      bestStreak: 0,
      averagePointsPerGame: 0,
    });
  });

  it('serves a cached result without querying', async () => {
    cache.get.mockResolvedValue({ totalGames: 1 });
    await expect(service.getUserStats('user-1')).resolves.toEqual({
      totalGames: 1,
    });
    expect(query).not.toHaveBeenCalled();
  });

  it('increases totalGames by one after a warm read when a scored round is committed', async () => {
    const warm = {
      totalGames: 6,
      correctGuesses: 5,
      incorrectGuesses: 1,
      accuracy: 83.33,
      totalPointsEarned: 500,
      totalXpGained: 50,
      bestStreak: 3,
      averagePointsPerGame: 83.33,
    };
    cache.get.mockResolvedValueOnce(warm);

    await expect(service.getUserStats('user-1')).resolves.toEqual(warm);
    expect(query).not.toHaveBeenCalled();

    const insert = jest.fn().mockResolvedValue({ identifiers: [{ id: 'h-7' }] });
    const repo = {
      query,
      insert,
      findOne: jest.fn(),
    } as unknown as Repository<GameHistory>;
    const svc = new GameHistoryService(repo, cache as unknown as Cache);

    query.mockResolvedValue([
      {
        totalGames: '7',
        correctGuesses: '6',
        totalPointsEarned: '600',
        totalXpGained: '60',
        bestStreak: '4',
      },
    ]);

    await svc.recordResult({
      playerId: 'user-1',
      roundId: 'round-1',
      lyricId: 7,
      guessType: 'artist',
      guessValue: 'Artist',
      isCorrect: true,
      pointsAwarded: 100,
      xpChange: 10,
    } as never);

    expect(cache.del).toHaveBeenCalled();

    const after = await svc.getUserStats('user-1');
    expect(after.totalGames).toBe(7);
    expect(after.totalGames).toBe(warm.totalGames + 1);
  });

  it('does not increase total points twice for a repeated roundId', async () => {
    const insert = jest
      .fn()
      .mockResolvedValueOnce({ identifiers: [{ id: 'h-1' }] })
      .mockRejectedValueOnce(
        Object.assign(new Error('duplicate key value'), { code: '23505' }),
      );
    const repo = {
      query,
      insert,
      findOne: jest.fn(),
    } as unknown as Repository<GameHistory>;
    const svc = new GameHistoryService(repo, cache as unknown as Cache);

    const payload = {
      playerId: 'user-1',
      roundId: 'round-dup',
      lyricId: 7,
      guessType: 'artist',
      guessValue: 'Artist',
      isCorrect: true,
      pointsAwarded: 100,
      xpChange: 10,
    } as never;

    await svc.recordResult(payload);
    await expect(svc.recordResult(payload)).resolves.toBeUndefined();

    query.mockResolvedValue([
      {
        totalGames: '1',
        correctGuesses: '1',
        totalPointsEarned: '100',
        totalXpGained: '10',
        bestStreak: '1',
      },
    ]);

    const stats = await svc.getUserStats('user-1');
    expect(stats.totalPointsEarned).toBe(100);
    expect(stats.totalGames).toBe(1);
  });

  it('keeps lifetime stats identical after rows are moved to the archive', async () => {
    const liveRows = [
      { isCorrect: true, pointsAwarded: 100, xpChange: 10, createdAt: new Date('2024-01-01') },
      { isCorrect: true, pointsAwarded: 100, xpChange: 10, createdAt: new Date('2024-01-02') },
      { isCorrect: false, pointsAwarded: 0, xpChange: 0, createdAt: new Date('2024-01-03') },
      { isCorrect: true, pointsAwarded: 100, xpChange: 10, createdAt: new Date('2024-01-04') },
      { isCorrect: true, pointsAwarded: 100, xpChange: 10, createdAt: new Date('2024-01-05') },
      { isCorrect: true, pointsAwarded: 100, xpChange: 10, createdAt: new Date('2024-01-06') },
    ];

    const aggregate = (rows: typeof liveRows) => {
      let bestStreak = 0;
      let current = 0;
      for (const r of rows) {
        if (r.isCorrect) {
          current += 1;
          bestStreak = Math.max(bestStreak, current);
        } else {
          current = 0;
        }
      }
      const totalGames = rows.length;
      const correctGuesses = rows.filter((r) => r.isCorrect).length;
      const totalPointsEarned = rows.reduce((s, r) => s + r.pointsAwarded, 0);
      const totalXpGained = rows.reduce((s, r) => s + r.xpChange, 0);
      return {
        totalGames: String(totalGames),
        correctGuesses: String(correctGuesses),
        totalPointsEarned: String(totalPointsEarned),
        totalXpGained: String(totalXpGained),
        bestStreak: String(bestStreak),
      };
    };

    // Before archival: all rows live.
    query.mockResolvedValueOnce([aggregate(liveRows)]);
    const before = await service.getUserStats('user-1');

    // After archival: first three rows moved to game_history_archive, but the
    // streak spanning the retention cutoff must retain its full length.
    const archived = liveRows.slice(0, 3);
    const remaining = liveRows.slice(3);
    query.mockResolvedValueOnce([aggregate([...archived, ...remaining])]);
    const after = await service.getUserStats('user-1');

    expect(after.totalPointsEarned).toBe(before.totalPointsEarned);
    expect(after.accuracy).toBe(before.accuracy);
    expect(after.bestStreak).toBe(before.bestStreak);
    expect(after.bestStreak).toBe(3);
  });
});
