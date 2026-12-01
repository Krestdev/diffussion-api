import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import {
  AccessProfile,
  Prisma,
  CompanyStatus,
  UserStatus,
} from '../generated/prisma/client';
import { generateReference } from '../common/utils/generate-reference';
import { AppConfigService } from '../config/app-config.service';
import { DatabaseService } from '../database/database.service';
import { setUpCompany } from '../referentials/company/company.service';
import { createDefaultRoles, giveAdminRole } from '../auth/default-roles';
import { WorkflowService } from '../workflow/workflow.service';
import { CoreClient, CoreDirectory } from './core-client';
import { applyProjects, cascadeOf, ProjectCascade } from './project-sync';

/** Serialises syncs across instances (pg advisory lock id). */
const SYNC_LOCK = 4_000_701;
/** A sync asked for an unknown user waits at least this long after the previous one. */
const ON_DEMAND_GAP_MS = 5_000;

type Tx = Prisma.TransactionClient;

/** A person as the core describes them (directory entry or session-store record). */
export interface CorePerson {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  phone?: string | null;
  jobTitle?: string | null;
  status: 'INVITED' | 'ACTIVE' | 'DEACTIVATED';
  tenantAdmin: boolean;
  lastSignInAt?: string | null;
  /** Deleted in the core, history kept (C9); null or absent: not deleted. */
  deletedAt?: string | null;
}

/** A company of the core (Diffusion keeps it under the same id). */
export interface CoreCompany {
  id: string;
  name: string;
  slug: string;
  status: 'ACTIVE' | 'SUSPENDED';
  /** The company's time zone (IANA), « Temps passé »'s days; absent from older cores. */
  timeZone?: string;
}

export interface SyncResult {
  /** False when the directory hadn't changed (or no key is configured). */
  applied: boolean;
  companies: number;
  users: number;
  /** Project copies written (companies whose projects the core owns). */
  projects?: number;
}

/**
 * Keeps Diffusion's companies and people equal to the core's companies and users (a company keeps
 * of the core, same id). The core is their source of truth: a company's name and status, a person's
 * name, email, phone, job title, status and company are written here only. Every
 * CORE_SYNC_SECONDS, and at once when a token names a person Diffusion doesn't know yet. Nothing
 * is deleted: companies and people the core no longer lists are deactivated / suspended.
 *
 * Companies and accounts made in Diffusion before it moved onto the core are matched to the core's
 * (companies: CORE_COMPANY_LINKS, else the same name; people: the same email) and take the core's id
 * (every foreign key to "company" and "user" cascades on update).
 *
 * Roles stay Diffusion's own: a new company gets the default roles; a company administrator with no
 * role yet gets the company's Admin role, and becomes the company's responsible if it has none.
 *
 * Projects (owner, 2026-11-23, as EXPENZO): once the core owns a company's projects its directory
 * sends them and Diffusion keeps read-only copies (project-sync.ts); the consequences of their
 * changes of status on the contents run after the directory is applied, one project at a time.
 */
