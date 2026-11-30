// Agent files retention (E57.3, #1136; epic E57 #1133; docs/files.md, "Retention"): every stored file is gone `files.keepHours`
// after it was stored, on every path that can leave one behind.
//
//   - `agent.files.retention`, every hour: expired files, and writes that never finished, become `deleted`; then their objects are
//     removed. A row keeps its `storageKey` until its object is known to be gone, so a failed delete is retried by the next pass.
//   - `agent.files.orphans`, every day: an object under `agent-files/` that no row holds is deleted (a removed account, a data
//     reset, a crash between a row and its object).
//   - A Doctor check, and the hook that removes a deleted user's objects at once.
//
// The jobs read `agent_files` with Prisma and the storage port directly: `AgentFilesService` answers `FILES_OFF` while files are
// switched off, and a file must expire then too. A log line, a metric and an audit event carry counts and bytes: never a file's
// name, its handle, its key or its owner.
import { Inject, Injectable, Logger, Optional, type OnModuleInit } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { DoctorCheckRegistry, type DoctorCheck, type DoctorCheckOutcome } from '@marinoscar/platform-api/doctor';
import { JobHandlerRegistry, JobsService, enqueueHousekeepingJob, type Job, type JobHandler } from '@marinoscar/platform-api/jobs';
import { SystemSettingsService } from '@marinoscar/platform-api/settings';
import type { UserRemovalHook } from '@marinoscar/platform-api/user-data';
import type { Prisma } from '@prisma/client';

import { AGENT_FILES_KEY_PREFIX } from '../platform/storage/storage-prefixes';
import { PrismaService } from '../prisma/prisma.service';
import { AgentFileMetrics } from './agent-files.metrics';
import { AGENT_FILE_OBJECTS, type AgentFileObjects } from './agent-files.objects';
import { readFilesSettings, type FilesSettings } from './agent-files.settings';

/** The job types. Permanent once jobs of these types exist: never rename them. */
export const AGENT_FILES_RETENTION_JOB = 'agent.files.retention';
export const AGENT_FILES_ORPHANS_JOB = 'agent.files.orphans';
/** The audit action of one pass, with its totals. */
export const AGENT_FILES_RETENTION_AUDIT_ACTION = 'agent_files.purged';
export const AGENT_FILES_ORPHANS_AUDIT_ACTION = 'agent_files.orphans_swept';
/** Rows handled per batch, and the most per pass (the rest goes the next hour). */
export const AGENT_FILES_RETENTION_BATCH = 500;
export const AGENT_FILES_RETENTION_PASS_CAP = 25_000;
/** A pass stops starting new batches after this long, well inside the job's 15 minutes. */
export const AGENT_FILES_RETENTION_BUDGET_MS = 10 * 60_000;
/** A write that is still `pending`, or `failed`, this long after it began is removed. */
export const AGENT_FILES_ABANDONED_MS = 2 * 3_600_000;
/** A `deleted` row whose object is gone is forgotten after this long. */
export const AGENT_FILES_TOMBSTONE_MS = 7 * 86_400_000;
/** The Doctor warns when the job has not succeeded for this long. */
export const AGENT_FILES_RETENTION_STALE_HOURS = 3;
/** The Doctor warns when an owner holds more than this share of `files.ownerQuotaMb`. */
export const AGENT_FILES_QUOTA_WARN_SHARE = 0.8;

const MB = 1024 * 1024;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** `agent-files/<userId>/<fileId>`: the only keys the store writes. */
const FILE_KEY = new RegExp(`^${AGENT_FILES_KEY_PREFIX.prefix}${UUID}/${UUID}$`, 'i');
const errorName = (err: unknown): string => (err instanceof Error ? err.name : 'error');

