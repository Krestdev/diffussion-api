/** The companies' time zone (Diffusion keeps none per company, like EXPENZO). */
export const COMPANY_TIME_ZONE = 'Africa/Douala';

/** The calendar day ("YYYY-MM-DD") of an instant in a time zone. */
export function dayInZone(
  date: Date,
  timeZone: string = COMPANY_TIME_ZONE,
): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

/**
 * « Temps passé » (owner 2026-11-29): how a tab's heartbeat is credited. Copied from EXPENZO
 * (creapp-api-v2 identity/activity/activity-credit.ts), like the core's: keep the three in step.
 */
/** A visible tab of an active person beats every minute; a heartbeat never credits more. */
export const HEARTBEAT_SECONDS = 60;
/** A heartbeat after this long without one starts a new visit (`sessions`). */
export const NEW_SESSION_GAP_SECONDS = 30 * 60;
/** Heartbeats of one person closer than this are dropped before reaching the database. */
export const MIN_HEARTBEAT_GAP_MS = 5_000;

/** How long the daily rows are kept (owner 2026-11-30): 24 months, purged every night. */
export const RETENTION_MONTHS = 24;

/** The first day kept ("YYYY-MM-DD"): rows of earlier days are purged. */
export function retentionCutoff(
  now: Date,
  timeZone: string = COMPANY_TIME_ZONE,
): string {
  const [year, month, day] = dayInZone(now, timeZone).split('-').map(Number);
  const back = new Date(Date.UTC(year, month - 1 - RETENTION_MONTHS, 1));
  // The same day of the month, or the month's last day (29 February…).
  const last = new Date(
    Date.UTC(back.getUTCFullYear(), back.getUTCMonth() + 1, 0),
  ).getUTCDate();
  back.setUTCDate(Math.min(day, last));
  return back.toISOString().slice(0, 10);
}

/** A time zone the runtime knows, else the companies' default. */
export function validZone(zone: string | null | undefined): string {
  if (!zone) return COMPANY_TIME_ZONE;
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: zone });
    return zone;
  } catch {
    return COMPANY_TIME_ZONE;
  }
}

export interface ActivityDayState {
  activeSeconds: number;
  sessions: number;
  firstSeenAt: Date;
  lastSeenAt: Date;
}

/** Seconds since midnight of `now` in the time zone (a new day never credits the day before). */
export function secondsSinceMidnight(
  now: Date,
  timeZone: string = COMPANY_TIME_ZONE,
): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const part = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value ?? 0);
  return part('hour') * 3600 + part('minute') * 60 + part('second');
}

/**
 * A heartbeat claiming `claimed` active seconds at `now`, against the person's row of that day
 * (null: none yet). Credited: at most HEARTBEAT_SECONDS, at most what the tab claims, and at most
 * the wall-clock time since the person's last heartbeat (any tab), so several tabs, a sleeping
 * laptop or a replayed beacon never add more than the real time. The first heartbeat of a day
 * credits at most the time since midnight in the company's zone.
 */
export function applyHeartbeat(
  previous: ActivityDayState | null,
  claimed: number,
  now: Date,
  timeZone: string = COMPANY_TIME_ZONE,
): { day: string; credited: number; next: ActivityDayState } {
  const day = dayInZone(now, timeZone);
  const asked = Number.isFinite(claimed)
    ? Math.max(0, Math.min(HEARTBEAT_SECONDS, Math.floor(claimed)))
    : 0;
  if (!previous) {
    const credited = Math.min(asked, secondsSinceMidnight(now, timeZone));
    return {
      day,
      credited,
      next: {
        activeSeconds: credited,
        sessions: 1,
        firstSeenAt: now,
        lastSeenAt: now,
      },
    };
  }
  const gap = Math.floor(
    (now.getTime() - previous.lastSeenAt.getTime()) / 1000,
  );
  const credited = Math.min(asked, Math.max(0, gap));
  return {
    day,
    credited,
    next: {
      activeSeconds: previous.activeSeconds + credited,
      sessions: previous.sessions + (gap > NEW_SESSION_GAP_SECONDS ? 1 : 0),
      firstSeenAt: previous.firstSeenAt,
      lastSeenAt: now > previous.lastSeenAt ? now : previous.lastSeenAt,
    },
  };
}

/**
 * Whether a session's time counts for its person: company people only, never while a platform
 * administrator signed in as them (« se connecter en tant que »), never for the core's console calls.
 */
export function countsForPerson(
  user:
    | { companyId?: string | null; impersonator?: unknown; coreActor?: unknown }
    | null
    | undefined,
  amr: readonly string[] = [],
): boolean {
  if (!user?.companyId || user.coreActor) return false;
  return !user.impersonator && !amr.includes('imp');
}

/** Per-day rows summed: total, days with activity, average per active day (seconds). */
export function summarize(days: { activeSeconds: number }[]): {
  totalSeconds: number;
  activeDays: number;
  averageSeconds: number;
} {
  const active = days.filter((d) => d.activeSeconds > 0);
  const totalSeconds = active.reduce((sum, d) => sum + d.activeSeconds, 0);
  return {
    totalSeconds,
    activeDays: active.length,
    averageSeconds: active.length
      ? Math.round(totalSeconds / active.length)
      : 0,
  };
}
