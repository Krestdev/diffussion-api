import 'dotenv/config';
import { randomInt, randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { Client, Pool } from 'pg';
import {
  AnalysisOpinion,
  AnalysisSheetStatus,
  CourrierDirection,
  CourrierStatus,
  DossierStatus,
  InstructionStatus,
  LivrableStatus,
  Prisma,
  PrismaClient,
} from '../src/generated/prisma/client';
import {
  suggestItemOpinion,
  suggestSheetOpinion,
} from '../src/analysis/analysis-opinion';
import {
  ANALYSIS_SHEET_STATES,
  type AnalysisSheetEvent,
} from '../src/analysis/analysis-sheet.states';
import { syncPermissionCatalog } from '../src/auth/default-roles';
import { ALL_PERMISSIONS, Permission as P } from '../src/auth/permissions';
import {
  setUpAdmins,
  upsertCompany,
  upsertPerson,
} from '../src/core/directory-sync.service';
import {
  LIVRABLE_STATES,
  type LivrableEvent,
} from '../src/domain/deliverable/livrable.states';
import {
  DOSSIER_STATES,
  type DossierEvent,
} from '../src/domain/dossier/dossier.states';
import {
  courrierStates,
  type CourrierEvent,
} from '../src/domain/mail/courrier.states';
import {
  INSTRUCTION_STATES,
  type InstructionEvent,
} from '../src/instructions/instruction.states';
import {
  formatReference,
  type ReferenceModel,
  referencePeriod,
} from '../src/referentials/effet-type/reference-model';
import type { TransitionTable } from '../src/workflow/transition-table';
import {
  ANALYSIS_ITEMS,
  CONTACT_NAMES,
  CORRESPONDENTS,
  DECLINES,
  DOSSIER_TYPES,
  type DossierSpec,
  INCOMING_SUBJECTS,
  OPINIONS,
  OUTGOING_SUBJECTS,
  PROJECTS,
  type ProjectSpec,
  REJECTIONS,
  TASKS,
  TICKETS,
} from './seed-demo.data';

/**
 * Demo data for a Diffusion database: about three months of invented activity, on every screen.
 * Run it with `npm run db:seed:demo` (local database).
 *
 * - People and companies belong to the CREAPP core. With SEED_CORE_DATABASE_URL (the local core's
 *   database, only read) the company SEED_TENANT (its slug, default creaconsult-demo) and its
 *   people are copied under their core ids, as the directory sync does. Without it, the company
 *   already synced here whose name is SEED_COMPANY (or the only one) is used.
 * - It never deletes nor changes existing activity, and stops when the company already has effets.
 * - Every status is reached through the application's transition tables, with its history.
 * - Nothing is uploaded: the documents are listed, but opening one fails (no stored file).
 * - One transaction: an error leaves nothing. SEED_DRY_RUN=yes does everything, prints the counts,
 *   then cancels it all.
 *
 * Online (NODE_ENV=production, or a database that is not on localhost): refused unless
 * SEED_ALLOW_PRODUCTION=yes and SEED_COMPANY (the company's name or id) are set.
 * - The company must already be synced here; the core's database is never read.
 * - Only demo accounts (email ending in « .local ») get roles, tasks and notifications, with the
 *   company's responsible as the administrator. At least 12 demo accounts are needed.
 * - From the image, `npm run build:seed` having made dist-seed:
 *   SEED_ALLOW_PRODUCTION=yes SEED_COMPANY=<name> SEED_DRY_RUN=yes node dist-seed/prisma/seed-demo.js
 */

const DAY = 86_400_000;
const HOUR = 3_600_000;
const NOW = new Date();

const url = process.env.DATABASE_URL ?? '';
/** Where a database address leads, read as the driver reads it (« ?host= » included). */
const targetOf = (value: string) => {
  try {
    const { host, database } = new Client({ connectionString: value });
    return { host, database };
  } catch {
    // The driver's own error may quote the address, password included.
    throw new Refusal('The database address is not valid');
  }
};
const isLocal = (value: string) =>
  ['localhost', '127.0.0.1', '::1', '[::1]'].includes(targetOf(value).host);

/** A run that must not happen: only its message is shown. */
class Refusal extends Error {}
/** Thrown at the end of a dry run, to cancel the transaction. */
class DryRun extends Error {}

const companyWanted = process.env.SEED_COMPANY?.trim();
/** Set by main(): the online rules apply. */
let online = false;

/** Two runs at once would both find the company empty (pg advisory lock id). */
const SEED_LOCK = 4_000_799;
/** Online, the rows written one by one take a network round trip each. */
const TIMEOUT_MS = 10 * 60_000;

type Person = { id: string; name: string; email: string; function: string };
type Status = { id: string; status: string };
type Log = {
  action: string;
  type: string;
  id: string;
  at: Date;
  actor: string | null;
  metadata?: Prisma.InputJsonObject;
};

// ---------------------------------------------------------------------------------------------
// Small tools

// A fixed sequence: two runs on empty databases give the same activity (numbers aside).
let state = 20261221;
function random() {
  state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
  return state / 4_294_967_296;
}
const between = (min: number, max: number) => min + random() * (max - min);
const chance = (probability: number) => random() < probability;
const pick = <T>(list: readonly T[]): T =>
  list[Math.floor(random() * list.length)];
const cycler = <T>(list: readonly T[]) => {
  let next = 0;
  return () => list[next++ % list.length];
};

const used = new Set<string>();
function numberOf(prefix: string) {
  for (;;) {
    const number = `${prefix}-${randomInt(100000, 999999)}`;
    if (used.has(number)) continue;
    used.add(number);
    return number;
  }
}

/** The same day at working hours (Douala, UTC+1), a Sunday or Saturday moved to the Friday. */
function working(date: Date) {
  const at = new Date(date);
  while (at.getUTCDay() === 0 || at.getUTCDay() === 6)
    at.setTime(at.getTime() - DAY);
  at.setUTCHours(
    7 + Math.floor(random() * 9),
    Math.floor(random() * 60),
    Math.floor(random() * 60),
    0,
  );
  return at;
}
const daysAgo = (days: number) => {
  const at = working(new Date(NOW.getTime() - days * DAY));
  return at < NOW ? at : new Date(NOW.getTime() - HOUR);
};
function addWorkingDays(from: Date, days: number) {
  const at = new Date(from);
  for (let left = days; left > 0;) {
    at.setTime(at.getTime() + DAY);
    if (at.getUTCDay() !== 0 && at.getUTCDay() !== 6) left--;
  }
  at.setUTCHours(17, 0, 0, 0);
  return at;
}

/** The time of an item's steps: always forward, never past `end`. */
class Clock {
  constructor(
    public at: Date,
    private readonly end = NOW,
  ) {}

  next(minHours = 2, maxHours = 40) {
    const room = this.end.getTime() - this.at.getTime();
    const step = Math.min(between(minHours, maxHours) * HOUR, room * 0.3);
    const raw = new Date(this.at.getTime() + step);
    const snapped = working(raw);
    this.at =
      snapped > this.at && snapped.getTime() < this.end.getTime() - 60_000
        ? snapped
        : raw;
    return this.at;
  }
}

// ---------------------------------------------------------------------------------------------
// Everything is prepared in memory, then written in one transaction.

const rows = {
  correspondents: [] as Prisma.CorrespondentCreateManyInput[],
  contacts: [] as Prisma.CorrespondentContactCreateManyInput[],
  projects: [] as Prisma.ProjectCreateManyInput[],
  projectAccesses: [] as Prisma.ProjectAccessCreateManyInput[],
  contracts: [] as Prisma.ContractCreateManyInput[],
  contractAccesses: [] as Prisma.ContractAccessCreateManyInput[],
  dossiers: [] as Prisma.DossierCreateManyInput[],
  dossierAccesses: [] as Prisma.DossierAccessCreateManyInput[],
  courriers: [] as Courrier[],
  courrierAccesses: [] as Prisma.CourrierAccessCreateManyInput[],
  instructions: [] as Instruction[],
  assignees: [] as Prisma.UserInstructionsCreateManyInput[],
  subscriptions: [] as Prisma.InstructionSubscriptionCreateManyInput[],
  dependencies: [] as Prisma.InstructionDependencyCreateManyInput[],
  livrables: [] as Livrable[],
  documents: [] as Prisma.DocumentCreateManyInput[],
  sheets: [] as Sheet[],
  items: [] as Prisma.AnalysisItemCreateManyInput[],
  criteria: [] as Prisma.AnalysisItemCriterionCreateManyInput[],
  validations: [] as Prisma.ValidationCreateManyInput[],
  notifications: [] as Prisma.NotificationCreateManyInput[],
  recipients: [] as Prisma.UserNotificationCreateManyInput[],
  history: [] as Prisma.StatusHistoryCreateManyInput[],
  logs: [] as Prisma.ActivityLogCreateManyInput[],
  activityDays: [] as Prisma.UserActivityDayCreateManyInput[],
  delegations: [] as Prisma.DelegationCreateManyInput[],
  tickets: [] as Prisma.SupportTicketCreateManyInput[],
  messages: [] as Prisma.SupportMessageCreateManyInput[],
};

type Courrier = Prisma.CourrierCreateManyInput & {
  id: string;
  status: CourrierStatus;
  createdAt: Date;
};
type Instruction = Prisma.InstructionCreateManyInput & {
  id: string;
  status: InstructionStatus;
};
type Livrable = Prisma.LivrableCreateManyInput & {
  id: string;
  status: LivrableStatus;
};
type Sheet = Prisma.AnalysisSheetCreateManyInput & {
  id: string;
  reference: string;
  status: AnalysisSheetStatus;
};
type Dossier = Prisma.DossierCreateManyInput & {
  id: string;
  status: DossierStatus;
  openedAt: Date;
};

let companyId = '';
let userAgents: string[] = [];

/** First status of an item, in its history. */
function born(
  table: { entity: string; field: string },
  row: Status,
  at: Date,
  actorId: string | null,
  event = 'CREATE',
) {
  rows.history.push({
    companyId,
    entity: table.entity,
    entityId: row.id,
    field: table.field,
    fromStatus: null,
    toStatus: row.status,
    event,
    actorId,
    createdAt: at,
  });
}

/** One step of an item, refused when the application's own table refuses it. */
function move<S extends string, E extends string>(
  table: TransitionTable<S, E>,
  row: { id: string; status: S; updatedAt?: Date | string },
  event: E,
  at: Date,
  actorId: string | null,
  { to, reason }: { to?: S; reason?: string } = {},
) {
  const rule = table.resolve(row.status, event);
  if (!rule)
    throw new Error(`${table.entity}: ${event} refused from ${row.status}`);
  const target = table.target(rule, to);
  rows.history.push({
    companyId,
    entity: table.entity,
    entityId: row.id,
    field: table.field,
    fromStatus: row.status,
    toStatus: target,
    event,
    actorId,
    reason: reason ?? null,
    createdAt: at,
  });
  row.status = target;
  row.updatedAt = at;
}
const moveCourrier = (
  row: Courrier,
  event: CourrierEvent,
  at: Date,
  actor: string | null,
  options?: { to?: CourrierStatus; reason?: string },
) => move(courrierStates(row.direction), row, event, at, actor, options);
const moveInstruction = (
  row: Instruction,
  event: InstructionEvent,
  at: Date,
  actor: string | null,
  options?: { to?: InstructionStatus; reason?: string },
) => move(INSTRUCTION_STATES, row, event, at, actor, options);
const moveLivrable = (
  row: Livrable,
  event: LivrableEvent,
  at: Date,
  actor: string,
  reason?: string,
) => move(LIVRABLE_STATES, row, event, at, actor, { reason });
const moveSheet = (
  row: Sheet,
  event: AnalysisSheetEvent,
  at: Date,
  actor: string,
) => move(ANALYSIS_SHEET_STATES, row, event, at, actor);
const moveDossier = (
  row: Dossier,
  event: DossierEvent,
  at: Date,
  actor: string | null,
  reason?: string,
) => move(DOSSIER_STATES, row, event, at, actor, { reason });

function log({ action, type, id, at, actor, metadata }: Log) {
  rows.logs.push({
    createdAt: at,
    companyId,
    userId: actor,
    source: actor ? 'USER' : 'SYSTEM',
    level: 'info',
    action,
    entityType: type,
    entityId: id,
    metadata,
    ip: actor
      ? `10.20.0.${10 + (parseInt(actor.slice(0, 2), 16) % 200)}`
      : null,
    userAgent: actor
      ? userAgents[parseInt(actor.slice(2, 4), 16) % userAgents.length]
      : null,
  });
}

/** Nobody is told about their own action; old ones are mostly read. */
function notify(
  type: string,
  message: string,
  at: Date,
  actor: string | null,
  recipients: (string | null | undefined)[],
  about: {
    courrier?: Courrier;
    instruction?: Instruction;
    dossierId?: string | null;
  },
  params: Record<string, string> = {},
) {
  const to = [...new Set(recipients)].filter(
    (id): id is string => !!id && id !== actor,
  );
  if (to.length === 0) return;
  const { courrier, instruction } = about;
  const id = randomUUID();
  rows.notifications.push({
    id,
    type,
    message,
    canal: 'IN_APP',
    createdAt: at,
    dossierId: about.dossierId ?? null,
    courrierId: courrier?.id ?? null,
    instructionId: instruction?.id ?? null,
    params: {
      ...(courrier
        ? { number: courrier.number, subject: courrier.subject }
        : {}),
      ...(instruction
        ? { title: instruction.title, taskNumber: instruction.number }
        : {}),
      ...params,
    },
  });
  const age = (NOW.getTime() - at.getTime()) / DAY;
  for (const userId of to) {
    const status =
      age > 30 && chance(0.3)
        ? 'ARCHIVED'
        : chance(age > 7 ? 0.93 : 0.4)
          ? 'READ'
          : 'NOT_READ';
    rows.recipients.push({ userId, notificationId: id, status });
  }
}

const MIME = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};
function addDocument(
  name: string,
  by: string,
  at: Date,
  owner: Pick<
    Prisma.DocumentCreateManyInput,
    'courrierId' | 'dossierId' | 'livrableId' | 'contractId'
  >,
  extension: keyof typeof MIME = 'pdf',
) {
  const id = randomUUID();
  rows.documents.push({
    id,
    name,
    originalName: `${name.replace(/[’']/g, ' ').replace(/[\\/]/g, '-')}.${extension}`,
    // « demo/ »: no such file is stored.
    storageKey: `demo/${id}.${extension}`,
    mimeType: MIME[extension],
    sizeBytes: Math.round(between(60_000, 4_500_000)),
    uploadedById: by,
    createdAt: at,
    ...owner,
  });
  return id;
}

