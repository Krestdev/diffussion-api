import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { DatabaseService } from '../database/database.service';
import {
  applyHeartbeat,
  countsForPerson,
  dayInZone,
  MIN_HEARTBEAT_GAP_MS,
  retentionCutoff,
  summarize,
  validZone,
} from './time-spent-credit';

/** A company's time zone is read again after this long (the directory sync may change it). */
const ZONE_TTL_MS = 10 * 60_000;

export interface TimeSpentPeriod {
  from?: string;
  to?: string;
}

/** A person's time over a period and their last activity ever (contract C10's item). */
export interface TimeSpentItem {
  userId: string;
  activeSeconds: number;
  activeDays: number;
  lastActivityAt: string | null;
}

export interface UserTimeSpent {
  from: string | null;
  to: string | null;
  totalSeconds: number;
  activeDays: number;
  averageSeconds: number;
  lastActivityAt: string | null;
  days: {
    day: string;
    activeSeconds: number;
    sessions: number;
    firstSeenAt: string;
    lastSeenAt: string;
  }[];
}

const dayDate = (day: string) => new Date(`${day}T00:00:00.000Z`);
const dayRange = ({ from, to }: TimeSpentPeriod) =>
  from || to
    ? {
        day: {
          ...(from ? { gte: dayDate(from) } : {}),
          ...(to ? { lte: dayDate(to) } : {}),
        },
      }
    : {};

/**
 * « Temps passé » in Diffusion (owner 2026-11-29, as EXPENZO's): the tabs' heartbeats summed per
 * person and per day (UserActivityDay), never one row per heartbeat. Read by the users table and
 * by the core's console (app-admin/activity, contract C10).
 */
@Injectable()
export class TimeSpentService {
  /** Last accepted heartbeat per person on this instance (cheap per-person rate limit). */
  private readonly lastBeat = new Map<string, number>();
  private readonly zones = new Map<string, { zone: string; at: number }>();
  private readonly logger = new Logger(TimeSpentService.name);

  constructor(private readonly db: DatabaseService) {}

  /** Credits a tab's heartbeat. False when it was not counted (impersonation, rate limit). */
  async heartbeat(
    user: {
      sub: string;
      companyId?: string | null;
      impersonator?: unknown;
      coreActor?: unknown;
    },
    amr: readonly string[],
    claimed: number,
    now: Date = new Date(),
  ): Promise<boolean> {
    if (!countsForPerson(user, amr)) return false;
    const last = this.lastBeat.get(user.sub);
    if (last !== undefined && now.getTime() - last < MIN_HEARTBEAT_GAP_MS)
      return false;
    this.lastBeat.set(user.sub, now.getTime());
    if (this.lastBeat.size > 10_000) this.lastBeat.clear();

    const userId = user.sub;
    const companyId = user.companyId!;
    const zone = await this.zoneOf(companyId, now);
    await this.db.$transaction(async (tx) => {
      // One person's heartbeats (several tabs, several instances) are credited one at a time.
      await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext(${`activity:${userId}`}))`;
      const day = dayDate(dayInZone(now, zone));
      const previous = await tx.userActivityDay.findUnique({
        where: { userId_day: { userId, day } },
        select: {
          activeSeconds: true,
          sessions: true,
          firstSeenAt: true,
          lastSeenAt: true,
        },
      });
      const { next } = applyHeartbeat(previous, claimed, now, zone);
      await tx.userActivityDay.upsert({
        where: { userId_day: { userId, day } },
        create: { companyId, userId, day, ...next },
        update: next,
      });
    });
    return true;
  }

  /**
   * Owner 2026-11-30: the daily rows are kept 24 months. Every night, rows of days before the
   * cutoff are deleted (every company; the cutoff is read on Douala time, a day's slack at most).
   */
  @Cron('30 3 * * *', { timeZone: 'Africa/Douala' })
  async nightlyPurge(): Promise<void> {
    try {
      const removed = await this.purge();
      if (removed) this.logger.log(`Time spent: ${removed} old day(s) purged`);
    } catch (error) {
      this.logger.error(
        'Time spent purge failed',
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  /** Deletes the rows older than RETENTION_MONTHS; returns how many. */
  async purge(now: Date = new Date()): Promise<number> {
    const { count } = await this.db.userActivityDay.deleteMany({
      where: { day: { lt: dayDate(retentionCutoff(now)) } },
    });
    return count;
  }

  /** The company's time zone (company.timeZone, from the core), cached a few minutes. */
  private async zoneOf(companyId: string, now: Date): Promise<string> {
    const known = this.zones.get(companyId);
    if (known && now.getTime() - known.at < ZONE_TTL_MS) return known.zone;
    const company = await this.db.company.findUnique({
      where: { id: companyId },
      select: { timeZone: true },
    });
    const zone = validZone(company?.timeZone);
    if (this.zones.size > 1_000) this.zones.clear();
    this.zones.set(companyId, { zone, at: now.getTime() });
    return zone;
  }

  /** Everyone's time in the company over the days (both included; none: since the start). */
  async ofCompany(
    companyId: string,
    period: TimeSpentPeriod,
  ): Promise<TimeSpentItem[]> {
    const [inPeriod, last] = await Promise.all([
      this.db.userActivityDay.groupBy({
        by: ['userId'],
        where: { companyId, ...dayRange(period), activeSeconds: { gt: 0 } },
        _sum: { activeSeconds: true },
        _count: { _all: true },
      }),
      this.db.userActivityDay.groupBy({
        by: ['userId'],
        where: { companyId },
        _max: { lastSeenAt: true },
      }),
    ]);
    const items = new Map<string, TimeSpentItem>();
    for (const row of last) {
      items.set(row.userId, {
        userId: row.userId,
        activeSeconds: 0,
        activeDays: 0,
        lastActivityAt: row._max.lastSeenAt?.toISOString() ?? null,
      });
    }
    for (const row of inPeriod) {
      const item = items.get(row.userId);
      if (!item) continue;
      item.activeSeconds = row._sum.activeSeconds ?? 0;
      item.activeDays = row._count._all;
    }
    return [...items.values()];
  }

  /** One person's days over the period: per day, total, average per active day. */
  async ofUser(
    companyId: string,
    userId: string,
    period: TimeSpentPeriod,
  ): Promise<UserTimeSpent> {
    const [rows, last] = await Promise.all([
      this.db.userActivityDay.findMany({
        where: { companyId, userId, ...dayRange(period) },
        orderBy: { day: 'desc' },
        take: 400,
      }),
      this.db.userActivityDay.aggregate({
        where: { companyId, userId },
        _max: { lastSeenAt: true },
      }),
    ]);
    const days = rows.map((row) => ({
      day: row.day.toISOString().slice(0, 10),
      activeSeconds: row.activeSeconds,
      sessions: row.sessions,
      firstSeenAt: row.firstSeenAt.toISOString(),
      lastSeenAt: row.lastSeenAt.toISOString(),
    }));
    return {
      from: period.from ?? null,
      to: period.to ?? null,
      ...summarize(days),
      lastActivityAt: last._max.lastSeenAt?.toISOString() ?? null,
      days,
    };
  }
}
