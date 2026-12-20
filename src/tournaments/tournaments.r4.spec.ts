import { Lyrics } from '../lyrics/entities/lyrics.entity';
import {
  CONTENT_WAIT_MS,
  TournamentsService,
  contentWaitExpired,
  decidePlayedMatch,
  decideUnpairedMatch,
} from './tournaments.service';

function service(db: any = {}) {
  return new TournamentsService(db, { emit: jest.fn() } as any);
}

describe('R4-075: finish reasons', () => {
  it('a three-player draw gives the top seed an automatic advance', async () => {
    const inserts: unknown[][] = [];
    const manager = {
      query: jest.fn(async (sql: string, params: unknown[]) => {
        if (sql.includes('FROM tournament_entries')) {
          return [{ userId: 'p1' }, { userId: 'p2' }, { userId: 'p3' }];
        }
        if (sql.includes('INSERT INTO tournament_matches')) inserts.push(params);
        return [];
      }),
    };
    await (service() as any).seed(manager, { id: 't', status: 'registration' });

    const round1 = inserts.filter((p) => p[1] === 1).map((p) => ({ firstId: p[3], secondId: p[4] }));
    const outcomes = round1.map((m) => decideUnpairedMatch(m as any));
    expect(round1[0]).toEqual({ firstId: 'p1', secondId: null });
    expect(outcomes[0]).toEqual({ winnerId: 'p1', reason: 'bye' });
  });

  it('a match with no submissions has a distinct reason and no winner', () => {
    expect(
      decidePlayedMatch({ firstId: 'a', secondId: 'b', firstPoints: null, secondPoints: null, firstAt: null, secondAt: null }),
    ).toEqual({ winnerId: null, reason: 'no_submissions' });
  });

  it('a played match records the winner', () => {
    const at = new Date();
    expect(
      decidePlayedMatch({ firstId: 'a', secondId: 'b', firstPoints: 1, secondPoints: 3, firstAt: at, secondAt: at }),
    ).toEqual({ winnerId: 'b', reason: 'played', decidedBy: 'points' });
  });

  it('two empty slots are reported as empty', () => {
    expect(decideUnpairedMatch({ firstId: null, secondId: null })).toEqual({ winnerId: null, reason: 'empty' });
  });
});

describe('R4-069: empty catalogue', () => {
  function manager(lyric: () => unknown) {
    const qb: any = {};
    for (const m of ['where', 'addSelect', 'setParameter', 'orderBy', 'addOrderBy', 'limit']) qb[m] = () => qb;
    qb.getOne = async () => lyric();
    return {
      query: jest.fn(async () => []),
      getRepository: (entity: unknown) =>
        entity === Lyrics
          ? { createQueryBuilder: () => qb }
          : { create: (x: object) => x, save: jest.fn(async (x: object) => ({ ...x, id: 'session-1' })) },
    };
  }
  const match = () => ({ id: 'm1', firstId: 'a', secondId: 'b', waitingForContentSince: null as Date | null }) as any;

  it('opens exactly one match once content is restored within the wait', async () => {
    let available: unknown = null;
    const m = manager(() => available);
    const svc = service() as any;
    const row = match();
    const t0 = new Date('2026-01-01T00:00:00Z');

    expect(await svc.openMatch(m, 't', row, t0)).toBe('waiting');
    expect(row.waitingForContentSince).toEqual(t0);

    available = { id: 42 };
    expect(await svc.openMatch(m, 't', row, new Date(t0.getTime() + 60_000))).toBe('opened');
    expect(row.waitingForContentSince).toBeNull();
    const opens = m.query.mock.calls.filter(([sql]: [string]) => sql.includes('"sessionId" = $4'));
    expect(opens).toHaveLength(1);
  });

  it('a prolonged outage reaches the terminal no_content state', async () => {
    const m = manager(() => null);
    const svc = service() as any;
    const row = match();
    const t0 = new Date('2026-01-01T00:00:00Z');

    expect(await svc.openMatch(m, 't', row, t0)).toBe('waiting');
    expect(await svc.openMatch(m, 't', row, new Date(t0.getTime() + CONTENT_WAIT_MS))).toBe('timed_out');
    expect(contentWaitExpired(t0, new Date(t0.getTime() + CONTENT_WAIT_MS - 1))).toBe(false);
  });
});

describe('R4-070: scheduler isolation', () => {
  it('a failing first bracket leaves the second able to start', async () => {
    // First query: persisted pending notifications (none); second: due ids.
    const db = { query: jest.fn().mockResolvedValueOnce([]).mockResolvedValue([{ id: 'a' }, { id: 'b' }]) };
    const svc = service(db) as any;
    svc.processOne = jest.fn(async (id: string) => {
      if (id === 'a') throw new Error('boom');
      return true;
    });
    svc.notify = jest.fn(async () => undefined);

    await svc.processDue();

    expect(svc.processOne).toHaveBeenCalledWith('b');
    expect(svc.notify).toHaveBeenCalledTimes(1);
    expect(svc.notify).toHaveBeenCalledWith('b');
  });

  it('retrying a notification does not reseed the bracket', async () => {
    // Tick 1: no pending, 'a' due. Tick 2: 'a' pending (marker persisted
    // because delivery failed), nothing due.
    const db = {
      query: jest
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'a' }])
        .mockResolvedValueOnce([{ id: 'a' }])
        .mockResolvedValue([]),
    };
    const svc = service(db) as any;
    svc.processOne = jest.fn(async () => true);
    svc.notify = jest.fn().mockRejectedValueOnce(new Error('socket down')).mockResolvedValue(undefined);

    await svc.processDue();
    await svc.processDue();

    expect(svc.processOne).toHaveBeenCalledTimes(1);
    expect(svc.notify).toHaveBeenCalledTimes(2);
  });
});