const granted = new Set<string>();
function grant(
  list: 'dossier' | 'courrier',
  id: string | null | undefined,
  userIds: (string | null | undefined)[],
  canEdit = false,
) {
  if (!id) return;
  for (const userId of userIds) {
    if (!userId || granted.has(`${id}:${userId}`)) continue;
    granted.add(`${id}:${userId}`);
    if (list === 'dossier')
      rows.dossierAccesses.push({ dossierId: id, userId, canEdit });
    else rows.courrierAccesses.push({ courrierId: id, userId, canEdit });
  }
}

// ---------------------------------------------------------------------------------------------
// The people and what they do in Diffusion

type Team = {
  admin: Person;
  director: Person;
  reception: Person;
  dispatcher: Person;
  adminDispatcher: Person;
  managers: Person[];
  validators: Person[];
  agents: Person[];
  readers: Person[];
};

/** The people teamOf always takes, besides the administrator. */
const TEAM_SIZE = 12;
const isDemoAccount = (person: Person) => /\.local$/i.test(person.email);

/** Online, real people are left alone: the demo accounts, and the responsible as administrator. */
function demoPeople(people: Person[], responsibleId: string | null) {
  const admin = people.find((person) => person.id === responsibleId);
  if (!admin)
    throw new Refusal('The company has no active responsible: nothing written');
  const demo = people.filter(
    (person) => person !== admin && isDemoAccount(person),
  );
  if (demo.length < TEAM_SIZE)
    throw new Refusal(
      `The demo needs at least ${TEAM_SIZE} active demo accounts (email ending in .local) besides the responsible: ${demo.length} found, nothing written`,
    );
  return [admin, ...demo];
}