@Injectable()
export class DirectorySyncService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(DirectorySyncService.name);
  private version: string | undefined;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<SyncResult> | null = null;
  private lastRun = 0;
  private trailing: NodeJS.Timeout | null = null;
  /** Bumped after each applied directory: caches keyed on people are dropped. */
  generation = 0;

  constructor(
    private readonly database: DatabaseService,
    private readonly core: CoreClient,
    private readonly config: AppConfigService,
    private readonly workflow: WorkflowService,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.core.configured) {
      this.logger.warn(
        'CORE_APP_KEY is not set: companies and users are not synced from the core (people are copied from the session store at their first request)',
      );
      return;
    }
    if (this.config.get('NODE_ENV') === 'test') return;
    const every = this.config.get('CORE_SYNC_SECONDS') * 1000;
    void this.sync().catch(() => undefined);
    this.timer = setInterval(
      () => void this.sync().catch(() => undefined),
      every,
    );
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.trailing) clearTimeout(this.trailing);
  }

  /**
   * For a token naming an unknown person, and for the core's push (directoryChanged): one sync,
   * unless one ran a moment ago; then one more once the gap has passed, so that a change made
   * during the gap (or during the running sync) is not lost.
   */
  async syncSoon(): Promise<void> {
    if (!this.core.configured) return;
    if (this.running) {
      await this.running.catch(() => undefined);
      // The running sync may have read the directory before the change.
      this.syncLater();
      return;
    }
    if (Date.now() - this.lastRun < ON_DEMAND_GAP_MS) {
      this.syncLater();
      return;
    }
    await this.sync().catch(() => undefined);
  }

  /**
   * The core's push (app-admin POST /directory/changed, owner 2026-12-01): the directory
   * changed, sync within seconds. Not awaited: the core gets its 202 at once.
   */
  directoryChanged(): void {
    void this.syncSoon().catch(() => undefined);
  }

  /** One trailing sync once the on-demand gap has passed (at most one waiting). */
  private syncLater(): void {
    if (this.trailing) return;
    const wait = Math.max(ON_DEMAND_GAP_MS - (Date.now() - this.lastRun), 0);
    this.trailing = setTimeout(() => {
      this.trailing = null;
      void this.sync().catch(() => undefined);
    }, wait);
    this.trailing.unref?.();
  }

  /** Reads the directory and applies it when it changed. One at a time. */
  sync(): Promise<SyncResult> {
    this.running ??= (async () => {
      const started = Date.now();
      try {
        const directory = await this.core.directory(this.version);
        if (!directory) {
          this.reportStatus(true, started);
          return { applied: false, companies: 0, users: 0 };
        }
        const result = await this.apply(directory);
        this.version = directory.version;
        this.reportStatus(true, started);
        return result;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn(`directory sync failed: ${message}`);
        this.reportStatus(false, started, message);
        throw error;
      } finally {
        this.lastRun = Date.now();
        this.running = null;
      }
    })();
    return this.running;
  }

  /**
   * Tells the core how the attempt went (its console's « Synchronisation » card). Not awaited;
   * a failure to report is only logged. Never from the tests (they must not reach a real core).
   */
  private reportStatus(ok: boolean, started: number, error?: string): void {
    if (!this.core.configured || this.config.get('NODE_ENV') === 'test') return;
    void this.core
      .reportSyncStatus({
        ok,
        ...(ok && this.version ? { version: this.version } : {}),
        ...(error ? { error: error.slice(0, 300) } : {}),
        at: new Date().toISOString(),
        durationMs: Date.now() - started,
        intervalSeconds: this.config.get('CORE_SYNC_SECONDS'),
        push: true,
      })
      .catch((failure: unknown) =>
        this.logger.warn(
          `sync status not reported: ${failure instanceof Error ? failure.message : String(failure)}`,
        ),
      );
  }

  /** Applies a whole directory in one transaction (also used by the tests). */
  async apply(directory: CoreDirectory): Promise<SyncResult> {
    const now = new Date();
    const links = this.config.get('CORE_COMPANY_LINKS');
    const cascades: ProjectCascade[] = [];
    let projects = 0;
    await this.database.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SYNC_LOCK})`;
        for (const tenant of directory.tenants) {
          await upsertCompany(tx, tenant, now, links, this.logger);
          for (const person of tenant.users) {
            await upsertPerson(tx, tenant.id, person, now, this.logger);
          }
          // People the core no longer lists for this company: suspended.
          await tx.user.updateMany({
            where: {
              companyId: tenant.id,
              coreSyncedAt: { not: null },
              id: { notIn: tenant.users.map((u) => u.id) },
              status: UserStatus.ACTIVE,
            },
            data: { status: UserStatus.SUSPENDED, deactivatedAt: now },
          });
          await setUpAdmins(
            tx,
            tenant.id,
            tenant.users
              .filter((u) => u.tenantAdmin && u.status === 'ACTIVE')
              .map((u) => u.id),
          );
          // The core owns this company's projects: Diffusion's copies follow them.
          if (tenant.projects) {
            cascades.push(
              ...(await applyProjects(
                tx,
                tenant.id,
                tenant.projects,
                new Set(tenant.users.map((u) => u.id)),
                now,
                this.logger,
              )),
            );
            projects += tenant.projects.length;
          }
        }
        // Companies the core no longer entitles to Diffusion: deactivated, data kept.
        const gone = await tx.company.updateMany({
          where: {
            coreSyncedAt: { not: null },
            id: { notIn: directory.tenants.map((t) => t.id) },
            status: CompanyStatus.ACTIVE,
          },
          data: { status: CompanyStatus.INACTIVE },
        });
        if (gone.count > 0) {
          this.logger.warn(
            `${gone.count} company(ies) no longer use Diffusion in the core: deactivated`,
          );
        }
      },
      { timeout: 120_000 },
    );
    this.generation += 1;
    await this.runCascades(cascades);
    return {
      applied: true,
      companies: directory.tenants.length,
      users: directory.tenants.reduce((n, t) => n + t.users.length, 0),
      projects,
    };
  }

  /**
   * What the core's changes of status do to the projects' contents (as Diffusion's own closing and
   * reopening did), each project in its own transaction: one that fails is logged and doesn't stop
   * the others nor the directory.
   */
  private async runCascades(cascades: ProjectCascade[]): Promise<void> {
    for (const change of cascades) {
      try {
        await this.database.$transaction(
          (tx) => cascadeOf(tx, this.workflow, change),
          { timeout: 60_000 },
        );
      } catch (error) {
        this.logger.error(
          `project ${change.projectId}: the contents didn't follow its change ${change.from} -> ${change.to}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
}