export interface AgentFilesRetentionTotals {
  keepHours: number;
  /** Files whose expiry moved earlier because `files.keepHours` was lowered. */
  shortened: number;
  /** Files this pass found past their expiry (or abandoned) and marked deleted. */
  expired: number;
  /** Of those, files of a benchmark trial that has ended or no longer exists (#1159): a trial leaves none behind. */
  trialFiles: number;
  /** Files deleted for good in this pass: the row is `deleted` AND its object is gone. */
  deleted: number;
  /** Their bytes. */
  bytes: number;
  /** Objects that could not be deleted. Their rows keep the key; the next pass tries again. */
  objectsFailed: number;
  /** Old `deleted` rows removed from the table. */
  forgotten: number;
}

export interface AgentFilesOrphanTotals {
  /** False when the storage in force cannot list its keys: nothing was looked at. */
  supported: boolean;
  /** Objects seen under `agent-files/`. */
  listed: number;
  /** Objects no row holds, deleted. */
  deleted: number;
  /** Orphans that could not be deleted. */
  failed: number;
  /** Keys under the prefix that are not a file key. Left alone. */
  unrecognised: number;
}

/** Deletes `keys` through the port and returns the ones that are still there. Never throws. */
async function deleteObjects(objects: AgentFileObjects | undefined, keys: readonly string[]): Promise<Set<string>> {
  // No storage: no object can exist.
  if (!objects || keys.length === 0) return new Set();
  if (objects.deleteMany) return new Set(await objects.deleteMany(keys).catch(() => [...keys]));
  const failed = new Set<string>();
  for (const key of keys) await objects.delete(key).catch(() => failed.add(key));
  return failed;
}

/**
 * `agent.files.retention`: the hourly pass. Safe to repeat: a second pass over the same rows changes nothing.
 *
 *  1. `files.keepHours` lowered: `expiresAt = min(expiresAt, createdAt + keepHours)` for the files still held. Raising it changes no
 *     existing file.
 *  2. Rows past `expiresAt`, and `pending` or `failed` rows older than two hours, become `deleted` (batches of 500, committed).
 *     So do the files of a benchmark trial that has ended (or whose trial row is gone): the grader removes them when the trial ends
 *     (`AgentFilesService.removeTrial`); this catches a process that died first (#1159).
 *  3. The objects of `deleted` rows are removed, and only then the row forgets its key. A file counts as deleted when both are true.
 *  4. `deleted` rows whose object has been gone for seven days leave the table.
 */
@Injectable()
export class AgentFilesRetentionHandler implements JobHandler, OnModuleInit {
  readonly type = AGENT_FILES_RETENTION_JOB;
  readonly label = 'Delete agent files past their expiry';
  readonly profile = { maxRuntimeMs: 15 * 60_000, maxAttempts: 2 };
  private readonly log = new Logger(AgentFilesRetentionHandler.name);
  /** How long the pass has run, read from the real clock; a test replaces it. */
  protected elapsed: (since: number) => number = (since) => Date.now() - since;

