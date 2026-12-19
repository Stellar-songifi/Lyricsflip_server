import { GameCategory } from '../game-sessions/entities/game-session.entity';
import { Genre } from '../lyrics/entities/genre.enum';
import { parseOperationId } from '../social/social.service';
import {
  TournamentsService,
  decidePlayedMatch,
  exactTieWinner,
  sessionCategoryForLyric,
} from './tournaments.service';

describe('R4-072: tie rule', () => {
  const base = { id: 'm1', firstId: 'a', secondId: 'b', firstPoints: 2, secondPoints: 2 };

  it('equal points with different times favour the earlier answer, whichever slot', () => {
    const early = new Date('2026-01-01T00:00:00.000Z');
    const late = new Date('2026-01-01T00:00:00.001Z');
    expect(decidePlayedMatch({ ...base, firstAt: late, secondAt: early })).toEqual({
      winnerId: 'b',
      reason: 'played',
      decidedBy: 'earlier_answer',
    });
    expect(decidePlayedMatch({ ...base, firstAt: early, secondAt: late }).winnerId).toBe('a');
  });

  it('an exact tie follows the published rule and is stable across retries', () => {
    const at = new Date('2026-01-01T00:00:00.000Z');
    const results = Array.from({ length: 5 }, () =>
      decidePlayedMatch({ ...base, firstAt: at, secondAt: at }),
    );
    const expected = exactTieWinner('m1', 'a', 'b');
    for (const r of results) expect(r).toEqual({ winnerId: expected, reason: 'played', decidedBy: 'exact_tie' });
    // Swapping slots doesn't change the winner: no positional advantage.
    expect(exactTieWinner('m1', 'b', 'a')).toBe(expected);
  });
});

describe('R4-073: session category', () => {
  it.each([
    [{ genre: Genre.HipHop }, GameCategory.HIP_HOP],
    [{ genre: Genre.Afrobeats }, GameCategory.AFROBEATS],
    [{ genre: Genre.Other, category: 'rock' }, GameCategory.ROCK],
    [{ genre: Genre.Other, category: 'Jazz' }, GameCategory.POP],
    [{}, GameCategory.POP],
  ])('%j -> %s', (lyric, category) => {
    expect(sessionCategoryForLyric(lyric)).toBe(category);
  });
});

describe('R4-074: notification recovery', () => {
  it('a delivery outage leaves the revision pending and the next tick converges on the latest', async () => {
    const state = { bracketRevision: 3, notifiedRevision: 2 };
    const db = {
      query: jest.fn(async (sql: string, params: any[] = []) => {
        if (sql.includes('"notifiedRevision" < "bracketRevision"'))
          return state.notifiedRevision < state.bracketRevision ? [{ id: 't1' }] : [];
        if (sql.includes('AS revision')) return [{ revision: state.bracketRevision }];
        if (sql.includes('SET "notifiedRevision"')) {
          state.notifiedRevision = Math.max(state.notifiedRevision, params[1]);
          return [];
        }
        if (sql.includes('tournament_entries')) return [{ userId: 'u1' }];
        return [];
      }),
      manager: {} as any,
    };
    db.manager = { query: db.query };
    const emit = jest.fn().mockImplementationOnce(() => {
      throw new Error('socket down');
    });
    const svc = new TournamentsService(db as any, { emit } as any) as any;
    svc.processOne = jest.fn(async () => false);

    await svc.processDue();
    expect(state.notifiedRevision).toBe(2);

    state.bracketRevision = 4; // another change committed meanwhile
    await svc.processDue();
    expect(state.notifiedRevision).toBe(4);
    expect(emit).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ tournamentId: 't1', revision: 4 }),
    );
    expect(svc.processOne).not.toHaveBeenCalled();
  });
});

describe('R4-065: operation ids', () => {
  it('accepts idempotency keys and rejects junk', () => {
    expect(parseOperationId('join-7f3a')).toBe('join-7f3a');
    expect(parseOperationId(undefined)).toBeUndefined();
    expect(() => parseOperationId('x'.repeat(65))).toThrow();
    expect(() => parseOperationId('a b')).toThrow();
  });
});