function teamOf(people: Person[], adminId: string): Team {
  const rest = people.filter((person) => person.id !== adminId);
  const taken = new Set<string>();
  // By job when the company has it, else the next person.
  const take = (...jobs: RegExp[]) => {
    const free = rest.filter((person) => !taken.has(person.id));
    const person =
      jobs
        .map((job) => free.find((candidate) => job.test(candidate.function)))
        .find(Boolean) ?? free[0];
    if (!person)
      throw new Refusal(
        `The company needs at least ${TEAM_SIZE + 1} active people`,
      );
    taken.add(person.id);
    return person;
  };
  return {
    admin: people.find((person) => person.id === adminId)!,
    director: take(/directeur général/i, /directeur|directrice/i),
    reception: take(/assistante? de direction/i, /assistant/i),
    dispatcher: take(/responsable achats/i, /responsable/i),
    adminDispatcher: take(/directeur des opérations/i, /directeur/i),
    managers: [
      take(/conducteur de travaux/i, /chef/i),
      take(/ingénieur/i),
      take(/chef de chantier/i, /chef/i),
    ],
    validators: [take(/contrôleur/i), take(/directeur admin/i, /directeur/i)],
    agents: [
      take(/topographe/i),
      take(/^technicien/i),
      take(/chef d'équipe/i),
      ...rest
        .filter(
          (person) =>
            !taken.has(person.id) &&
            /développeur|logisticien|acheteu|chargé/i.test(person.function),
        )
        .slice(0, 5)
        .map((person) => (taken.add(person.id), person)),
    ],
    readers: rest
      .filter(
        (person) =>
          !taken.has(person.id) && !/chauffeur|caissi/i.test(person.function),
      )
      .slice(0, 5),
  };
}

const READS = ALL_PERMISSIONS.filter((code) => code.endsWith('.read'));
const BUSINESS_READS = [
  P.INCOMING_READ,
  P.OUTGOING_READ,
  P.DOSSIER_READ,
  P.CONTRACT_READ,
  P.CORRESPONDENT_READ,
  P.PROJECT_READ,
  P.ANALYSIS_READ,
  P.INSTRUCTION_READ,
  P.DELIVERABLE_READ,
  P.DELIVERABLE_DOWNLOAD,
];
const DEMO_ROLES = [
  {
    code: 'DIRECTION',
    name: 'Direction générale',
    description: 'Consultation globale, approbation et signature des sortants',
    permissions: [
      ...READS,
      P.EFFECT_READ_ALL,
      P.DASHBOARD_READ_ALL,
      P.DELIVERABLE_DOWNLOAD,
      P.OUTGOING_APPROVE,
      P.OUTGOING_SEND,
      P.INCOMING_CLOSE,
      P.VALIDATION_VERIFY,
      P.VALIDATION_APPROVE,
      P.VALIDATION_REJECT,
      P.VALIDATION_RETURN,
      P.ANALYSIS_APPROVE,
    ],
  },
  {
    code: 'CHEF_PROJET',
    name: 'Chef de projet',
    description:
      'Pilote ses dossiers : instructions, validations, sortants et analyses',
    permissions: [
      ...BUSINESS_READS,
      P.USER_READ,
      P.DOSSIER_CREATE,
      P.DOSSIER_UPDATE,
      P.DOSSIER_CLOSE,
      P.OUTGOING_CREATE,
      P.OUTGOING_UPDATE,
      P.OUTGOING_APPROVE,
      P.OUTGOING_SEND,
      P.INCOMING_CLOSE,
      P.INSTRUCTION_CREATE,
      P.INSTRUCTION_ASSIGN,
      P.INSTRUCTION_REASSIGN,
      P.INSTRUCTION_UPDATE,
      P.INSTRUCTION_ACCEPT,
      P.INSTRUCTION_CANCEL,
      P.INSTRUCTION_CLOSE,
      P.DELIVERABLE_CREATE,
      P.VALIDATION_VERIFY,
      P.VALIDATION_APPROVE,
      P.VALIDATION_REJECT,
      P.VALIDATION_RETURN,
      P.ANALYSIS_CREATE,
      P.ANALYSIS_UPDATE,
      P.ANALYSIS_APPROVE,
      P.ANALYSIS_ARCHIVE,
    ],
  },
  {
    code: 'AGENT_EXECUTION',
    name: 'Agent d’exécution',
    description:
      'Souscrit aux instructions, dépose les livrables et rédige les analyses',
    permissions: [
      ...BUSINESS_READS,
      P.OUTGOING_CREATE,
      P.OUTGOING_UPDATE,
      P.INSTRUCTION_ACCEPT,
      P.INSTRUCTION_REFUSE,
      P.DELIVERABLE_CREATE,
      P.DELIVERABLE_UPDATE,
      P.DELIVERABLE_SUBMIT,
      P.ANALYSIS_CREATE,
      P.ANALYSIS_UPDATE,
    ],
  },
  {
    code: 'VALIDATEUR',
    name: 'Validateur',
    description: 'Donne son avis sur les livrables et les sortants',
    permissions: [
      ...BUSINESS_READS,
      P.VALIDATION_VERIFY,
      P.VALIDATION_APPROVE,
      P.VALIDATION_REJECT,
      P.VALIDATION_RETURN,
      P.OUTGOING_APPROVE,
    ],
  },
  {
    code: 'CONSULTATION',
    name: 'Consultation',
    description: 'Lecture seule',
    permissions: BUSINESS_READS,
  },
];

// ---------------------------------------------------------------------------------------------
// The activity

type Place = {
  project: Prisma.ProjectCreateManyInput & { id: string };
  contractId: string | null;
  dossier: Dossier | null;
  manager: Person;
  start: Date;
  /** Closed and archived places: nothing happens after. */
  end: Date | null;
};
type World = {
  team: Team;
  types: Map<string, string>;
  natures: Map<string, string>;
  canals: { id: string; name: string }[];
  templates: { id: string; label: string }[];
};

const nextTask = cycler(TASKS);
const nextIncoming = cycler(INCOMING_SUBJECTS);
const nextOutgoing = cycler(OUTGOING_SUBJECTS);
const nextRejection = cycler(REJECTIONS);
const nextOpinion = cycler(OPINIONS);
const nextDecline = cycler(DECLINES);

type TaskTarget = Exclude<InstructionStatus, 'ACCEPTEE'>;

function instruction(
  world: World,
  place: Place,
  target: TaskTarget,
  clock: Clock,
  courrier: Courrier | null,
  analysis?: { title: string },
) {
  const { team } = world;
  const task = nextTask();
  const manager = place.manager.id;
  const validateur = !analysis && chance(0.5) ? pick(team.validators).id : null;
  const first = pick(team.agents).id;
  const second = pick(team.agents).id;
  const executants =
    target === 'A_AFFECTER'
      ? []
      : [...new Set(!analysis && chance(0.3) ? [first, second] : [first])];
  const createdAt = clock.next(1, 20);
  const open = !['TERMINEE', 'ANNULEE'].includes(target);
  // Open ones: one in four is late.
  const dueDate = open
    ? addWorkingDays(NOW, chance(0.25) ? 1 : Math.ceil(between(3, 15)))
    : addWorkingDays(createdAt, 12);
  if (open && chance(0.25))
    dueDate.setTime(
      Math.max(createdAt.getTime() + DAY, NOW.getTime() - between(1, 6) * DAY),
    );
  const row: Instruction = {
    id: randomUUID(),
    number: numberOf('T'),
    dossierId: place.dossier?.id ?? null,
    contractId: place.dossier ? null : place.contractId,
    courrierId: courrier?.id ?? null,
    title: analysis?.title ?? task.title,
    description: analysis
      ? 'Analyser les éléments reçus et conclure par un avis.'
      : task.description,
    priority: pick(['URGENT', 'NORMAL', 'NORMAL', 'MEDIUM', 'LOW'] as const),
    dueDate,
    agentDueDate: chance(0.5)
      ? new Date(
          Math.max(createdAt.getTime() + DAY / 2, dueDate.getTime() - DAY),
        )
      : null,
    status: executants.length ? 'AFFECTEE' : 'A_AFFECTER',
    assignedAt: createdAt,
    assignNote: chance(0.3) ? 'Merci de traiter en priorité.' : null,
    refusalReason: null,
    cancellationReason: null,
    closingComment: null,
    closedAt: null,
    createdById: manager,
    createdAt,
    updatedAt: createdAt,
  };
  rows.instructions.push(row);
  born(INSTRUCTION_STATES, row, createdAt, manager);
  log({
    action: 'INSTRUCTION_CREEE',
    type: 'Instruction',
    id: row.id,
    at: createdAt,
    actor: manager,
  });
  const about = {
    instruction: row,
    courrier: courrier ?? undefined,
    dossierId: row.dossierId,
  };
  notify(
    'TASK_ASSIGNED',
    `La tâche « ${row.title} » vous est affectée`,
    createdAt,
    manager,
    [...executants, validateur],
    about,
  );

  const assign = (
    userId: string,
    role: 'EXECUTANT' | 'SUPERVISEUR' | 'VALIDATEUR',
  ) => rows.assignees.push({ userId, instructionId: row.id, role });
  assign(manager, 'SUPERVISEUR');
  if (validateur) assign(validateur, 'VALIDATEUR');
  if (target !== 'NON_SOUSCRITE')
    executants.forEach((id) => assign(id, 'EXECUTANT'));
  const everyone = [manager, validateur, ...executants];
  grant('dossier', row.dossierId, everyone);
  grant('courrier', courrier?.id, everyone);

  const livrables: Livrable[] = (analysis ? [] : task.deliverables).map(
    (title, position) => {
      const livrable: Livrable = {
        id: randomUUID(),
        instructionId: row.id,
        title,
        position,
        status: 'EN_PREPARATION',
        validationStep: 0,
        version: 1,
        isLatest: true,
        parentVersionId: null,
        agentComment: null,
        createdById: manager,
        createdAt,
        updatedAt: createdAt,
      };
      rows.livrables.push(livrable);
      born(LIVRABLE_STATES, livrable, createdAt, manager);
      return livrable;
    },
  );
  const done = { row, livrables, agent: executants[0], manager };
  if (target === 'A_AFFECTER' || target === 'AFFECTEE') return done;

  if (target === 'NON_SOUSCRITE') {
    const motif = nextDecline();
    executants.forEach((userId, index) => {
      const at = clock.next(3, 24);
      rows.subscriptions.push({
        instructionId: row.id,
        userId,
        decision: 'NON_SOUSCRITE',
        motif,
        decidedAt: at,
      });
      if (index === executants.length - 1)
        moveInstruction(row, 'DECLINE', at, userId, {
          to: 'NON_SOUSCRITE',
          reason: motif,
        });
      log({
        action: 'INSTRUCTION_NON_SOUSCRITE',
        type: 'Instruction',
        id: row.id,
        at,
        actor: userId,
        metadata: { userId },
      });
      notify(
        'TASK_NOT_SUBSCRIBED',
        `La tâche « ${row.title} » n’est pas souscrite : ${motif}`,
        at,
        userId,
        [manager],
        about,
        {
          reason: motif,
          actor: world.team.agents.find((a) => a.id === userId)?.name ?? '',
        },
      );
    });
    return done;
  }
  if (target === 'ANNULEE') {
    const at = clock.next(4, 40);
    const reason = 'Demande retirée par le correspondant';
    moveInstruction(row, 'CANCEL', at, manager, { reason });
    row.cancellationReason = reason;
    row.closedAt = at;
    log({
      action: 'INSTRUCTION_ANNULEE',
      type: 'Instruction',
      id: row.id,
      at,
      actor: manager,
      metadata: { reason },
    });
    return done;
  }

  const agent = executants[0];
  const subscribedAt = clock.next(2, 20);
  rows.subscriptions.push({
    instructionId: row.id,
    userId: agent,
    decision: 'SOUSCRITE',
    decidedAt: subscribedAt,
  });
  moveInstruction(row, 'SUBSCRIBE', subscribedAt, agent);
  log({
    action: 'INSTRUCTION_SOUSCRITE',
    type: 'Instruction',
    id: row.id,
    at: subscribedAt,
    actor: agent,
    metadata: { userId: agent },
  });
  notify(
    'TASK_SUBSCRIBED',
    `La tâche « ${row.title} » est souscrite`,
    subscribedAt,
    agent,
    [manager],
    about,
    { actor: world.team.agents.find((a) => a.id === agent)?.name ?? '' },
  );
  if (courrier?.status === 'TRANSMIS') {
    moveCourrier(courrier, 'START_TREATMENT', subscribedAt, agent);
    log({
      action: 'COURRIER_EN_TRAITEMENT',
      type: 'Courrier',
      id: courrier.id,
      at: subscribedAt,
      actor: agent,
      metadata: { instructionId: row.id, userId: agent },
    });
  }
  if (analysis) return done;
  if (target === 'EN_COURS') {
    if (livrables.length > 1) {
      const at = clock.next(4, 30);
      moveLivrable(livrables[0], 'DEPOSIT', at, agent);
      addDocument(
        livrables[0].title,
        agent,
        at,
        { livrableId: livrables[0].id },
        'docx',
      );
    }
    return done;
  }

  const deposit = (list: Livrable[]) => {
    const at = clock.next(8, 60);
    for (const livrable of list) {
      moveLivrable(livrable, 'SUBMIT', at, agent);
      livrable.agentComment = 'Version à relire, les annexes sont jointes.';
      addDocument(
        `${livrable.title} v${livrable.version}`,
        agent,
        at,
        { livrableId: livrable.id },
        /calcul|quantités|planning/i.test(livrable.title) ? 'xlsx' : 'pdf',
      );
    }
    moveInstruction(row, 'DEPOSIT', at, agent);
    log({
      action: 'INSTRUCTION_LIVRABLES_DEPOSES',
      type: 'Instruction',
      id: row.id,
      at,
      actor: agent,
    });
    notify(
      validateur ? 'TASK_LIVRABLES_DEPOSITED' : 'TASK_VALIDATION_PENDING',
      `Des livrables sont déposés sur « ${row.title} »`,
      at,
      agent,
      [validateur ?? manager],
      about,
      { count: String(list.length) },
    );
  };
  const giveOpinion = (list: Livrable[]) => {
    if (!validateur) return;
    const at = clock.next(3, 24);
    for (const livrable of list) {
      livrable.validationStep = 1;
      rows.validations.push({
        instructionId: row.id,
        livrableId: livrable.id,
        validatorId: validateur,
        decision: 'AVIS',
        comment: nextOpinion(),
        cycle: 1,
        decidedAt: at,
      });
    }
    log({
      action: 'INSTRUCTION_AVIS_DONNE',
      type: 'Instruction',
      id: row.id,
      at,
      actor: validateur,
    });
    notify(
      'TASK_VALIDATION_PENDING',
      `Des livrables de « ${row.title} » attendent votre décision`,
      at,
      validateur,
      [manager],
      about,
      { count: String(list.length) },
    );
  };

  deposit(livrables);
  if (target === 'EN_ATTENTE_VALIDATION') {
    if (chance(0.5)) giveOpinion(livrables);
    return done;
  }
  giveOpinion(livrables);

  let current = livrables;
  if (target === 'A_CORRIGER' || chance(0.3)) {
    // The first one comes back, the others are validated.
    const at = clock.next(3, 30);
    const motif = nextRejection();
    const [rejected, ...others] = current;
    moveLivrable(rejected, 'REJECT', at, manager, motif);
    rows.validations.push({
      instructionId: row.id,
      livrableId: rejected.id,
      validatorId: manager,
      decision: 'CORRECTIONS_DEMANDEES',
      motif,
      cycle: 1,
      decidedAt: at,
    });
    for (const livrable of others) {
      moveLivrable(livrable, 'APPROVE', at, manager);
      rows.validations.push({
        instructionId: row.id,
        livrableId: livrable.id,
        validatorId: manager,
        decision: 'VALIDE',
        cycle: 1,
        decidedAt: at,
      });
    }
    row.refusalReason = `${rejected.title} : ${motif}`;
    moveInstruction(row, 'REQUEST_CORRECTIONS', at, manager, {
      to: 'A_CORRIGER',
      reason: row.refusalReason,
    });
    log({
      action: 'INSTRUCTION_CORRECTION_DEMANDEE',
      type: 'Instruction',
      id: row.id,
      at,
      actor: manager,
      metadata: { livrableIds: [rejected.id] },
    });
    notify(
      'TASK_CORRECTIONS_REQUESTED',
      `Des corrections sont demandées sur « ${row.title} »`,
      at,
      manager,
      [...executants, validateur],
      about,
      { reason: motif },
    );
    if (target === 'A_CORRIGER') return done;

    const againAt = clock.next(6, 40);
    rejected.isLatest = false;
    const next: Livrable = {
      ...rejected,
      id: randomUUID(),
      status: 'EN_PREPARATION',
      version: 2,
      validationStep: 0,
      isLatest: true,
      parentVersionId: rejected.id,
      createdById: agent,
      createdAt: againAt,
      updatedAt: againAt,
    };
    rows.livrables.push(next);
    born(LIVRABLE_STATES, next, againAt, agent, 'NEW_VERSION');
    current = [next];
    deposit(current);
    giveOpinion(current);
  }
  const at = clock.next(3, 30);
  for (const livrable of current) {
    moveLivrable(livrable, 'APPROVE', at, manager);
    rows.validations.push({
      instructionId: row.id,
      livrableId: livrable.id,
      validatorId: manager,
      decision: 'VALIDE',
      cycle: 1,
      decidedAt: at,
    });
  }
  moveInstruction(row, 'APPROVE_LIVRABLES', at, manager, { to: 'TERMINEE' });
  row.closedAt = at;
  log({
    action: 'INSTRUCTION_LIVRABLE_VALIDE',
    type: 'Instruction',
    id: row.id,
    at,
    actor: manager,
  });
  notify(
    'TASK_COMPLETED',
    `Tous les livrables de la tâche « ${row.title} » sont validés : la tâche est terminée`,
    at,
    manager,
    [...executants, validateur],
    about,
  );
  return done;
}

const refsOf = (place: Place) => ({
  projectId: place.project.id,
  contractId: place.contractId,
  dossierId: place.dossier?.id ?? null,
});

function incoming(
  world: World,
  place: Place,
  target: CourrierStatus,
  clock: Clock,
  options: { type?: string; subject?: string; parentId?: string } = {},
) {
  const { team, types, natures, canals } = world;
  const spec = nextIncoming();
  const type = options.type ?? spec.type;
  const subject = options.subject ?? spec.subject;
  const receivedAt = clock.at;
  const reception = team.reception.id;
  const physical = [
    'Matière / spécimen',
    'Support numérique',
    'Dossier complet',
  ].includes(type);
  const row: Courrier = {
    id: randomUUID(),
    number: numberOf('M'),
    direction: 'ENTRANT',
    correspondentId: pick(rows.correspondents).id!,
    natureId: natures.get(spec.nature),
    canalId: pick(canals).id,
    typeId: types.get(type),
    parentId: options.parentId ?? null,
    subject,
    reference: `${pick(['DT', 'SG', 'DG', 'BE'])}/${receivedAt.getUTCFullYear()}/${Math.floor(between(100, 999))}`,
    status: 'RECU',
    copies: physical ? null : pick([1, 1, 2, 3]),
    receivedAt,
    dueDate: addWorkingDays(receivedAt, 10),
    quantity: physical ? Math.ceil(between(1, 9)) : null,
    physicalDescription: physical
      ? 'Lot étiqueté et numéroté, bordereau joint'
      : null,
    conditionOnReceipt: physical
      ? pick(['Bon état', 'Emballage légèrement abîmé'])
      : null,
    packaging: physical
      ? pick(['Caisse bois', 'Carton scellé', 'Enveloppe bulle'])
      : null,
    storageLocation: physical
      ? pick(['Armoire B2', 'Laboratoire – étagère 4', 'Archives – rayon 12'])
      : null,
    returnExpected: physical && chance(0.4),
    dischargeRequested: chance(0.25),
    createdById: reception,
    createdAt: receivedAt,
    updatedAt: receivedAt,
  };
  if (row.dischargeRequested) {
    row.dischargedAt = receivedAt;
    row.dischargedById = reception;
    row.dischargedStamp = true;
  }
  rows.courriers.push(row);
  born(courrierStates('ENTRANT'), row, receivedAt, reception);
  log({
    action: 'COURRIER_ENREGISTRE',
    type: 'Courrier',
    id: row.id,
    at: receivedAt,
    actor: reception,
  });
  if (!physical)
    addDocument(subject, reception, receivedAt, { courrierId: row.id });
  if (type === 'Document' || type === 'Dossier complet')
    addDocument(
      `${subject} – annexe technique`,
      reception,
      receivedAt,
      { courrierId: row.id },
      'xlsx',
    );
  const about = { courrier: row, dossierId: null };
  notify(
    'COURRIER_REGISTERED',
    `L’effet entrant « ${subject} » vient d’être enregistré.`,
    receivedAt,
    reception,
    [team.dispatcher.id, team.adminDispatcher.id, team.admin.id],
    about,
  );
  if (target === 'RECU') return row;
  if (target === 'ANNULE') {
    const at = clock.next(2, 20);
    row.cancellationReason = 'Enregistré deux fois';
    row.cancelledAt = at;
    moveCourrier(row, 'CANCEL', at, reception, {
      reason: row.cancellationReason,
    });
    log({
      action: 'COURRIER_ANNULE',
      type: 'Courrier',
      id: row.id,
      at,
      actor: reception,
    });
    return row;
  }

  // Proposed by the reception (then validated), or dispatched directly.
  const at = clock.next(1, 10);
  const place2 = refsOf(place);
  const owner = place.manager.id;
  let transmitter = team.dispatcher.id;
  if (target === 'EN_ATTENTE_TRANSMISSION' || chance(0.35)) {
    moveCourrier(row, 'PROPOSE_DISPATCH', at, reception);
    Object.assign(row, {
      proposedProjectId: place2.projectId,
      proposedContractId: place2.contractId,
      proposedDossierId: place2.dossierId,
      proposedById: reception,
      proposedAt: at,
    });
    log({
      action: 'COURRIER_DISPATCH_PROPOSE',
      type: 'Courrier',
      id: row.id,
      at,
      actor: reception,
      metadata: { projectId: place2.projectId },
    });
    notify(
      'COURRIER_DISPATCH_PROPOSED',
      `Une proposition de dispatch pour « ${subject} » est en attente de validation.`,
      at,
      reception,
      [team.dispatcher.id, team.adminDispatcher.id, team.admin.id],
      about,
    );
    if (target === 'EN_ATTENTE_TRANSMISSION') return row;
    transmitter = team.adminDispatcher.id;
    const validatedAt = clock.next(1, 10);
    moveCourrier(row, 'VALIDATE_DISPATCH', validatedAt, transmitter);
    rows.validations.push({
      courrierId: row.id,
      validatorId: transmitter,
      decision: 'VALIDE',
      motif: 'Validation du dispatching',
      decidedAt: validatedAt,
    });
    log({
      action: 'COURRIER_DISPATCH_VALIDE',
      type: 'Courrier',
      id: row.id,
      at: validatedAt,
      actor: transmitter,
    });
    notify(
      'COURRIER_DISPATCH_VALIDATED',
      `Le dispatching proposé pour « ${subject} » est validé.`,
      validatedAt,
      transmitter,
      [reception],
      about,
    );
  } else {
    moveCourrier(row, 'DISPATCH', at, transmitter);
    row.proposedById = transmitter;
    row.proposedAt = at;
    log({
      action: 'COURRIER_DISPATCHE',
      type: 'Courrier',
      id: row.id,
      at,
      actor: transmitter,
      metadata: { projectId: place2.projectId },
    });
  }
  Object.assign(row, place2, {
    proposedProjectId: null,
    proposedContractId: null,
    proposedDossierId: null,
    transmittedAt: clock.at,
    transmittedById: transmitter,
    dispatchValidatedById: transmitter,
    dispatchValidatedAt: clock.at,
    ownerId: owner,
  });
  notify(
    'COURRIER_TRANSMITTED',
    `« ${subject} » vous est transmis.`,
    clock.at,
    transmitter,
    [owner],
    about,
  );
  grant('courrier', row.id, [owner], true);
  if (target === 'TRANSMIS' && chance(0.5)) return row;

  const supervisedAt = clock.next(1, 10);
  const supervisor = pick(team.managers).id;
  row.supervisorId = supervisor;
  row.supervisorDueDate = row.dueDate;
  row.supervisorNote = chance(0.4)
    ? 'Réponse attendue avant la prochaine réunion de chantier.'
    : null;
  grant('courrier', row.id, [supervisor], true);
  log({
    action: 'COURRIER_SUPERVISEUR_AFFECTE',
    type: 'Courrier',
    id: row.id,
    at: supervisedAt,
    actor: owner,
    metadata: { supervisorId: supervisor },
  });
  notify(
    'COURRIER_SUPERVISOR_ASSIGNED',
    `Vous êtes désigné superviseur de « ${subject} »`,
    supervisedAt,
    owner,
    [supervisor],
    about,
  );
  return row;
}

/** What follows a transmitted entrant: its instructions, then its end. */
function treat(
  world: World,
  place: Place,
  row: Courrier,
  target: CourrierStatus,
  clock: Clock,
) {
  const { team } = world;
  const manager = place.manager.id;
  if (row.status !== 'TRANSMIS' || target === 'TRANSMIS') {
    if (row.status === 'TRANSMIS' && chance(0.6))
      instruction(
        world,
        place,
        pick(['AFFECTEE', 'A_AFFECTER', 'NON_SOUSCRITE'] as const),
        clock,
        row,
      );
    return;
  }
  const ending = target !== 'EN_TRAITEMENT';
  const { agent } = instruction(
    world,
    place,
    ending
      ? 'TERMINEE'
      : pick([
          'EN_COURS',
          'EN_COURS',
          'EN_ATTENTE_VALIDATION',
          'A_CORRIGER',
          'TERMINEE',
        ] as const),
    clock,
    row,
  );
  if (!ending) {
    if (chance(0.35)) instruction(world, place, 'AFFECTEE', clock, row);
    return;
  }
  if (['EN_ATTENTE_VALIDATION', 'A_CORRIGER', 'VALIDE'].includes(target)) {
    const at = clock.next(2, 20);
    moveCourrier(row, 'SUBMIT_FOR_VALIDATION', at, agent);
    row.submittedAt = at;
    log({
      action: 'COURRIER_EN_ATTENTE_VALIDATION',
      type: 'Courrier',
      id: row.id,
      at,
      actor: agent,
    });
    notify(
      'COURRIER_VALIDATION_PENDING',
      `« ${row.subject} » attend votre validation.`,
      at,
      agent,
      [manager],
      { courrier: row },
    );
    if (target !== 'EN_ATTENTE_VALIDATION')
      decide(row, target === 'VALIDE', clock, manager);
    return;
  }
  const at = clock.next(4, 40);
  moveCourrier(row, 'CLOSE', at, manager, {
    reason: 'Traité, réponse envoyée.',
  });
  row.closedAt = at;
  row.closingNote = 'Traité, réponse envoyée.';
  log({
    action: 'COURRIER_CLOTURE',
    type: 'Courrier',
    id: row.id,
    at,
    actor: manager,
  });
  if (target === 'ARCHIVE') archive(row, clock, team.admin.id);
}

function decide(
  row: Courrier,
  approved: boolean,
  clock: Clock,
  validator: string,
) {
  const at = clock.next(3, 30);
  const motif = approved ? undefined : nextRejection();
  moveCourrier(
    row,
    approved ? 'VALIDATE' : 'REQUEST_CORRECTIONS',
    at,
    validator,
    { reason: motif },
  );
  if (approved) {
    row.approvedAt = at;
    row.approvedById = validator;
  }
  rows.validations.push({
    courrierId: row.id,
    validatorId: validator,
    decision: approved ? 'VALIDE' : 'CORRECTIONS_DEMANDEES',
    motif,
    decidedAt: at,
  });
  log({
    action: approved ? 'COURRIER_VALIDE' : 'COURRIER_CORRECTIONS_DEMANDEES',
    type: 'Courrier',
    id: row.id,
    at,
    actor: validator,
    metadata: motif ? { motif } : undefined,
  });
  notify(
    approved ? 'COURRIER_VALIDATED' : 'COURRIER_CORRECTIONS_REQUESTED',
    approved
      ? `« ${row.subject} » est validé.`
      : `« ${row.subject} » doit être corrigé : ${motif}`,
    at,
    validator,
    [row.createdById, row.ownerId],
    { courrier: row },
    motif ? { reason: motif } : {},
  );
}

function archive(row: Courrier, clock: Clock, by: string) {
  const at = clock.next(10, 60);
  row.archivedFromStatus = row.status;
  moveCourrier(row, 'ARCHIVE', at, by, { reason: 'Affaire terminée' });
  row.archivedAt = at;
  row.archiveReason = 'Affaire terminée';
  log({
    action: 'COURRIER_ARCHIVE',
    type: 'Courrier',
    id: row.id,
    at,
    actor: by,
  });
}

function outgoing(
  world: World,
  place: Place,
  target: CourrierStatus,
  clock: Clock,
  respondsTo: Courrier | null,
) {
  const { team, types, natures, canals } = world;
  const author = pick(team.agents).id;
  // Approved by the responsible of its dossier or contract, signed by the director.
  const validator = place.manager.id;
  const signatory = team.director.id;
  const subject = nextOutgoing();
  const createdAt = clock.at;
  const correspondent =
    rows.correspondents.find((c) => c.id === respondsTo?.correspondentId) ??
    pick(rows.correspondents);
  const row: Courrier = {
    id: randomUUID(),
    number: numberOf('M'),
    direction: 'SORTANT',
    ...refsOf(place),
    correspondentId: correspondent.id,
    natureId: natures.get(pick(['Rapport', 'Réponse administrative'])),
    typeId: types.get(chance(0.8) ? 'Courrier' : 'Document'),
    subject,
    body: `Madame, Monsieur,\n\nDans le cadre du projet « ${place.project.name} », nous vous prions de trouver ci-après notre position concernant l’objet cité.\n\nNous restons à votre disposition pour toute précision.\n\nVeuillez agréer nos salutations distinguées.`,
    status: 'BROUILLON',
    copies: pick([1, 2]),
    respondsToId: respondsTo?.id ?? null,
    ownerId: place.manager.id,
    dueDate: addWorkingDays(createdAt, 15),
    createdById: author,
    createdAt,
    updatedAt: createdAt,
  };
  rows.courriers.push(row);
  grant('courrier', row.id, [author, validator, signatory], true);
  born(courrierStates('SORTANT'), row, createdAt, author);
  log({
    action: 'COURRIER_BROUILLON_CREE',
    type: 'Courrier',
    id: row.id,
    at: createdAt,
    actor: author,
  });
  if (target === 'BROUILLON') return;
  if (target === 'ANNULE') {
    const at = clock.next(4, 30);
    row.cancelledAt = at;
    row.cancellationReason = 'Remplacé par un autre envoi';
    moveCourrier(row, 'CANCEL', at, author, { reason: row.cancellationReason });
    log({
      action: 'COURRIER_ANNULE',
      type: 'Courrier',
      id: row.id,
      at,
      actor: author,
    });
    return;
  }
  const submit = () => {
    const at = clock.next(2, 24);
    moveCourrier(row, 'SUBMIT_FOR_VALIDATION', at, author);
    // The first submission, which gives the reference (numberSortants).
    firstSubmission.set(row.id, firstSubmission.get(row.id) ?? at);
    row.submittedAt = at;
    log({
      action: 'COURRIER_EN_ATTENTE_VALIDATION',
      type: 'Courrier',
      id: row.id,
      at,
      actor: author,
    });
    notify(
      'COURRIER_VALIDATION_PENDING',
      `« ${subject} » attend votre validation.`,
      at,
      author,
      [validator],
      { courrier: row },
    );
  };
  submit();
  if (target === 'EN_ATTENTE_VALIDATION') return;
  if (target === 'A_CORRIGER' || chance(0.2)) {
    decide(row, false, clock, validator);
    if (target === 'A_CORRIGER') return;
    submit();
  }
  decide(row, true, clock, validator);
  if (target === 'VALIDE') return;

  const sender = team.reception.id;
  const signedAt = clock.next(2, 20);
  moveCourrier(row, 'SIGN', signedAt, signatory);
  row.signedAt = signedAt;
  row.signedById = signatory;
  row.signedDocumentId = addDocument('Effet signé', signatory, signedAt, {
    courrierId: row.id,
  });
  log({
    action: 'COURRIER_SIGNE',
    type: 'Courrier',
    id: row.id,
    at: signedAt,
    actor: signatory,
    metadata: { signatoryId: signatory },
  });
  notify(
    'COURRIER_SIGNED',
    `« ${subject} » est signé : à transmettre.`,
    signedAt,
    signatory,
    [author, validator],
    { courrier: row },
  );
  if (target === 'SIGNE') return;

  const sentAt = clock.next(2, 24);
  const canal = pick(canals);
  moveCourrier(row, 'SEND', sentAt, place.manager.id);
  Object.assign(row, {
    canalId: canal.id,
    transmissionMode: canal.name,
    transmissionRecipient: correspondent.mainContact,
    transmittedAt: sentAt,
    transmittedById: place.manager.id,
    sentAt,
    dischargeDueDate: addWorkingDays(sentAt, 8),
  });
  notify(
    'COURRIER_SENT',
    `« ${subject} » est transmis : décharge attendue.`,
    sentAt,
    place.manager.id,
    [author],
    { courrier: row },
  );
  if (target === 'ENVOYE') return;

  const dischargedAt = clock.next(10, 70);
  moveCourrier(row, 'DISCHARGE', dischargedAt, sender);
  Object.assign(row, {
    dischargedAt,
    dischargedById: sender,
    dischargedStamp: true,
    dischargeReceivedBy: correspondent.mainContact,
    dischargeDocumentId: addDocument(
      'Bordereau déchargé',
      sender,
      dischargedAt,
      { courrierId: row.id },
    ),
  });
  log({
    action: 'COURRIER_DECHARGE',
    type: 'Courrier',
    id: row.id,
    at: dischargedAt,
    actor: sender,
    metadata: { receivedBy: correspondent.mainContact ?? '' },
  });
  if (target === 'ARCHIVE') archive(row, clock, team.admin.id);
}
const firstSubmission = new Map<string, Date>();

type SheetTarget =
  'DRAFT' | 'SUBMITTED' | 'ACCEPTED' | 'SIGNED' | 'RETURNED' | 'ARCHIVED';

function analysis(
  world: World,
  place: Place,
  target: SheetTarget,
  clock: Clock,
  rank: number,
) {
  const { team, templates } = world;
  const courrier = incoming(world, place, 'EN_TRAITEMENT', clock, {
    type: rank % 3 === 0 ? 'Matière / spécimen' : 'Document',
  });
  const {
    row: task,
    agent,
    manager,
  } = instruction(world, place, 'EN_COURS', clock, courrier, {
    title: `Analyse de l’effet ${courrier.number}`,
  });
  const author = team.agents.find((person) => person.id === agent)!;
  const decider = place.manager;
  const favourable = target !== 'RETURNED';
  const documents = rows.documents.filter((d) => d.courrierId === courrier.id);

  const open = (previous: Sheet | null, judged: boolean) => {
    const at = clock.next(1, 12);
    const livrable: Livrable = {
      id: randomUUID(),
      instructionId: task.id,
      title: `Fiche d'analyse — ${courrier.number}`,
      position: 0,
      status: 'EN_PREPARATION',
      version: previous ? 2 : 1,
      parentVersionId: previous?.livrableId ?? null,
      createdById: agent,
      createdAt: at,
      updatedAt: at,
    };
    rows.livrables.push(livrable);
    born(
      LIVRABLE_STATES,
      livrable,
      at,
      agent,
      previous ? 'NEW_VERSION' : 'CREATE',
    );
    const sheet: Sheet = {
      id: randomUUID(),
      reference: numberOf('FA'),
      livrableId: livrable.id,
      courrierId: courrier.id,
      dossierId: courrier.dossierId,
      contractId: courrier.contractId,
      projectId: place.project.id,
      parentSheetId: previous?.id ?? null,
      version: previous ? '2.0' : '1.0',
      versionMotif: previous ? 'Reprise après avis défavorable' : null,
      status: 'BROUILLON',
      authorId: agent,
      authorFunction: author.function,
      validatorId: decider.id,
      validatorFunction: decider.function,
      title: courrier.subject,
      refBL: `BL-${Math.floor(between(1000, 9999))}`,
      lieuUsage: pick([
        'Ouvrage principal',
        'Culée C1',
        'Bassin n° 2',
        'Tronçon PK 3+200',
      ]),
      remise: courrier.receivedAt,
      norme: ANALYSIS_ITEMS[rank % ANALYSIS_ITEMS.length][1],
      docsReferences: ['CCTP', 'Plans EXE indice B'],
      mode: place.project.mode,
      projectReference: place.project.reference,
      owner: rows.correspondents.find(
        (c) => c.id === place.project.maitreOuvrageId,
      )?.name,
      comments: judged
        ? 'Analyse faite sur pièces et contrôle contradictoire.'
        : null,
      createdAt: at,
      updatedAt: at,
    };
    rows.sheets.push(sheet);
    born(
      ANALYSIS_SHEET_STATES,
      sheet,
      at,
      agent,
      previous ? 'NEW_VERSION' : 'CREATE',
    );
    log({
      action: previous
        ? 'analysis-sheet.new-version'
        : 'analysis-sheet.created',
      type: 'analysis-sheet',
      id: sheet.id,
      at,
      actor: agent,
    });
    const items = [0, 1, 2].map((offset) => {
      const [label, norms] =
        ANALYSIS_ITEMS[(rank + offset) % ANALYSIS_ITEMS.length];
      const criteria = templates.map((template, index) => ({
        ...template,
        opinion: !judged
          ? AnalysisOpinion.NA
          : !favourable && offset === 0 && index === 0
            ? AnalysisOpinion.AD
            : index === 1 && offset === 1
              ? AnalysisOpinion.AFR
              : AnalysisOpinion.AF,
      }));
      const suggestedOpinion = suggestItemOpinion(criteria);
      const id = randomUUID();
      rows.items.push({
        id,
        sheetId: sheet.id,
        documentId: documents[offset]?.id ?? null,
        label,
        norms,
        description: 'Élément contrôlé sur les pièces remises.',
        observation: judged
          ? suggestedOpinion === 'AD'
            ? 'Non conforme : à refaire.'
            : 'Conforme aux exigences.'
          : null,
        suggestedOpinion,
        opinion: suggestedOpinion,
        order: offset + 1,
      });
      criteria.forEach((criterion, index) =>
        rows.criteria.push({
          itemId: id,
          templateId: criterion.id,
          label: criterion.label,
          opinion: criterion.opinion,
          order: index + 1,
        }),
      );
      return { opinion: suggestedOpinion, suggestedOpinion };
    });
    sheet.suggestedOpinion = suggestSheetOpinion(items);
    return { sheet, livrable };
  };

  const { sheet, livrable } = open(null, target !== 'DRAFT');
  if (target === 'DRAFT') return;
  const about = { instruction: task, courrier, dossierId: courrier.dossierId };
  const submittedAt = clock.next(6, 40);
  moveLivrable(livrable, 'SUBMIT', submittedAt, agent);
  moveInstruction(task, 'SUBMIT_ANALYSIS', submittedAt, agent);
  moveSheet(sheet, 'SUBMIT', submittedAt, agent);
  log({
    action: 'analysis-sheet.submitted',
    type: 'analysis-sheet',
    id: sheet.id,
    at: submittedAt,
    actor: agent,
  });
  notify(
    'ANALYSIS_SUBMITTED',
    `La fiche ${sheet.reference} attend votre décision`,
    submittedAt,
    agent,
    [manager],
    about,
    { reference: sheet.reference },
  );
  if (target === 'SUBMITTED') return;

  const decidedAt = clock.next(4, 30);
  const motif = favourable
    ? undefined
    : `Fiche ${sheet.reference} rejetée (avis AD)`;
  sheet.overallOpinion = sheet.suggestedOpinion;
  sheet.decidedById = decider.id;
  sheet.decidedAt = decidedAt;
  rows.validations.push({
    analysisSheetId: sheet.id,
    validatorId: decider.id,
    decision: favourable ? 'VALIDE' : 'REJETE',
    decidedAt,
  });
  moveLivrable(
    livrable,
    favourable ? 'APPROVE' : 'REJECT',
    decidedAt,
    decider.id,
    motif,
  );
  moveInstruction(task, 'DECIDE_ANALYSIS', decidedAt, decider.id, {
    to: favourable ? 'TERMINEE' : 'A_CORRIGER',
    reason: motif,
  });
  log({
    action: 'analysis-sheet.decided',
    type: 'analysis-sheet',
    id: sheet.id,
    at: decidedAt,
    actor: decider.id,
  });
  notify(
    favourable ? 'ANALYSIS_ACCEPTED' : 'ANALYSIS_REJECTED',
    `La fiche ${sheet.reference} est ${favourable ? 'acceptée' : 'renvoyée'}`,
    decidedAt,
    decider.id,
    [agent],
    about,
    { reference: sheet.reference, opinion: String(sheet.overallOpinion) },
  );
  if (!favourable) {
    task.refusalReason = motif;
    livrable.isLatest = false;
    open(sheet, false);
    return;
  }
  task.closedAt = decidedAt;
  if (target === 'ACCEPTED') return;
  const signedAt = clock.next(3, 24);
  moveSheet(sheet, 'SIGN', signedAt, decider.id);
  sheet.signedAt = signedAt;
  sheet.signatoryName = decider.name;
  sheet.signedDocumentId = addDocument(
    `Fiche ${sheet.reference} signée`,
    decider.id,
    signedAt,
    { courrierId: courrier.id },
  );
  log({
    action: 'analysis-sheet.signed',
    type: 'analysis-sheet',
    id: sheet.id,
    at: signedAt,
    actor: decider.id,
  });
  if (target === 'SIGNED') return;
  const archivedAt = clock.next(10, 40);
  moveSheet(sheet, 'ARCHIVE', archivedAt, team.admin.id);
  Object.assign(sheet, {
    archivedAt,
    archiveReason: 'Ouvrage réceptionné',
    archivedFromStatus: 'SIGNEE',
  });
  log({
    action: 'analysis-sheet.archived',
    type: 'analysis-sheet',
    id: sheet.id,
    at: archivedAt,
    actor: team.admin.id,
  });
}

// ---------------------------------------------------------------------------------------------
// Projects, contracts, dossiers

function correspondents(typeIds: Map<string, string>, by: string) {
  CORRESPONDENTS.forEach(([name, type, city, position], index) => {
    const id = randomUUID();
    const contact = CONTACT_NAMES[index];
    const at = daysAgo(120 - index);
    rows.correspondents.push({
      id,
      code: numberOf('CP'),
      name,
      typeId: typeIds.get(type),
      companyId,
      city,
      country: 'Cameroun',
      address: `BP ${1200 + index * 137}, ${city}`,
      email: `contact${index + 1}@exemple.invalid`,
      phone: `+237 600 00 00 ${String(index + 10)}`,
      mainContact: contact,
      status: index === 8 ? 'INACTIVE' : 'ACTIVE',
      createdAt: at,
      updatedAt: at,
    });
    rows.contacts.push({
      correspondentId: id,
      name: contact,
      position,
      email: `contact${index + 1}@exemple.invalid`,
      phone: `+237 600 00 00 ${String(index + 10)}`,
      createdAt: at,
      updatedAt: at,
    });
    log({
      action: 'correspondent.created',
      type: 'correspondent',
      id,
      at,
      actor: by,
    });
  });
}

type Refs = { dossierTypes: Map<string, string>; categoryIds: string[] };

function dossierOf(
  spec: DossierSpec,
  place: Omit<Place, 'dossier' | 'end'>,
  refs: Refs,
  team: Team,
): Place {
  const settled = spec.target === 'CLOSED' || spec.target === 'ARCHIVED';
  const openedAt = working(
    new Date(place.start.getTime() + between(1, 8) * DAY),
  );
  const row: Dossier = {
    id: randomUUID(),
    number: numberOf('D'),
    title: spec.title,
    description: `Pièces, échanges et instructions relatifs à : ${spec.title.toLowerCase()}.`,
    categoryId: pick(refs.categoryIds),
    typeId: refs.dossierTypes.get(spec.type),
    projectId: place.project.id,
    contractId: place.contractId,
    companyId,
    responsibleId: place.manager.id,
    priority: spec.priority ?? 'NORMAL',
    confidentiality: spec.restricted ? 'RESTRICTED' : 'PUBLIC',
    status: 'OPEN',
    progress: 0,
    keywords: spec.keywords,
    openedAt,
    dueDate: settled
      ? daysAgo(22)
      : spec.target === 'LATE'
        ? daysAgo(6)
        : new Date(NOW.getTime() + between(12, 70) * DAY),
    createdById: place.manager.id,
    createdAt: openedAt,
    updatedAt: openedAt,
  };
  rows.dossiers.push(row);
  born(DOSSIER_STATES, row, openedAt, place.manager.id);
  log({
    action: 'dossier.created',
    type: 'dossier',
    id: row.id,
    at: openedAt,
    actor: place.manager.id,
  });
  addDocument(
    'Note de cadrage',
    place.manager.id,
    openedAt,
    { dossierId: row.id },
    'docx',
  );
  grant('dossier', row.id, [place.manager.id], true);
  if (spec.restricted)
    grant('dossier', row.id, [team.admin.id, team.director.id], true);
  return {
    ...place,
    dossier: row,
    start: openedAt,
    end: settled ? daysAgo(26) : null,
  };
}

/** Who may open a project and its contracts: everyone who works on it or dispatches to it. */
const membersOf = (manager: Person, team: Team) => [
  ...new Set([
    manager,
    team.admin,
    team.director,
    team.reception,
    team.dispatcher,
    team.adminDispatcher,
    ...team.validators,
    ...team.agents.slice(0, 5),
  ]),
];

function projectOf(
  spec: ProjectSpec,
  index: number,
  manager: Person,
  refs: Refs,
  team: Team,
): Place[] {
  const start = daysAgo(98 - index * 2);
  const over = spec.status === 'CLOSED' || spec.status === 'ARCHIVED';
  const project = {
    id: randomUUID(),
    name: spec.name,
    reference: spec.reference,
    description: `${spec.mode} – ${spec.name}`,
    budget: spec.budget,
    statusReason: spec.statusReason ?? null,
    mode: spec.mode,
    maitreOuvrageId: rows.correspondents[spec.owner].id,
    responsibleId: manager.id,
    companyId,
    contentType: spec.contentType,
    status: spec.status,
    startDate: start,
    endDate: over
      ? daysAgo(15)
      : new Date(NOW.getTime() + (90 + index * 30) * DAY),
    closedAt: over ? daysAgo(14) : null,
    archivedAt: spec.status === 'ARCHIVED' ? daysAgo(9) : null,
    archiveReason: spec.status === 'ARCHIVED' ? spec.statusReason : null,
    createdAt: start,
    updatedAt: start,
  };
  rows.projects.push(project);
  const table = { entity: 'Project', field: 'status' };
  born(table, { id: project.id, status: 'ACTIVE' }, start, null, 'CORE_CREATE');
  const step = (from: string, to: string, at: Date) =>
    rows.history.push({
      companyId,
      ...table,
      entityId: project.id,
      fromStatus: from,
      toStatus: to,
      event: 'CORE_SYNC',
      reason: 'CREAPP',
      createdAt: at,
    });
  if (spec.status === 'SUSPENDED') step('ACTIVE', 'SUSPENDED', daysAgo(5));
  if (over) step('ACTIVE', 'CLOSED', project.closedAt!);
  if (spec.status === 'ARCHIVED')
    step('CLOSED', 'ARCHIVED', project.archivedAt!);
  for (const person of membersOf(manager, team))
    rows.projectAccesses.push({ projectId: project.id, userId: person.id });

  const base = { project, manager, start };
  const places = (spec.dossiers ?? []).map((dossier) =>
    dossierOf(dossier, { ...base, contractId: null }, refs, team),
  );
  for (const contract of spec.contracts ?? []) {
    const id = randomUUID();
    const signedAt = working(new Date(start.getTime() + 2 * DAY));
    const archivedAt = spec.status === 'ARCHIVED' ? project.archivedAt : null;
    const number = numberOf('CT');
    rows.contracts.push({
      id,
      number,
      title: contract.title,
      reference: `${spec.reference}/${contract.type}/${String(rows.contracts.length + 1).padStart(2, '0')}`,
      description: `Contrat ${contract.title.toLowerCase()}`,
      projectId: project.id,
      status: archivedAt ? 'ARCHIVED' : 'ACTIVE',
      type: contract.type,
      amount: contract.amount,
      signedAt,
      tenderReference: `AONO-${26 + index}/2026`,
      clientId: rows.correspondents[contract.client].id,
      responsibleId: manager.id,
      startDate: signedAt,
      endDate: project.endDate,
      archivedAt,
      archiveReason: archivedAt ? spec.statusReason : null,
      createdAt: signedAt,
      updatedAt: archivedAt ?? signedAt,
    });
    born(
      { entity: 'Contract', field: 'status' },
      { id, status: 'ACTIVE' },
      signedAt,
      manager.id,
    );
    if (archivedAt)
      rows.history.push({
        companyId,
        entity: 'Contract',
        entityId: id,
        field: 'status',
        fromStatus: 'ACTIVE',
        toStatus: 'ARCHIVED',
        event: 'ARCHIVE_BY_PROJECT',
        createdAt: archivedAt,
      });
    log({
      action: 'contract.created',
      type: 'contract',
      id,
      at: signedAt,
      actor: manager.id,
    });
    addDocument(`Contrat ${number} signé`, manager.id, signedAt, {
      contractId: id,
    });
    for (const person of membersOf(manager, team))
      rows.contractAccesses.push({ contractId: id, userId: person.id });
    places.push({
      ...base,
      contractId: id,
      dossier: null,
      start: signedAt,
      end: over ? daysAgo(18) : null,
    });
    for (const dossier of contract.dossiers ?? [])
      places.push(
        dossierOf(
          dossier,
          { ...base, contractId: id, start: signedAt },
          refs,
          team,
        ),
      );
  }
  return places;
}

/** The dossier follows its contents: started, then late, closed or archived. */
function settleDossier(
  row: Dossier,
  target: DossierSpec['target'],
  end: Date | null,
  admin: string,
) {
  const starts = [
    ...rows.courriers
      .filter((c) => c.dossierId === row.id)
      .map((c) => new Date(c.transmittedAt ?? c.createdAt)),
    ...rows.instructions
      .filter((i) => i.dossierId === row.id)
      .map((i) => new Date(i.createdAt!)),
  ].sort((a, b) => a.getTime() - b.getTime());
  if (starts[0]) moveDossier(row, 'MARK_IN_PROGRESS', starts[0], null);
  const tasks = rows.instructions.filter(
    (i) => i.dossierId === row.id && i.status !== 'ANNULEE',
  );
  const done = tasks.filter((i) => i.status === 'TERMINEE').length;
  row.progress = tasks.length ? Math.round((done / tasks.length) * 100) : 0;
  if (target === 'LATE')
    moveDossier(
      row,
      'MARK_LATE',
      new Date(new Date(row.dueDate!).getTime() + 10 * 60_000),
      null,
    );
  if (target !== 'CLOSED' && target !== 'ARCHIVED') return;
  const closedAt = new Date(end!.getTime() + DAY);
  moveDossier(row, 'CLOSE', closedAt, row.responsibleId!);
  row.closedAt = closedAt;
  row.retentionUntil = new Date(
    Date.UTC(
      closedAt.getUTCFullYear() + 5,
      closedAt.getUTCMonth(),
      closedAt.getUTCDate(),
    ),
  );
  log({
    action: 'dossier.closed',
    type: 'dossier',
    id: row.id,
    at: closedAt,
    actor: row.responsibleId!,
  });
  if (target === 'CLOSED') return;
  const at = new Date(closedAt.getTime() + 3 * DAY);
  moveDossier(row, 'ARCHIVE', at, admin, 'Affaire soldée');
  row.archivedAt = at;
  row.archiveReason = 'Affaire soldée';
  log({
    action: 'dossier.archived',
    type: 'dossier',
    id: row.id,
    at,
    actor: admin,
  });
}

function activity(
  world: World,
  places: Place[],
  targets: Map<string, DossierSpec['target']>,
) {
  const open = places.filter(
    (place) => !place.end && targets.get(place.dossier?.id ?? '') !== 'OPEN',
  );
  const settled = places.filter((place) => place.end);
  const nextOpen = cycler(open);
  /** A place and a start: at least `min` days old, after the place's own start. */
  const at = (place: Place, min: number, max: number) => {
    const end = place.end ?? NOW;
    const oldest = (end.getTime() - place.start.getTime()) / DAY - 1;
    const age = Math.min(between(min, max), Math.max(oldest, min));
    const start = working(new Date(end.getTime() - age * DAY));
    return new Clock(
      start > place.start ? start : new Date(place.start.getTime() + HOUR),
      end,
    );
  };
  const answered: { place: Place; row: Courrier }[] = [];

  const INCOMING: [CourrierStatus, number, number, number][] = [
    // status, how many, age in days (from, to)
    ['RECU', 6, 0.3, 4],
    ['EN_ATTENTE_TRANSMISSION', 5, 0.6, 5],
    ['TRANSMIS', 10, 2, 16],
    ['EN_TRAITEMENT', 18, 3, 17],
    ['EN_ATTENTE_VALIDATION', 3, 6, 15],
    ['A_CORRIGER', 2, 8, 16],
    ['VALIDE', 3, 14, 40],
    ['CLOTURE', 16, 20, 85],
    ['ARCHIVE', 6, 45, 90],
    ['ANNULE', 2, 10, 50],
  ];
  for (const [target, count, min, max] of INCOMING)
    for (let i = 0; i < count; i++) {
      const place = nextOpen();
      const clock = at(place, min, max);
      const row = incoming(world, place, target, clock);
      treat(world, place, row, target, clock);
      if (row.dossierId || row.contractId) answered.push({ place, row });
    }

  // A bordereau de transmission and the effets it lists.
  for (const place of [open[0], open[3]]) {
    const start = at(place, 5, 9).at;
    const slip = incoming(world, place, 'TRANSMIS', new Clock(start), {
      type: 'Bordereau de transmission',
      subject: 'Bordereau de transmission – pièces du lot 2',
    });
    for (const subject of [
      'Plan de coffrage – planche 04',
      'Plan de ferraillage – planche 05',
      'Nomenclature des aciers',
    ])
      incoming(world, place, 'TRANSMIS', new Clock(start), {
        type: 'Document',
        subject,
        parentId: slip.id,
      });
  }

  const OUTGOING: [CourrierStatus, number, number, number][] = [
    ['BROUILLON', 6, 0.3, 8],
    ['EN_ATTENTE_VALIDATION', 6, 1, 8],
    ['A_CORRIGER', 4, 3, 12],
    ['VALIDE', 4, 3, 12],
    ['SIGNE', 4, 4, 12],
    ['ENVOYE', 8, 6, 24],
    ['DECHARGE', 14, 14, 80],
    ['ARCHIVE', 5, 45, 90],
    ['ANNULE', 2, 8, 40],
  ];
  for (const [target, count, min, max] of OUTGOING)
    for (let i = 0; i < count; i++) {
      const place = nextOpen();
      const clock = at(place, min, max);
      const source = answered.find(
        (a) =>
          a.place === place &&
          new Date(a.row.transmittedAt!) < clock.at &&
          !rows.courriers.some((c) => c.respondsToId === a.row.id),
      );
      outgoing(world, place, target, clock, source?.row ?? null);
    }

  (
    [
      'DRAFT',
      'DRAFT',
      'SUBMITTED',
      'SUBMITTED',
      'SUBMITTED',
      'ACCEPTED',
      'ACCEPTED',
      'SIGNED',
      'SIGNED',
      'SIGNED',
      'RETURNED',
      'RETURNED',
      'ARCHIVED',
    ] as const
  ).forEach((target, rank) => {
    const place = nextOpen();
    const old = target === 'SIGNED' || target === 'ARCHIVED';
    analysis(
      world,
      place,
      target,
      at(place, old ? 25 : 5, old ? 70 : 15),
      rank,
    );
  });

  // Instructions that come from no effet, one depending on another.
  let previous: string | null = null;
  for (const target of [
    'A_AFFECTER',
    'A_AFFECTER',
    'AFFECTEE',
    'AFFECTEE',
    'AFFECTEE',
    'NON_SOUSCRITE',
    'EN_COURS',
    'EN_COURS',
    'EN_COURS',
    'EN_ATTENTE_VALIDATION',
    'EN_ATTENTE_VALIDATION',
    'A_CORRIGER',
    'TERMINEE',
    'TERMINEE',
    'TERMINEE',
    'ANNULEE',
  ] as const) {
    const place = nextOpen();
    const { row } = instruction(world, place, target, at(place, 5, 28), null);
    if (previous && chance(0.3))
      rows.dependencies.push({ instructionId: row.id, dependsOnId: previous });
    previous = row.id;
  }

  // Closed places: everything in them is finished.
  for (const place of settled) {
    for (const target of ['CLOTURE', 'CLOTURE', 'ARCHIVE'] as const) {
      const clock = at(place, 20, 60);
      treat(world, place, incoming(world, place, target, clock), target, clock);
    }
    for (const target of ['DECHARGE', 'ARCHIVE'] as const)
      outgoing(world, place, target, at(place, 20, 60), null);
    instruction(world, place, 'TERMINEE', at(place, 20, 50), null);
    // An archived project takes its effets with it.
    if (place.project.status !== 'ARCHIVED') continue;
    for (const row of rows.courriers.filter(
      (c) => c.projectId === place.project.id && c.status !== 'ARCHIVE',
    )) {
      const archivedAt = place.project.archivedAt as Date;
      row.archivedFromStatus = row.status;
      row.archivedAt = archivedAt;
      row.archiveReason = 'Projet archivé';
      moveCourrier(row, 'ARCHIVE_BY_PROJECT', archivedAt, null, {
        reason: 'Projet archivé',
      });
    }
  }
}

function presence(people: Person[]) {
  for (const person of people) {
    const assiduity = between(0.55, 0.95);
    for (let back = 75; back >= 0; back--) {
      const day = new Date(NOW.getTime() - back * DAY);
      if (day.getUTCDay() === 0 || day.getUTCDay() === 6 || !chance(assiduity))
        continue;
      const firstSeenAt = new Date(day);
      firstSeenAt.setUTCHours(
        6 + Math.floor(random() * 3),
        Math.floor(random() * 60),
        0,
        0,
      );
      if (firstSeenAt.getTime() > NOW.getTime() - 2 * HOUR) continue;
      const lastSeenAt = new Date(
        Math.min(
          firstSeenAt.getTime() + between(5, 9.5) * HOUR,
          NOW.getTime() - 60_000,
        ),
      );
      rows.activityDays.push({
        companyId,
        userId: person.id,
        day: new Date(`${firstSeenAt.toISOString().slice(0, 10)}T00:00:00Z`),
        activeSeconds: Math.round(
          ((lastSeenAt.getTime() - firstSeenAt.getTime()) / 1000) *
            between(0.25, 0.7),
        ),
        sessions: Math.ceil(between(0.1, 4)),
        firstSeenAt,
        lastSeenAt,
      });
    }
  }
}

function delegations(team: Team, roleIds: Map<string, string>) {
  const manager = roleIds.get('CHEF_PROJET');
  const plan: [
    Person,
    Person,
    string | undefined,
    string,
    number,
    number,
    string,
  ][] = [
    [
      team.managers[0],
      team.managers[1],
      manager,
      'Validation des livrables du lot 2',
      -45,
      -35,
      'Congé annuel',
    ],
    [
      team.managers[1],
      team.managers[0],
      manager,
      'Suivi des dossiers de Dibamba',
      -4,
      8,
      'Mission à Yaoundé',
    ],
    [
      team.director,
      team.adminDispatcher,
      roleIds.get('DIRECTION'),
      'Approbation et signature des sortants',
      -2,
      5,
      'Déplacement à l’étranger',
    ],
    [
      team.adminDispatcher,
      team.dispatcher,
      roleIds.get('ADMIN_DISPATCHER'),
      'Validation des dispatchings',
      12,
      26,
      'Congés de fin d’année',
    ],
  ];
  for (const [from, to, roleId, responsibility, start, end, reason] of plan) {
    // The company archived that role, or never had it.
    if (!roleId) continue;
    const id = randomUUID();
    const createdAt = daysAgo(Math.max(3, 3 - start));
    rows.delegations.push({
      id,
      delegantId: from.id,
      delegataireId: to.id,
      roleId,
      companyId,
      responsibility,
      reason,
      startDate: new Date(NOW.getTime() + start * DAY),
      endDate: new Date(NOW.getTime() + end * DAY),
      createdAt,
      updatedAt: createdAt,
    });
    log({
      action: 'delegation.created',
      type: 'delegation',
      id,
      at: createdAt,
      actor: from.id,
    });
    const date = (offset: number) =>
      new Date(NOW.getTime() + offset * DAY).toLocaleDateString('fr-FR');
    notify(
      'DELEGATION_GRANTED',
      `${from.name} vous accorde une délégation`,
      createdAt,
      from.id,
      [to.id],
      {},
      {
        delegant: from.name,
        delegataire: to.name,
        start: date(start),
        end: date(end),
        role: responsibility,
      },
    );
  }
}

// ---------------------------------------------------------------------------------------------
// Numbers given in the order of events, from the application's own counters.

async function numberSortants(
  tx: Prisma.TransactionClient,
  models: Map<string, ReferenceModel>,
) {
  const time = (row: Courrier) => firstSubmission.get(row.id)!.getTime();
  const submitted = rows.courriers
    .filter((c) => firstSubmission.has(c.id))
    .sort((a, b) => time(a) - time(b));
  for (const row of submitted) {
    const at = firstSubmission.get(row.id)!;
    const model = models.get(row.typeId!)!;
    const { last } = await tx.effetReferenceSequence.upsert({
      where: {
        effetTypeId_companyKey_period: {
          effetTypeId: row.typeId!,
          companyKey: companyId,
          period: referencePeriod(model, at),
        },
      },
      create: {
        effetTypeId: row.typeId!,
        companyKey: companyId,
        period: referencePeriod(model, at),
        last: 1,
      },
      update: { last: { increment: 1 } },
    });
    row.reference = formatReference(model, [], at, last);
  }
  const sent = rows.courriers
    .filter((c) => c.direction === CourrierDirection.SORTANT && c.sentAt)
    .sort(
      (a, b) => new Date(a.sentAt!).getTime() - new Date(b.sentAt!).getTime(),
    );
  for (const row of sent) {
    const at = new Date(row.sentAt!);
    const year = at.getFullYear();
    const { last } = await tx.bordereauSequence.upsert({
      where: { year },
      create: { year, last: 1 },
      update: { last: { increment: 1 } },
    });
    row.bordereauNumber = `BT-${year}-${String(last).padStart(6, '0')}`;
    log({
      action: 'COURRIER_ENVOYE',
      type: 'Courrier',
      id: row.id,
      at,
      actor: row.transmittedById!,
      metadata: {
        reference: row.bordereauNumber,
        recipient: row.transmissionRecipient ?? '',
        mode: row.transmissionMode ?? '',
      },
    });
  }
}

async function tickets(tx: Prisma.TransactionClient, team: Team) {
  for (const [index, spec] of TICKETS.entries()) {
    const at = daysAgo(30 - index * 7);
    const year = at.getFullYear();
    const { last } = await tx.supportSequence.upsert({
      where: { year },
      create: { year, last: 1 },
      update: { last: { increment: 1 } },
    });
    const id = randomUUID();
    rows.tickets.push({
      id,
      number: `SUP-${year}-${String(last).padStart(4, '0')}`,
      type: spec.type,
      subject: spec.subject,
      priority: spec.priority,
      description: spec.description,
      status: spec.status,
      requesterId: [team.admin, team.reception, team.managers[0], team.admin][
        index
      ].id,
      createdAt: at,
      updatedAt: at,
    });
    if (spec.answer)
      rows.messages.push({
        ticketId: id,
        fromSupport: true,
        body: spec.answer,
        createdAt: new Date(at.getTime() + 5 * HOUR),
      });
  }
}

// ---------------------------------------------------------------------------------------------
// The company and its people

async function companyFromCore(tx: Prisma.TransactionClient, coreUrl: string) {
  const slug = process.env.SEED_TENANT?.trim() || 'creaconsult-demo';
  const core = new Pool({ connectionString: coreUrl });
  try {
    const tenant = (
      await core.query<{ id: string; name: string }>(
        'SELECT id, name FROM "Tenant" WHERE slug = $1',
        [slug],
      )
    ).rows[0];
    if (!tenant) throw new Error(`The core has no company « ${slug} »`);
    const people = (
      await core.query<{
        id: string;
        email: string;
        firstName: string;
        lastName: string;
        jobTitle: string | null;
        phone: string | null;
        tenantAdmin: boolean;
        status: string;
      }>(
        `SELECT id, email, "firstName", "lastName", "jobTitle", phone, "tenantAdmin", status::text
           FROM "User" WHERE "tenantId" = $1 AND status = 'ACTIVE' AND "deletedAt" IS NULL
          ORDER BY "createdAt", id`,
        [tenant.id],
      )
    ).rows;
    await upsertCompany(
      tx,
      { ...tenant, status: 'ACTIVE' } as Parameters<typeof upsertCompany>[1],
      NOW,
    );
    for (const person of people)
      await upsertPerson(
        tx,
        tenant.id,
        { ...person, lastSignInAt: null } as Parameters<typeof upsertPerson>[2],
        NOW,
      );
    await setUpAdmins(
      tx,
      tenant.id,
      people.filter((person) => person.tenantAdmin).map((person) => person.id),
    );
    return tenant.id;
  } finally {
    await core.end();
  }
}

async function companyHere(tx: Prisma.TransactionClient) {
  const found = await tx.company.findMany({
    where: {
      status: 'ACTIVE',
      ...(online ? { coreSyncedAt: { not: null } } : {}),
      ...(companyWanted
        ? {
            OR: [
              { id: companyWanted },
              { name: { equals: companyWanted, mode: 'insensitive' } },
            ],
          }
        : {}),
    },
    select: { id: true, name: true },
  });
  if (found.length > 1)
    throw new Refusal(
      `Several companies here (${found.map((c) => `${c.name}: ${c.id}`).join(', ')}): give one's id in SEED_COMPANY`,
    );
  if (found.length === 0)
    throw new Refusal(
      companyWanted
        ? `No active company « ${companyWanted} » here${online ? ', synced from the core' : ''}`
        : 'No company here: set SEED_CORE_DATABASE_URL to the local core database',
    );
  return found[0].id;
}

const CRITERIA = [
  'Forme',
  'Fonctionnalité',
  'Constitution',
  'Conformité aux cahiers des charges',
  'Exploitabilité',
  'Autres conformités',
].map((label, index) => ({ label, order: index + 1 }));

/** The criteria common to every company: only completed locally. */
async function commonCriteria(tx: Prisma.TransactionClient) {
  for (const data of CRITERIA)
    if (
      !(await tx.analysisCriterionTemplate.findFirst({
        where: { label: data.label, companyId: null },
      }))
    )
      await tx.analysisCriterionTemplate.create({ data });
}

async function referentials(tx: Prisma.TransactionClient) {
  const named = async (
    names: readonly string[],
    find: (name: string) => Promise<{ id: string } | null>,
    create: (name: string) => Promise<{ id: string }>,
  ) => {
    const ids = new Map<string, string>();
    for (const name of names)
      ids.set(name, ((await find(name)) ?? (await create(name))).id);
    return ids;
  };
  const correspondentTypes = await named(
    [
      'Administration publique',
      'Entreprise',
      'Prestataire',
      'Partenaire technique',
      'Personne physique',
    ],
    (name) => tx.correspondentType.findFirst({ where: { companyId, name } }),
    (name) => tx.correspondentType.create({ data: { companyId, name } }),
  );
  const canals = await named(
    ['Courrier électronique', 'Courrier postal', 'Remise en main propre'],
    (name) => tx.canal.findFirst({ where: { companyId, name } }),
    (name) => tx.canal.create({ data: { companyId, name } }),
  );
  const natures = await named(
    ['Demande d’information', 'Rapport', 'Réponse administrative'],
    (name) => tx.courrierNature.findUnique({ where: { name } }),
    (name) => tx.courrierNature.create({ data: { name } }),
  );
  const dossierTypes = await named(
    DOSSIER_TYPES,
    (name) => tx.dossierType.findFirst({ where: { companyId, name } }),
    (name) => tx.dossierType.create({ data: { companyId, name } }),
  );
  const categories = await named(
    [
      'Correspondance administrative',
      'Pièces techniques',
      'Pièces contractuelles',
    ],
    (label) => tx.category.findUnique({ where: { label } }),
    (label) => tx.category.create({ data: { label, retentionMonths: 60 } }),
  );
  return {
    correspondentTypes,
    canals,
    natures,
    dossierTypes,
    categoryIds: [...categories.values()],
  };
}

async function roles(tx: Prisma.TransactionClient, team: Team) {
  const permissions = new Map(
    (await tx.permission.findMany({ select: { id: true, code: true } })).map(
      (p) => [p.code, p.id],
    ),
  );
  // A role the company already has is used as it is, unless archived (nobody holds those).
  const ids = new Map(
    (await tx.role.findMany({ where: { companyId, archivedAt: null } })).map(
      (role) => [role.code, role.id],
    ),
  );
  for (const { permissions: codes, ...role } of DEMO_ROLES) {
    const existing = await tx.role.findFirst({
      where: { companyId, OR: [{ code: role.code }, { name: role.name }] },
    });
    if (existing) {
      if (!existing.archivedAt) ids.set(role.code, existing.id);
      continue;
    }
    const { id } = await tx.role.create({
      data: {
        ...role,
        companyId,
        rolePermissions: {
          create: [...new Set(codes)].map((code) => ({
            permissionId: permissions.get(code)!,
          })),
        },
      },
    });
    ids.set(role.code, id);
  }
  const holders: [string, Person[]][] = [
    ['DIRECTION', [team.director]],
    ['RECEPTIONIST', [team.reception]],
    ['DISPATCHER', [team.dispatcher]],
    ['ADMIN_DISPATCHER', [team.adminDispatcher]],
    ['CHEF_PROJET', team.managers],
    ['VALIDATEUR', team.validators],
    ['AGENT_EXECUTION', team.agents],
    ['CONSULTATION', team.readers],
  ];
  await tx.userRole.createMany({
    data: holders.flatMap(([code, people]) =>
      people
        .filter(() => ids.has(code))
        .map((person) => ({ userId: person.id, roleId: ids.get(code)! })),
    ),
    skipDuplicates: true,
  });
  return ids;
}

async function write(tx: Prisma.TransactionClient) {
  await tx.correspondent.createMany({ data: rows.correspondents });
  await tx.correspondentContact.createMany({ data: rows.contacts });
  await tx.project.createMany({ data: rows.projects });
  await tx.projectAccess.createMany({
    data: rows.projectAccesses,
    skipDuplicates: true,
  });
  await tx.contract.createMany({ data: rows.contracts });
  await tx.contractAccess.createMany({
    data: rows.contractAccesses,
    skipDuplicates: true,
  });
  await tx.dossier.createMany({ data: rows.dossiers });
  await tx.dossierAccess.createMany({ data: rows.dossierAccesses });
  // Courriers and documents point at each other: the signed scans are linked last.
  await tx.courrier.createMany({
    data: rows.courriers.map((row) => ({
      ...row,
      signedDocumentId: null,
      dischargeDocumentId: null,
    })),
  });
  await tx.courrierAccess.createMany({ data: rows.courrierAccesses });
  await tx.instruction.createMany({ data: rows.instructions });
  await tx.userInstructions.createMany({ data: rows.assignees });
  await tx.instructionSubscription.createMany({ data: rows.subscriptions });
  await tx.instructionDependency.createMany({ data: rows.dependencies });
  await tx.livrable.createMany({ data: rows.livrables });
  await tx.document.createMany({ data: rows.documents });
  for (const {
    id,
    signedDocumentId,
    dischargeDocumentId,
    updatedAt,
  } of rows.courriers)
    if (signedDocumentId)
      await tx.courrier.update({
        where: { id },
        data: { signedDocumentId, dischargeDocumentId, updatedAt },
      });
  await tx.analysisSheet.createMany({ data: rows.sheets });
  await tx.analysisItem.createMany({ data: rows.items });
  await tx.analysisItemCriterion.createMany({ data: rows.criteria });
  await tx.validation.createMany({ data: rows.validations });
  await tx.notification.createMany({ data: rows.notifications });
  await tx.userNotification.createMany({ data: rows.recipients });
  await tx.delegation.createMany({ data: rows.delegations });
  await tx.supportTicket.createMany({ data: rows.tickets });
  await tx.supportMessage.createMany({ data: rows.messages });
  await tx.userActivityDay.createMany({
    data: rows.activityDays,
    skipDuplicates: true,
  });
  await tx.statusHistory.createMany({ data: rows.history });
  await tx.activityLog.createMany({ data: rows.logs });
}

async function seed(tx: Prisma.TransactionClient) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SEED_LOCK})`;
  const coreUrl = process.env.SEED_CORE_DATABASE_URL?.trim();
  if (coreUrl && !isLocal(coreUrl))
    throw new Refusal('SEED_CORE_DATABASE_URL must be a local database');
  if (!online) await commonCriteria(tx);
  companyId = coreUrl
    ? await companyFromCore(tx, coreUrl)
    : await companyHere(tx);
  const company = await tx.company.findUniqueOrThrow({
    where: { id: companyId },
  });
  const existing = await tx.courrier.count({
    where: { OR: [{ dossier: { companyId } }, { createdBy: { companyId } }] },
  });
  if (existing > 0) {
    console.log(
      `« ${company.name} » already has ${existing} effets: nothing was added.`,
    );
    return;
  }
  const everyone: Person[] = (
    await tx.user.findMany({
      where: { companyId, status: 'ACTIVE', deletedAt: null },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    })
  ).map(({ id, name, email, function: job }) => ({
    id,
    name,
    email,
    function: job ?? '',
  }));
  const people = online
    ? demoPeople(everyone, company.responsibleId)
    : everyone;
  const adminId =
    company.responsibleId &&
    people.some((person) => person.id === company.responsibleId)
      ? company.responsibleId
      : people[0]?.id;
  const team = teamOf(people, adminId);
  console.log(`Company « ${company.name} » (${companyId})`);
  if (online)
    console.log(
      `Team: ${people.length - 1} demo accounts, ${team.admin.name} as administrator; ${everyone.length - people.length} other people left out`,
    );
  await syncPermissionCatalog(tx);
  userAgents = [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36',
    'Mozilla/5.0 (X11; Linux x86_64; rv:145.0) Gecko/20100101 Firefox/145.0',
  ];

  const refs = await referentials(tx);
  const roleIds = await roles(tx, team);
  const types = await tx.effetType.findMany({ where: { companyId: null } });
  if (types.length === 0)
    throw new Error('No effet type here: apply the migrations first');
  // A company synced before the common criteria existed has none of its own.
  if (!(await tx.analysisCriterionTemplate.count({ where: { companyId } }))) {
    const common = await tx.analysisCriterionTemplate.findMany({
      where: { companyId: null },
      select: { label: true, order: true },
    });
    await tx.analysisCriterionTemplate.createMany({
      data: (common.length ? common : CRITERIA).map((criterion) => ({
        ...criterion,
        companyId,
      })),
    });
  }
  const templates = await tx.analysisCriterionTemplate.findMany({
    where: { companyId, isActive: true, appliedByDefault: true },
    orderBy: { order: 'asc' },
    select: { id: true, label: true },
  });
  const world: World = {
    team,
    types: new Map(types.map((type) => [type.name, type.id])),
    natures: refs.natures,
    canals: [...refs.canals].map(([name, id]) => ({ id, name })),
    templates,
  };

  correspondents(refs.correspondentTypes, adminId);
  // The administrator leads a project too: their own screens show something.
  const leads = [...team.managers, team.admin];
  const places = PROJECTS.flatMap((spec, index) =>
    projectOf(spec, index, leads[index % leads.length], refs, team),
  );
  const specs = new Map(
    PROJECTS.flatMap((p) => [
      ...(p.dossiers ?? []),
      ...(p.contracts ?? []).flatMap((c) => c.dossiers ?? []),
    ]).map((d) => [d.title, d.target]),
  );
  const targets = new Map(
    places.flatMap((p) =>
      p.dossier ? [[p.dossier.id, specs.get(p.dossier.title)!] as const] : [],
    ),
  );
  activity(world, places, targets);
  for (const { dossier, end } of places)
    if (dossier) settleDossier(dossier, targets.get(dossier.id)!, end, adminId);
  delegations(team, roleIds);
  presence([
    team.admin,
    team.director,
    team.reception,
    team.dispatcher,
    team.adminDispatcher,
    ...team.managers,
    ...team.validators,
    ...team.agents,
    ...team.readers,
  ]);
  await numberSortants(
    tx,
    new Map(
      types.map((type) => [
        type.id,
        type.referenceModel as unknown as ReferenceModel,
      ]),
    ),
  );
  await tickets(tx, team);
  await write(tx);

  console.log(`✓ « ${company.name} »: ${people.length} people`);
  for (const [name, list] of Object.entries(rows))
    console.log(`  ${name.padEnd(18)} ${list.length}`);
}

/** Refuses a run on anything but a local database, unless it is clearly asked for. */
function checkTarget() {
  if (!url) throw new Refusal('DATABASE_URL is not set');
  const { host, database } = targetOf(url);
  online = !isLocal(url) || process.env.NODE_ENV === 'production';
  console.log(
    `Database « ${database} » on ${host}${online ? ' (online rules)' : ''}, company ${companyWanted ? `« ${companyWanted} »` : 'not named'}`,
  );
  if (!online) return;
  if (process.env.SEED_ALLOW_PRODUCTION !== 'yes')
    throw new Refusal(
      'Production, or not a local database: set SEED_ALLOW_PRODUCTION=yes (and SEED_COMPANY) to seed the demo company',
    );
  if (!companyWanted)
    throw new Refusal('Set SEED_COMPANY to the name or id of the demo company');
  if (process.env.SEED_CORE_DATABASE_URL?.trim())
    throw new Refusal(
      'SEED_CORE_DATABASE_URL is for a local database only: unset it, the company must already be synced here',
    );
}

async function main() {
  // Anything else than « yes » is refused rather than taken for a real run.
  const dryRun = process.env.SEED_DRY_RUN?.trim() || 'no';
  if (dryRun !== 'yes' && dryRun !== 'no')
    throw new Refusal('SEED_DRY_RUN is yes or no');
  checkTarget();
  const pool = new Pool({ connectionString: url });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  try {
    await prisma.$transaction(
      async (tx) => {
        await seed(tx);
        if (dryRun === 'yes') throw new DryRun();
      },
      { timeout: TIMEOUT_MS, maxWait: 10_000 },
    );
  } catch (error) {
    if (!(error instanceof DryRun)) throw error;
    console.log('Dry run: everything was cancelled, nothing is written.');
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Refusal ? error.message : error);
  process.exit(1);
});