  constructor(
    private readonly registry: JobHandlerRegistry,
    private readonly prisma: PrismaService,
    private readonly metrics: AgentFileMetrics,
    @Optional() private readonly systemSettings?: SystemSettingsService,
    @Optional() @Inject(AGENT_FILE_OBJECTS) private readonly objects?: AgentFileObjects,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async process(job: Job): Promise<void> {
    await this.purge(job.id);
  }

  async purge(jobId: string, now = Date.now()): Promise<AgentFilesRetentionTotals> {
    const started = Date.now();
    const inBudget = () => this.elapsed(started) < AGENT_FILES_RETENTION_BUDGET_MS;
    const settings = await this.settings();
    const at = new Date(now);
    const totals: AgentFilesRetentionTotals = { keepHours: settings.keepHours, shortened: 0, expired: 0, trialFiles: 0, deleted: 0, bytes: 0, objectsFailed: 0, forgotten: 0 };

    // 1. A lower `keepHours` also shortens the files already held. Never the other way: `>` only moves an expiry earlier.
    totals.shortened = await this.prisma.$executeRaw`
      UPDATE agent_files
         SET expires_at = created_at + make_interval(hours => ${settings.keepHours}::int)
       WHERE state IN ('pending', 'ready')
         AND expires_at > created_at + make_interval(hours => ${settings.keepHours}::int)`;

    // 2. Expired and abandoned rows become `deleted`. The row keeps its key: the object is still there.
    const due: Prisma.AgentFileWhereInput = {
      state: { in: ['pending', 'ready', 'failed'] },
      OR: [{ expiresAt: { lte: at } }, { state: { in: ['pending', 'failed'] }, createdAt: { lt: new Date(now - AGENT_FILES_ABANDONED_MS) } }],
    };
    while (totals.expired < AGENT_FILES_RETENTION_PASS_CAP && inBudget()) {
      const rows = await this.prisma.agentFile.findMany({ where: due, orderBy: { expiresAt: 'asc' }, take: AGENT_FILES_RETENTION_BATCH, select: { id: true } });
      if (rows.length === 0) break;
      // The condition again in the update: a row that changed in between stays.
      const keyless = await this.prisma.agentFile.updateMany({ where: { id: { in: rows.map((r) => r.id) }, storageKey: null, ...due }, data: { state: 'deleted', deletedAt: at } });
      const keyed = await this.prisma.agentFile.updateMany({ where: { id: { in: rows.map((r) => r.id) }, ...due }, data: { state: 'deleted', deletedAt: at } });
      totals.expired += keyless.count + keyed.count;
      // No object was ever left for these: they are deleted now.
      totals.deleted += keyless.count;
      if (rows.length < AGENT_FILES_RETENTION_BATCH) break;
    }
    // 2b. The files of a finished benchmark trial. `trial_id` has no foreign key: a trial that is not pending or running, or is gone, has ended.
    const trialScoped: Prisma.AgentFileWhereInput = { trialId: { not: null }, state: { in: ['pending', 'ready', 'failed'] } };
    let afterTrial: string | undefined;
    while (totals.expired < AGENT_FILES_RETENTION_PASS_CAP && inBudget()) {
      const held = await this.prisma.agentFile.findMany({
        where: { ...trialScoped, ...(afterTrial ? { trialId: { gt: afterTrial } } : {}) },
        distinct: ['trialId'],
        orderBy: { trialId: 'asc' },
        take: AGENT_FILES_RETENTION_BATCH,
        select: { trialId: true },
      });
      if (held.length === 0) break;
      const ids = held.map((r) => r.trialId!);
      afterTrial = ids[ids.length - 1];
      const live = await this.prisma.benchmarkTrial.findMany({ where: { id: { in: ids }, status: { in: ['pending', 'running'] } }, select: { id: true } });
      const ended = ids.filter((id) => !live.some((t) => t.id === id));
      if (ended.length > 0) {
        const keyless = await this.prisma.agentFile.updateMany({ where: { ...trialScoped, trialId: { in: ended }, storageKey: null }, data: { state: 'deleted', deletedAt: at } });
        const keyed = await this.prisma.agentFile.updateMany({ where: { ...trialScoped, trialId: { in: ended } }, data: { state: 'deleted', deletedAt: at } });
        totals.expired += keyless.count + keyed.count;
        totals.trialFiles += keyless.count + keyed.count;
        totals.deleted += keyless.count;
      }
      if (held.length < AGENT_FILES_RETENTION_BATCH) break;
    }
    this.metrics.counted('deleted', totals.expired);

    // 3. The objects, after the commit. This also takes the rows an earlier pass, the owner's own delete or a run's delete left
    //    with a key. By id, so a key that keeps failing does not hold the pass on one batch.
    let after: string | undefined;
    let seen = 0;
    while (seen < AGENT_FILES_RETENTION_PASS_CAP && inBudget()) {
      const rows = await this.prisma.agentFile.findMany({
        where: { state: 'deleted', storageKey: { not: null }, ...(after ? { id: { gt: after } } : {}) },
        orderBy: { id: 'asc' },
        take: AGENT_FILES_RETENTION_BATCH,
        select: { id: true, storageKey: true, size: true },
      });
      if (rows.length === 0) break;
      seen += rows.length;
      after = rows[rows.length - 1]!.id;
      const failed = await deleteObjects(this.objects, rows.map((r) => r.storageKey!));
      const gone = rows.filter((r) => !failed.has(r.storageKey!));
      if (gone.length > 0) await this.prisma.agentFile.updateMany({ where: { id: { in: gone.map((r) => r.id) }, state: 'deleted' }, data: { storageKey: null } });
      totals.deleted += gone.length;
      totals.bytes += gone.reduce((n, r) => n + Number(r.size), 0);
      totals.objectsFailed += failed.size;
      if (rows.length < AGENT_FILES_RETENTION_BATCH) break;
    }

    // 4. Old tombstones: the object has been gone for a week.
    if (inBudget()) {
      totals.forgotten = (await this.prisma.agentFile.deleteMany({ where: { state: 'deleted', storageKey: null, deletedAt: { lt: new Date(now - AGENT_FILES_TOMBSTONE_MS) } } })).count;
    }

    // Counts only: a key names a user and a file.
    if (totals.objectsFailed) this.log.warn(`job ${jobId}: ${totals.objectsFailed} file object(s) could not be deleted; the next pass tries again`);
    this.log.log(`job ${jobId}: ${AGENT_FILES_RETENTION_JOB} keepHours=${totals.keepHours} expired=${totals.expired} trialFiles=${totals.trialFiles} deleted=${totals.deleted} bytes=${totals.bytes}`);
    try {
      await this.prisma.auditEvent.create({ data: { action: AGENT_FILES_RETENTION_AUDIT_ACTION, targetType: 'job', targetId: jobId, meta: { ...totals } } });
    } catch (e) {
      this.log.warn(`job ${jobId}: the totals could not be recorded: ${errorName(e)}`);
    }
    return totals;
  }

  private async settings(): Promise<FilesSettings> {
    try {
      return readFilesSettings(await this.systemSettings?.getNamespace('files'));
    } catch (e) {
      this.log.warn(`files settings could not be read (${errorName(e)}); the defaults apply`);
      return readFilesSettings(undefined);
    }
  }
}

/**
 * `agent.files.orphans`: the daily sweep. It lists the objects under `agent-files/` and deletes each one no row holds. A row holds
 * an object while its `storageKey` names it, whatever its state, and a row is always written before its object: an object with a
 * row is never touched here. Storage that cannot list its keys is skipped.
 */
@Injectable()
export class AgentFilesOrphanHandler implements JobHandler, OnModuleInit {
  readonly type = AGENT_FILES_ORPHANS_JOB;
  readonly label = 'Delete agent file objects no file holds';
  readonly profile = { maxRuntimeMs: 15 * 60_000, maxAttempts: 2 };
  private readonly log = new Logger(AgentFilesOrphanHandler.name);

