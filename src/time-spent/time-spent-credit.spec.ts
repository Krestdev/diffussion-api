import {
  applyHeartbeat,
  countsForPerson,
  HEARTBEAT_SECONDS,
  retentionCutoff,
  validZone,
  secondsSinceMidnight,
  summarize,
} from './time-spent-credit';

const at = (iso: string) => new Date(iso);

describe('applyHeartbeat (« Temps passé »)', () => {
  it('credits a first heartbeat up to the heartbeat period', () => {
    const now = at('2026-11-29T10:00:00Z');
    const { day, credited, next } = applyHeartbeat(null, 45, now);
    expect(day).toBe('2026-11-29');
    expect(credited).toBe(45);
    expect(next).toEqual({
      activeSeconds: 45,
      sessions: 1,
      firstSeenAt: now,
      lastSeenAt: now,
    });
  });

  it('caps a claim at the heartbeat period and refuses negative or odd values', () => {
    const now = at('2026-11-29T10:00:00Z');
    expect(applyHeartbeat(null, 3600, now).credited).toBe(HEARTBEAT_SECONDS);
    expect(applyHeartbeat(null, -5, now).credited).toBe(0);
    expect(applyHeartbeat(null, Number.NaN, now).credited).toBe(0);
  });

  it('never credits more than the wall-clock time since the last heartbeat (several tabs)', () => {
    const start = at('2026-11-29T10:00:00Z');
    let state = applyHeartbeat(null, 60, start).next;
    // Tab B beats 20 s after tab A, claiming its own full minute: only 20 s are real.
    const b = applyHeartbeat(state, 60, at('2026-11-29T10:00:20Z'));
    expect(b.credited).toBe(20);
    state = b.next;
    // Tab A again 40 s later: 40 s.
    const a = applyHeartbeat(state, 60, at('2026-11-29T10:01:00Z'));
    expect(a.credited).toBe(40);
    expect(a.next.activeSeconds).toBe(60 + 20 + 40);
  });

  it('credits nothing for a replayed or out-of-order heartbeat', () => {
    const state = applyHeartbeat(null, 60, at('2026-11-29T10:01:00Z')).next;
    const late = applyHeartbeat(state, 60, at('2026-11-29T10:00:30Z'));
    expect(late.credited).toBe(0);
    expect(late.next.lastSeenAt).toEqual(at('2026-11-29T10:01:00Z'));
  });

  it('a sleeping laptop credits one heartbeat at most and starts a new visit', () => {
    const state = applyHeartbeat(null, 60, at('2026-11-29T08:00:00Z')).next;
    const woke = applyHeartbeat(state, 60, at('2026-11-29T11:00:00Z'));
    expect(woke.credited).toBe(60);
    expect(woke.next.sessions).toBe(2);
    const soon = applyHeartbeat(woke.next, 60, at('2026-11-29T11:01:00Z'));
    expect(soon.next.sessions).toBe(2);
  });

  it("counts days in the company's own time zone", () => {
    // 03:30 UTC is still the day before in New York.
    expect(
      applyHeartbeat(null, 60, at('2026-11-30T03:30:00Z'), 'America/New_York')
        .day,
    ).toBe('2026-11-29');
  });

  it('counts days in the company time zone (Africa/Douala, UTC+1)', () => {
    // 23:30 UTC is 00:30 the next day in Douala.
    const now = at('2026-11-29T23:30:00Z');
    expect(applyHeartbeat(null, 60, now).day).toBe('2026-11-30');
    expect(applyHeartbeat(null, 60, at('2026-11-29T22:59:00Z')).day).toBe(
      '2026-11-29',
    );
  });

  it('the first heartbeat of a day credits at most the time since local midnight', () => {
    // 23:00:20 UTC = 00:00:20 in Douala.
    const now = at('2026-11-29T23:00:20Z');
    expect(secondsSinceMidnight(now)).toBe(20);
    expect(applyHeartbeat(null, 60, now).credited).toBe(20);
  });
});

describe('countsForPerson', () => {
  it('counts company people only', () => {
    expect(countsForPerson({ companyId: 'c1', impersonator: null })).toBe(true);
    expect(countsForPerson({ companyId: null, impersonator: null })).toBe(
      false,
    );
    expect(countsForPerson(undefined)).toBe(false);
  });

  it('skips a platform administrator signed in as the person, and the core', () => {
    expect(
      countsForPerson({
        companyId: 'c1',
        impersonator: { name: 'Support', email: 's@x' },
      }),
    ).toBe(false);
    expect(countsForPerson({ companyId: 'c1' }, ['imp'])).toBe(false);
    expect(
      countsForPerson({
        companyId: 'c1',
        coreActor: { name: 'Core', platform: true },
      }),
    ).toBe(false);
  });
});

describe('summarize', () => {
  it('totals, counts active days and averages per active day', () => {
    expect(
      summarize([
        { activeSeconds: 3600 },
        { activeSeconds: 0 },
        { activeSeconds: 1800 },
      ]),
    ).toEqual({ totalSeconds: 5400, activeDays: 2, averageSeconds: 2700 });
    expect(summarize([])).toEqual({
      totalSeconds: 0,
      activeDays: 0,
      averageSeconds: 0,
    });
  });
});

describe('retention (24 months)', () => {
  it('keeps the same day 24 months back, the month end when it has no such day', () => {
    expect(retentionCutoff(at('2026-11-30T10:00:00Z'))).toBe('2024-11-30');
    expect(retentionCutoff(at('2026-03-31T10:00:00Z'))).toBe('2024-03-31');
    // 29 February 2028 → 28 February 2026.
    expect(retentionCutoff(at('2028-02-29T10:00:00Z'))).toBe('2026-02-28');
  });

  it("reads today in the company's zone", () => {
    // 23:30 UTC on 31 Dec is 1 January in Douala.
    expect(retentionCutoff(at('2026-12-31T23:30:00Z'))).toBe('2025-01-01');
  });
});

describe('validZone', () => {
  it('keeps a known IANA zone and falls back to Douala otherwise', () => {
    expect(validZone('Europe/Paris')).toBe('Europe/Paris');
    expect(validZone('Mars/Olympus')).toBe('Africa/Douala');
    expect(validZone(null)).toBe('Africa/Douala');
  });
});
