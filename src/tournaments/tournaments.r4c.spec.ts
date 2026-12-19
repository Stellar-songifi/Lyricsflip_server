import {
  SCHEDULER_BATCH_SIZE,
  TournamentsService,
} from './tournaments.service';
import { parseQueueCategory } from '../social/social.service';

describe('R4-071: bounded scheduler ticks', () => {
  function harness(dueIds: string[], failing: string[] = []) {
    // Simulates the indexed due query: ids ordered, keyset-paged, and a
    // processed (or backed-off) tournament moves out of the due set.
    const due = new Set(dueIds);
    const loaded: number[] = [];
    const db = {
      query: jest.fn(async (sql: string, params: any[] = []) => {
        if (sql.includes('"notifiedRevision" < "bracketRevision"')) return [];
        if (sql.includes('COALESCE("nextActionAt", "startsAt")::text')) {
          const [afterAt, afterId, limit] = params;
          const rows = [...due]
            .sort()
            .filter((id) => afterAt === null || id > afterId)
            .slice(0, limit)
            .map((id) => ({ id, at: '2026-01-01 00:00:00+00' }));
          loaded.push(rows.length);
          return rows;
        }
        if (sql.includes('SET "nextActionAt" = now() + make_interval')) {
          due.delete(params[0]);
          return [];
        }
        return [];
      }),
    };
    const svc = new TournamentsService(db as any, { emit: jest.fn() } as any) as any;
    svc.processOne = jest.fn(async (id: string) => {
      if (failing.includes(id)) throw new Error('boom');
      due.delete(id);
      return false;
    });
    return { svc, due, loaded };
  }

  it('never loads more than one batch per query', async () => {
    const ids = Array.from({ length: SCHEDULER_BATCH_SIZE * 2 + 5 }, (_, i) => `t${String(i).padStart(4, '0')}`);
    const { svc, loaded } = harness(ids);
    await svc.processDue();
    expect(Math.max(...loaded)).toBeLessThanOrEqual(SCHEDULER_BATCH_SIZE);
  });

  it('a backlog larger than one batch drains, and failing ids do not starve later ones', async () => {
    const ids = Array.from({ length: SCHEDULER_BATCH_SIZE + 10 }, (_, i) => `t${String(i).padStart(4, '0')}`);
    const failing = ids.slice(0, SCHEDULER_BATCH_SIZE);
    const { svc, due } = harness(ids, failing);
    await svc.processDue();
    for (const id of ids.slice(SCHEDULER_BATCH_SIZE)) {
      expect(svc.processOne).toHaveBeenCalledWith(id);
    }
    expect(due.size).toBe(0);
  });
});

describe('R4-066: queue category', () => {
  it('normalises names and rejects unknown ones', () => {
    expect(parseQueueCategory('rock')).toBe('Rock');
    expect(parseQueueCategory(undefined)).toBeNull();
    expect(() => parseQueueCategory('Polka')).toThrow();
  });
});
