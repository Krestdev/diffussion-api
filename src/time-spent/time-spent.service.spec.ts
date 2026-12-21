import { DatabaseService } from '../database/database.service';
import { TimeSpentService } from './time-spent.service';

type Row = {
  companyId: string;
  userId: string;
  day: Date;
  activeSeconds: number;
  sessions: number;
  firstSeenAt: Date;
  lastSeenAt: Date;
};

/** An in-memory stand-in for the user_activity_day table (what the service uses of Prisma). */
function fakeDb() {
  const rows: Row[] = [];
  const key = (w: { userId: string; day: Date }) =>
    `${w.userId}:${w.day.toISOString()}`;
  const find = (w: { userId: string; day: Date }) =>
    rows.find((r) => key(r) === key(w));
  const table = {
    findUnique: ({ where }: { where: { userId_day: Row } }) =>
      Promise.resolve(find(where.userId_day) ?? null),
    upsert: ({
      where,
      create,
      update,
    }: {
      where: { userId_day: Row };
      create: Row;
      update: Partial<Row>;
    }) => {
      const found = find(where.userId_day);
      if (found) Object.assign(found, update);
      else rows.push({ ...create });
      return Promise.resolve();
    },
  };
  const zones: Record<string, string> = {};
  const db = {
    company: {
      findUnique: ({ where }: { where: { id: string } }) =>
        Promise.resolve(zones[where.id] ? { timeZone: zones[where.id] } : null),
    },
    userActivityDay: {
      ...table,
      deleteMany: ({ where }: { where: { day: { lt: Date } } }) => {
        const before = rows.length;
        for (let i = rows.length - 1; i >= 0; i--)
          if (rows[i].day < where.day.lt) rows.splice(i, 1);
        return Promise.resolve({ count: before - rows.length });
      },
    },
    $transaction: (fn: (tx: unknown) => Promise<void>) =>
      fn({ ...db, $queryRaw: () => Promise.resolve([]) }),
  };
  return { db: db as unknown as DatabaseService, rows, zones };
}

describe('TimeSpentService.heartbeat', () => {
  const person = { sub: 'u1', companyId: 'c1', impersonator: null };

  it('credits a person per day, never more than the real time between beats', async () => {
    const { db, rows } = fakeDb();
    const service = new TimeSpentService(db);
    const t0 = new Date('2026-11-29T10:00:00Z');
    expect(await service.heartbeat(person, ['pwd'], 60, t0)).toBe(true);
    // Another tab 2 s later: dropped by the per-person rate limit.
    expect(
      await service.heartbeat(
        person,
        ['pwd'],
        60,
        new Date('2026-11-29T10:00:02Z'),
      ),
    ).toBe(false);
    // 20 s after the first beat: only 20 s are real.
    await service.heartbeat(
      person,
      ['pwd'],
      60,
      new Date('2026-11-29T10:00:20Z'),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      companyId: 'c1',
      activeSeconds: 80,
      sessions: 1,
    });
    expect(rows[0].day.toISOString().slice(0, 10)).toBe('2026-11-29');
  });

  it('starts a new row on the next day of the company time zone', async () => {
    const { db, rows } = fakeDb();
    const service = new TimeSpentService(db);
    await service.heartbeat(person, [], 60, new Date('2026-11-29T22:50:00Z'));
    // 23:10 UTC is 00:10 the next day in Douala.
    await service.heartbeat(person, [], 60, new Date('2026-11-29T23:10:00Z'));
    expect(rows.map((r) => r.day.toISOString().slice(0, 10))).toEqual([
      '2026-11-29',
      '2026-11-30',
    ]);
  });

  it('never counts a platform administrator signed in as the person, nor the core', async () => {
    const { db, rows } = fakeDb();
    const service = new TimeSpentService(db);
    const now = new Date('2026-11-29T10:00:00Z');
    expect(
      await service.heartbeat(
        { ...person, impersonator: { name: 'Support', email: 's@x' } },
        ['imp'],
        60,
        now,
      ),
    ).toBe(false);
    expect(await service.heartbeat(person, ['imp'], 60, now)).toBe(false);
    expect(
      await service.heartbeat(
        { ...person, coreActor: { name: 'Core', platform: false } },
        [],
        60,
        now,
      ),
    ).toBe(false);
    expect(rows).toHaveLength(0);
  });
});

describe('TimeSpentService, company zone and retention', () => {
  const person = { sub: 'u2', companyId: 'c2', impersonator: null };

  it("counts the days in the company's own time zone", async () => {
    const { db, rows, zones } = fakeDb();
    zones.c2 = 'Pacific/Kiritimati';
    const service = new TimeSpentService(db);
    // 11:00 UTC on 29 November is already 30 November at UTC+14.
    await service.heartbeat(person, [], 60, new Date('2026-11-29T11:00:00Z'));
    expect(rows[0].day.toISOString().slice(0, 10)).toBe('2026-11-30');
  });

  it('purges the days older than 24 months, keeps the others', async () => {
    const { db, rows } = fakeDb();
    const service = new TimeSpentService(db);
    const row = (day: string) => ({
      companyId: 'c2',
      userId: 'u2',
      day: new Date(`${day}T00:00:00.000Z`),
      activeSeconds: 60,
      sessions: 1,
      firstSeenAt: new Date(),
      lastSeenAt: new Date(),
    });
    rows.push(row('2024-11-29'), row('2024-11-30'), row('2026-01-01'));
    expect(await service.purge(new Date('2026-11-30T10:00:00Z'))).toBe(1);
    expect(rows.map((r) => r.day.toISOString().slice(0, 10))).toEqual([
      '2024-11-30',
      '2026-01-01',
    ]);
  });
});