  constructor(
    private readonly registry: JobHandlerRegistry,
    private readonly prisma: PrismaService,
    @Optional() @Inject(AGENT_FILE_OBJECTS) private readonly objects?: AgentFileObjects,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async process(job: Job): Promise<void> {
    await this.sweep(job.id);
  }

  async sweep(jobId: string): Promise<AgentFilesOrphanTotals> {
    const totals: AgentFilesOrphanTotals = { supported: Boolean(this.objects?.list), listed: 0, deleted: 0, failed: 0, unrecognised: 0 };
    if (this.objects?.list) {
      let batch: string[] = [];
      const flush = async () => {
        const keys = batch;
        batch = [];
        if (keys.length === 0) return;
        // Asked after the listing: a file created since then has its row by now.
        const held = await this.prisma.agentFile.findMany({ where: { storageKey: { in: keys } }, select: { storageKey: true } });
        const live = new Set(held.map((r) => r.storageKey));
        const orphans = keys.filter((k) => !live.has(k));
        const failed = await deleteObjects(this.objects, orphans);
        totals.deleted += orphans.length - failed.size;
        totals.failed += failed.size;
      };
      try {
        for await (const key of this.objects.list(AGENT_FILES_KEY_PREFIX.prefix)) {
          totals.listed += 1;
          if (!FILE_KEY.test(key)) {
            totals.unrecognised += 1;
            continue;
          }
          batch.push(key);
          if (batch.length >= AGENT_FILES_RETENTION_BATCH) await flush();
        }
        await flush();
      } catch (e) {
        // What was listed so far is handled; the rest waits for tomorrow.
        totals.supported = false;
        this.log.warn(`job ${jobId}: the file objects could not be listed (${errorName(e)})`);
      }
    }
    this.log.log(`job ${jobId}: ${AGENT_FILES_ORPHANS_JOB} listed=${totals.listed} deleted=${totals.deleted} failed=${totals.failed}`);
    try {
      await this.prisma.auditEvent.create({ data: { action: AGENT_FILES_ORPHANS_AUDIT_ACTION, targetType: 'job', targetId: jobId, meta: { ...totals } } });
    } catch (e) {
      this.log.warn(`job ${jobId}: the totals could not be recorded: ${errorName(e)}`);
    }
    return totals;
  }
}

/** The triggers. A `@Cron` only enqueues (queue rule 1). */
@Injectable()
export class AgentFilesRetentionTask {
  private readonly logger = new Logger(AgentFilesRetentionTask.name);