/**
 * The company's company: by id, else the company made before the core that CORE_COMPANY_LINKS names, or
 * the only one with the same name (it takes the core's id), else a new company with its default
 * roles and criteria.
 */
export async function upsertCompany(
  tx: Tx,
  company: CoreCompany,
  now: Date,
  links: Record<string, string> = {},
  logger?: Logger,
): Promise<void> {
  const data = {
    name: company.name.slice(0, 100),
    status:
      company.status === 'ACTIVE'
        ? CompanyStatus.ACTIVE
        : CompanyStatus.INACTIVE,
    coreSyncedAt: now,
    // « Temps passé »'s days follow the company's zone (owner 2026-11-30).
    ...(company.timeZone ? { timeZone: company.timeZone.slice(0, 60) } : {}),
  };
  let exists = !!(await tx.company.findUnique({
    where: { id: company.id },
    select: { id: true },
  }));
  if (!exists) {
    const linked = links[company.id];
    const candidates = linked
      ? await tx.company.findMany({
          where: { id: linked, coreSyncedAt: null },
          select: { id: true },
        })
      : await tx.company.findMany({
          where: {
            coreSyncedAt: null,
            name: { equals: company.name.trim(), mode: 'insensitive' },
          },
          select: { id: true },
        });
    if (candidates.length === 1) {
      const legacy = candidates[0].id;
      // Every foreign key to "company" cascades on update; the audit journal keeps plain ids.
      await tx.$executeRaw`UPDATE "company" SET "id" = ${company.id} WHERE "id" = ${legacy}`;
      await tx.$executeRaw`UPDATE "activity_log" SET "companyId" = ${company.id} WHERE "companyId" = ${legacy}`;
      await tx.$executeRaw`UPDATE "audit_archive" SET "companyId" = ${company.id} WHERE "companyId" = ${legacy}`;
      logger?.log(
        `company ${legacy} matched to the core's company ${company.name} (${company.id})`,
      );
      exists = true;
    } else if (candidates.length > 1) {
      logger?.warn(
        `several companies are named "${company.name}": none matched to the core's company ${company.id} (set CORE_COMPANY_LINKS)`,
      );
    }
  }
  if (exists) {
    await tx.company.update({ where: { id: company.id }, data });
    return;
  }
  await tx.company.create({
    data: { id: company.id, code: await freeCompanyCode(tx), ...data },
  });
  await setUpCompany(tx, company.id, null);
}

async function freeCompanyCode(tx: Tx): Promise<string> {
  for (;;) {
    const code = generateReference('CO');
    const taken = await tx.company.count({ where: { code } });
    if (!taken) return code;
  }
}

/**
 * The person's copy: by id, else the Diffusion account with their email made before the core
 * (it takes the core's id, its history follows), else a new one. Their company is the core's.
 */