  constructor(
    private readonly jobs: JobsService,
    private readonly prisma: PrismaService,
  ) {}

  /** Every hour, at 17 minutes past. */
  @Cron('17 * * * *')
  async handleCron(): Promise<void> {
    await enqueueHousekeepingJob({ jobs: this.jobs, prisma: this.prisma, logger: this.logger, type: AGENT_FILES_RETENTION_JOB, what: 'agent files retention' });
  }

  /** Every day at 04:47 server time. */
  @Cron('47 4 * * *')
  async handleOrphansCron(): Promise<void> {
    await enqueueHousekeepingJob({ jobs: this.jobs, prisma: this.prisma, logger: this.logger, type: AGENT_FILES_ORPHANS_JOB, what: 'agent files orphan sweep' });
  }
}

/**
 * The objects of a user who is being removed (the factory reset's users, offboarding): everything under `agent-files/<userId>/`,
 * at once. The rows go with the user (the user-owned data registry). Storage that cannot list is left to the daily orphan sweep.
 * Never throws: a storage failure must not stop the removal of a user.
 */
@Injectable()
export class AgentFilesUserRemoval {
  private readonly log = new Logger(AgentFilesUserRemoval.name);

  constructor(@Optional() @Inject(AGENT_FILE_OBJECTS) private readonly objects?: AgentFileObjects) {}

  async removeUser(userId: string): Promise<{ objectsDeleted: number; objectsFailed: number }> {
    const out = { objectsDeleted: 0, objectsFailed: 0 };
    if (!this.objects?.list || !new RegExp(`^${UUID}$`, 'i').test(userId)) return out;
    try {
      let batch: string[] = [];
      const flush = async () => {
        const failed = await deleteObjects(this.objects, batch);
        out.objectsDeleted += batch.length - failed.size;
        out.objectsFailed += failed.size;
        batch = [];
      };
      for await (const key of this.objects.list(`${AGENT_FILES_KEY_PREFIX.prefix}${userId.toLowerCase()}/`)) {
        batch.push(key);
        if (batch.length >= AGENT_FILES_RETENTION_BATCH) await flush();
      }
      await flush();
    } catch (e) {
      this.log.warn(`a removed user's file objects could not be listed (${errorName(e)}); the orphan sweep removes them`);
    }
    return out;
  }
}

/** Registered in `UserDataModule.forRoot({ userRemovalHooks })` (src/platform/user-data/user-data.config.ts). */
export const agentFilesRemovalHook: UserRemovalHook<AgentFilesUserRemoval> = {
  id: 'agent-files.objects',
  inject: AgentFilesUserRemoval,
  run: async (removal, userId) => ({ ...(await removal.removeUser(userId)) }),
};

/**
 * `runs.agent_files_retention` in the admin Doctor: when the hourly retention job last succeeded and what it deleted. Warns when it
 * has not succeeded in 3 hours, and when an owner holds more than 80% of the storage one owner may hold (`files.ownerQuotaMb`, the
 * storage budget there is). Read-only.
 */
@Injectable()
export class AgentFilesRetentionDoctorCheck implements DoctorCheck, OnModuleInit {
  readonly id = 'runs.agent_files_retention';
  readonly category = 'runs';
  readonly label = 'Agent files retention';

  constructor(
    private readonly registry: DoctorCheckRegistry,
    private readonly prisma: PrismaService,
    @Optional() private readonly systemSettings?: SystemSettingsService,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async run(now = Date.now()): Promise<DoctorCheckOutcome> {
    let settings: FilesSettings;
    try {
      settings = readFilesSettings(await this.systemSettings?.getNamespace('files'));
    } catch {
      settings = readFilesSettings(undefined);
    }
    const live: Prisma.AgentFileWhereInput = { state: 'ready', expiresAt: { gt: new Date(now) } };
    const usage = await this.prisma.agentFile.aggregate({ where: live, _sum: { size: true }, _count: true });
    const limit = BigInt(Math.floor(settings.ownerQuotaMb * MB * AGENT_FILES_QUOTA_WARN_SHARE));
    const near = await this.prisma.agentFile.groupBy({ by: ['userId'], where: live, _sum: { size: true }, having: { size: { _sum: { gt: limit } } } });
    const usageData = { liveFiles: usage._count, liveBytes: Number(usage._sum.size ?? 0), ownersNearQuota: near.length, ownerQuotaMb: settings.ownerQuotaMb };
    const quota =
      near.length > 0 ? `${near.length} owner(s) hold more than 80% of the ${settings.ownerQuotaMb} MB one owner may hold. Raise "Storage per owner" under Administration → Settings → Agent files, or ask them to delete files.` : '';

    const last = await this.prisma.job.findFirst({ where: { type: AGENT_FILES_RETENTION_JOB, status: 'succeeded' }, orderBy: { finishedAt: 'desc' }, select: { id: true, finishedAt: true } });
    if (!last?.finishedAt) {
      const any = await this.prisma.job.findFirst({ where: { type: AGENT_FILES_RETENTION_JOB }, select: { id: true } });
      if (any) return { status: 'warn', detail: `The agent files retention job has never succeeded. Look at it under Administration → Jobs. ${quota}`.trim(), data: usageData };
      if (quota) return { status: 'warn', detail: quota, data: usageData };
      return { status: 'skip', detail: 'The agent files retention job has not run yet (it runs every hour, at 17 minutes past).', data: usageData };
    }
    const totals = await this.prisma.auditEvent.findFirst({ where: { action: AGENT_FILES_RETENTION_AUDIT_ACTION, targetType: 'job', targetId: last.id }, select: { meta: true } });
    const meta = (totals?.meta ?? {}) as Record<string, unknown>;
    const num = (k: string) => (typeof meta[k] === 'number' ? (meta[k] as number) : null);
    const hours = (now - last.finishedAt.getTime()) / 3_600_000;
    const data = { lastSucceededAt: last.finishedAt.toISOString(), deleted: num('deleted'), bytes: num('bytes'), objectsFailed: num('objectsFailed'), keepHours: num('keepHours'), ...usageData };
    const what = `Last succeeded ${last.finishedAt.toISOString()}${data.deleted === null ? '' : `, deleting ${data.deleted} file(s)`}.`;
    if (hours > AGENT_FILES_RETENTION_STALE_HOURS) {
      return { status: 'warn', detail: `The agent files retention job has not succeeded in ${Math.floor(hours)} hours, so expired files are still stored (they cannot be read). ${what} ${quota}`.trim(), data };
    }
    if (quota) return { status: 'warn', detail: `${quota} ${what}`, data };
    return { status: 'pass', detail: what, data };
  }
}