export async function upsertPerson(
  tx: Tx,
  companyId: string,
  person: CorePerson,
  now: Date,
  logger?: Logger,
): Promise<void> {
  const email = person.email.toLowerCase();
  const select = {
    id: true,
    status: true,
    accessProfile: true,
    lastLogin: true,
  } as const;
  let existing = await tx.user.findUnique({
    where: { id: person.id },
    select,
  });
  if (!existing) {
    const legacy = await tx.user.findUnique({
      where: { email },
      select: { id: true, coreSyncedAt: true },
    });
    if (legacy && !legacy.coreSyncedAt) {
      // Every foreign key to "user" cascades on update; the audit journal keeps plain ids.
      await tx.$executeRaw`UPDATE "user" SET "id" = ${person.id} WHERE "id" = ${legacy.id}`;
      await tx.$executeRaw`UPDATE "activity_log" SET "userId" = ${person.id} WHERE "userId" = ${legacy.id}`;
      logger?.log(
        `${email}: Diffusion account ${legacy.id} matched to core account ${person.id}`,
      );
      existing = await tx.user.findUnique({
        where: { id: person.id },
        select,
      });
    }
  }
  // Emails move between people at the core: whoever still holds this one here steps aside (they
  // get their own when their entry is applied).
  const holder = await tx.user.findUnique({
    where: { email },
    select: { id: true },
  });
  if (holder && holder.id !== person.id) {
    await tx.user.update({
      where: { id: holder.id },
      data: { email: `~${holder.id}` },
    });
  }

  const deletedAt = deletedAtOf(person.deletedAt);
  // A deleted person is never active here (access removed as for a deactivated one).
  const active = person.status === 'ACTIVE' && !deletedAt;
  const name = `${person.firstName} ${person.lastName}`.trim() || email;
  const lastLogin = latestOf(existing?.lastLogin ?? null, person.lastSignInAt);
  const data = {
    companyId,
    name,
    email,
    phone: person.phone?.slice(0, 30) ?? null,
    function: person.jobTitle ?? null,
    status: active ? UserStatus.ACTIVE : UserStatus.SUSPENDED,
    // The administration screens' label follows the core's company-administrator switch; a
    // Diffusion super-admin stays one.
    ...(existing?.accessProfile === AccessProfile.SUPER_ADMIN
      ? {}
      : {
          accessProfile: person.tenantAdmin
            ? AccessProfile.COMPANY_ADMIN
            : AccessProfile.USER,
        }),
    ...(lastLogin === undefined ? {} : { lastLogin }),
    // Out of every list and picker while set; a restore at the core clears it.
    deletedAt,
    coreSyncedAt: now,
  };
  if (existing) {
    const wasActive = existing.status === UserStatus.ACTIVE;
    await tx.user.update({
      where: { id: person.id },
      data: {
        ...data,
        ...(active
          ? { deactivatedAt: null, deactivatedById: null }
          : wasActive
            ? { deactivatedAt: now }
            : {}),
      },
    });
  } else {
    await tx.user.create({
      data: {
        id: person.id,
        ...data,
        ...(active ? {} : { deactivatedAt: now }),
      },
    });
  }
}

/**
 * The company's administrators (the core's tenantAdmin) hold its protected ADMIN role (every
 * permission, CDC G1) — the company gets its default roles first when it lacks them (a company
 * made before permissions 2.0.0). The first of them becomes the company's responsible when it has
 * none. Returns the people who were just given ADMIN.
 */
export async function setUpAdmins(
  tx: Tx,
  companyId: string,
  adminIds: string[],
): Promise<string[]> {
  if (adminIds.length === 0) return [];
  const company = await tx.company.findUnique({
    where: { id: companyId },
    select: { responsibleId: true },
  });
  if (company && !company.responsibleId) {
    await tx.company.update({
      where: { id: companyId },
      data: { responsibleId: adminIds[0] },
    });
  }
  await createDefaultRoles(tx, companyId);
  return giveAdminRole(tx, companyId, adminIds);
}

/**
 * When the core deleted the person (C9), history kept. null: not deleted, restored, or an older
 * core that doesn't send it; an unreadable date counts as not deleted.
 */
export function deletedAtOf(value: string | null | undefined): Date | null {
  if (!value) return null;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? null : at;
}

/**
 * The later of Diffusion's last sign-in and the core's. undefined: an older core that doesn't send
 * it (Diffusion's value stays as it is).
 */
function latestOf(
  local: Date | null,
  core: string | null | undefined,
): Date | null | undefined {
  if (core === undefined) return undefined;
  const at = core ? new Date(core) : null;
  if (!at || Number.isNaN(at.getTime())) return local;
  return local && local > at ? local : at;
}
