// Agent files retention (E57.3, #1136) against a real, migrated and seeded database: a file is unreadable at its expiry before the
// job ran; a pass makes the row `deleted` and removes the object, and a second pass does nothing; a failed object delete is
// retried; 50,000 expired rows fit the job's profile; a lower `keepHours` shortens the files already held and a higher one extends
// none; a run's files go with the run and an account's with the account; the orphan sweep deletes only objects no row holds; the
// Doctor check; the administrator's settings route; and what the audit totals and the log carry.
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';

import { Logger } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { UserPurgeRunner } from '@marinoscar/platform-api/user-data';

import { agentFileKey, fileHandle } from '../src/agent-files/agent-file-keys';
import { FILES_SETTINGS_CHANGED_AUDIT_ACTION } from '../src/agent-files/agent-files-admin.service';
import {
  AGENT_FILES_ORPHANS_AUDIT_ACTION,
  AGENT_FILES_ORPHANS_JOB,
  AGENT_FILES_RETENTION_AUDIT_ACTION,
  AGENT_FILES_RETENTION_BUDGET_MS,
  AGENT_FILES_RETENTION_JOB,
  AGENT_FILES_RETENTION_PASS_CAP,
  AgentFilesOrphanHandler,
  AgentFilesRetentionDoctorCheck,
  AgentFilesRetentionHandler,
  AgentFilesRetentionTask,
  AgentFilesUserRemoval,
} from '../src/agent-files/agent-files-retention.jobs';
import { AgentFileError, type AgentFileErrorCode } from '../src/agent-files/agent-files.errors';
import type { AgentFileObjects } from '../src/agent-files/agent-files.objects';
import { AgentFilesService, type FileOwner } from '../src/agent-files/agent-files.service';
import type { FilesSettings } from '../src/agent-files/agent-files.settings';
import { createApp } from '../src/main';
import { PrismaService } from '../src/prisma/prisma.service';
import { RunDeleteService } from '../src/tasks/run-delete.service';

const HOUR = 3_600_000;
const stamp = `${Date.now()}`;

let app: NestFastifyApplication;
let prisma: PrismaService;
let files: AgentFilesService;
let retention: AgentFilesRetentionHandler;
let orphans: AgentFilesOrphanHandler;
let doctor: AgentFilesRetentionDoctorCheck;

// ── the fakes ───────────────────────────────────────────────────────────────

/** What the stored settings say; a test changes it. */
let settings: Partial<FilesSettings> = {};
/** Added to the store's clock, in milliseconds. */
let clockOffset = 0;
/** The objects, by key. */
const objects = new Map<string, Buffer>();
/** Keys whose delete fails, with a message a provider might send. */
const failing = new Set<string>();
let deleteCalls = 0;
const PROVIDER_TEXT = 'AccessDenied: key AKIAPROVIDERSECRET0001 may not delete s3://private-bucket';

const memory: AgentFileObjects = {
  put: async (key, body) => {
    const chunks: Buffer[] = [];
    for await (const c of body) chunks.push(c as Buffer);
    objects.set(key, Buffer.concat(chunks));
  },
  get: async (key) => {
    if (!objects.has(key)) throw new Error('NoSuchKey');
    return Readable.from([objects.get(key)!], { objectMode: false });
  },
  delete: async (key) => {
    deleteCalls += 1;
    if (failing.has(key)) throw new Error(PROVIDER_TEXT);
    objects.delete(key);
  },
  deleteMany: async (keys) => {
    deleteCalls += 1;
    const failed: string[] = [];
    for (const key of keys) {
      if (failing.has(key)) failed.push(key);
      else objects.delete(key);
    }
    return failed;
  },
  list: async function* (prefix) {
    for (const key of [...objects.keys()]) if (key.startsWith(prefix)) yield key;
  },
};

const workerMode = process.env.JOBS_WORKER_MODE;
beforeAll(async () => {
  process.env.JOBS_WORKER_MODE = 'off';
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  if (workerMode === undefined) delete process.env.JOBS_WORKER_MODE;
  else process.env.JOBS_WORKER_MODE = workerMode;
  prisma = app.get(PrismaService);
  files = app.get(AgentFilesService, { strict: false });
  retention = app.get(AgentFilesRetentionHandler, { strict: false });
  orphans = app.get(AgentFilesOrphanHandler, { strict: false });
  doctor = app.get(AgentFilesRetentionDoctorCheck, { strict: false });
  // The test deployment has no configured storage: the store, the jobs, the removal hook and the run delete get one fake.
  const fakeSettings = { getNamespace: async (key: string) => (key === 'files' ? settings : undefined) };
  Object.assign(files as unknown as Record<string, unknown>, { objects: memory, systemSettings: fakeSettings, now: () => new Date(Date.now() + clockOffset) });
  Object.assign(retention as unknown as Record<string, unknown>, { objects: memory, systemSettings: fakeSettings });
  Object.assign(orphans as unknown as Record<string, unknown>, { objects: memory });
  Object.assign(doctor as unknown as Record<string, unknown>, { systemSettings: fakeSettings });
  Object.assign(app.get(AgentFilesUserRemoval, { strict: false }) as unknown as Record<string, unknown>, { objects: memory });
  Object.assign(app.get(RunDeleteService, { strict: false }) as unknown as Record<string, unknown>, { store: { put: async () => undefined, get: async () => null, delete: memory.delete } });
});
afterAll(async () => {
  await app?.close();
});
beforeEach(async () => {
  settings = {};
  clockOffset = 0;
  failing.clear();
  deleteCalls = 0;
  // Each test starts from an empty store: the jobs are deployment-wide.
  await prisma.agentFile.deleteMany({});
  objects.clear();
  await prisma.auditEvent.deleteMany({ where: { action: { in: [AGENT_FILES_RETENTION_AUDIT_ACTION, AGENT_FILES_ORPHANS_AUDIT_ACTION] } } });
  await prisma.job.deleteMany({ where: { type: { in: [AGENT_FILES_RETENTION_JOB, AGENT_FILES_ORPHANS_JOB] } } });
});

type Session = { token: string; userId: string };
let users = 0;
async function login(role: 'contributor' | 'admin' = 'contributor'): Promise<Session> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `afr-${++users}-${stamp}@example.test`, role } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { token, userId: me.json<{ data: { id: string } }>().data.id };
}
const user = async (): Promise<FileOwner> => ({ userId: (await login()).userId });
const bytes = (text: string) => Readable.from([Buffer.from(text)], { objectMode: false });
const put = (owner: FileOwner, name = 'statement.pdf', extra: { runId?: string } = {}) => files.put(owner, { source: 'download', name, ...extra }, bytes('%PDF-1.7\n'));
const rowOf = (id: string) => prisma.agentFile.findUniqueOrThrow({ where: { id } });
async function codeOf(p: Promise<unknown>): Promise<AgentFileErrorCode | 'resolved' | 'other'> {
  try {
    await p;
    return 'resolved';
  } catch (e) {
    return e instanceof AgentFileError ? e.code : 'other';
  }
}
const pass = (at = Date.now() + clockOffset) => retention.purge(randomUUID(), at);

describe('agent files retention (E57.3, #1136)', () => {
  it('makes a file unreadable at its expiry, before the job ran', async () => {
    const owner = await user();
    const file = await put(owner);
    expect(file.expiresAt.getTime() - file.createdAt.getTime()).toBe(24 * HOUR);

    // One second before: still served.
    clockOffset = 24 * HOUR - 60_000;
    expect((await files.open(owner, file.id)).meta.id).toBe(file.id);
    expect((await files.list(owner)).items.map((f) => f.id)).toEqual([file.id]);

    // At the expiry: gone for every read, though the row is `ready` and the object is still stored.
    clockOffset = 24 * HOUR;
    expect(await codeOf(files.open(owner, file.id))).toBe('FILE_EXPIRED');
    expect(await codeOf(files.open(owner, file.handle))).toBe('FILE_EXPIRED');
    expect(await codeOf(files.get(owner, file.id))).toBe('FILE_EXPIRED');
    expect((await files.list(owner)).items).toEqual([]);
    expect((await files.usage(owner)).files).toBe(0);
    expect(await rowOf(file.id)).toMatchObject({ state: 'ready' });
    expect(objects.has(agentFileKey(owner.userId, file.id))).toBe(true);
  });

  it('deletes the row and the object in one pass, and a second pass does nothing', async () => {
    const owner = await user();
    const old = await put(owner, 'old.pdf');
    clockOffset = 23 * HOUR;
    const fresh = await put(owner, 'fresh.pdf');
    clockOffset = 24 * HOUR + 1;

    const first = await pass();
    expect(first).toMatchObject({ keepHours: 24, expired: 1, deleted: 1, bytes: 9, objectsFailed: 0, shortened: 0 });
    expect(await rowOf(old.id)).toMatchObject({ state: 'deleted', storageKey: null });
    expect((await rowOf(old.id)).deletedAt).not.toBeNull();
    expect(objects.has(agentFileKey(owner.userId, old.id))).toBe(false);
    // The file that has an hour left is untouched.
    expect(await rowOf(fresh.id)).toMatchObject({ state: 'ready' });
    expect(objects.has(agentFileKey(owner.userId, fresh.id))).toBe(true);
    expect((await files.open(owner, fresh.id)).meta.id).toBe(fresh.id);

    const calls = deleteCalls;
    const second = await pass();
    expect(second).toMatchObject({ expired: 0, deleted: 0, bytes: 0, objectsFailed: 0 });
    expect(deleteCalls).toBe(calls);
  });

  it('retries an object delete that failed, and reports nothing deleted while its object exists', async () => {
    const owner = await user();
    const file = await put(owner);
    const key = agentFileKey(owner.userId, file.id);
    clockOffset = 25 * HOUR;
    failing.add(key);

    const first = await pass();
    expect(first).toMatchObject({ expired: 1, deleted: 0, bytes: 0, objectsFailed: 1 });
    // Unreadable, and the row still names the object that is still there.
    expect(await rowOf(file.id)).toMatchObject({ state: 'deleted', storageKey: key });
    expect(objects.has(key)).toBe(true);
    expect(await codeOf(files.open(owner, file.id))).toBe('FILE_EXPIRED');

    failing.clear();
    const second = await pass();
    expect(second).toMatchObject({ expired: 0, deleted: 1, bytes: 9, objectsFailed: 0 });
    expect(await rowOf(file.id)).toMatchObject({ state: 'deleted', storageKey: null });
    expect(objects.has(key)).toBe(false);
  });

  it('works on a port that deletes one object at a time', async () => {
    const owner = await user();
    const file = await put(owner);
    clockOffset = 25 * HOUR;
    const { deleteMany: _omit, ...single } = memory;
    Object.assign(retention as unknown as Record<string, unknown>, { objects: single });
    try {
      failing.add(agentFileKey(owner.userId, file.id));
      expect(await pass()).toMatchObject({ deleted: 0, objectsFailed: 1 });
      failing.clear();
      expect(await pass()).toMatchObject({ deleted: 1, objectsFailed: 0 });
    } finally {
      Object.assign(retention as unknown as Record<string, unknown>, { objects: memory });
    }
  });

  it('removes a write that never finished and a failed one after two hours, and the object an owner delete left behind', async () => {
    const owner = await user();
    const pending = await files.create(owner, { source: 'download', name: 'half.zip' });
    objects.set(agentFileKey(owner.userId, pending.id), Buffer.from('partial'));
    const failed = await files.create(owner, { source: 'download', name: 'broken.zip' });
    await prisma.agentFile.update({ where: { id: failed.id }, data: { state: 'failed', storageKey: null } });
    const removed = await put(owner, 'removed.pdf');
    failing.add(agentFileKey(owner.userId, removed.id));
    await files.remove(owner, removed.id);
    expect(await rowOf(removed.id)).toMatchObject({ state: 'deleted', storageKey: agentFileKey(owner.userId, removed.id) });
    failing.clear();

    // After one hour: the unfinished writes stay; the object the owner's delete left is removed.
    clockOffset = HOUR;
    expect(await pass()).toMatchObject({ expired: 0, deleted: 1 });
    expect(await rowOf(pending.id)).toMatchObject({ state: 'pending' });
    expect(await rowOf(failed.id)).toMatchObject({ state: 'failed' });
    expect(await rowOf(removed.id)).toMatchObject({ storageKey: null });
    expect(objects.has(agentFileKey(owner.userId, removed.id))).toBe(false);

    // After two hours they go, long before their 24 hours.
    clockOffset = 2 * HOUR + 1000;
    expect(await pass()).toMatchObject({ expired: 2, deleted: 2 });
    expect(await rowOf(pending.id)).toMatchObject({ state: 'deleted', storageKey: null });
    expect(await rowOf(failed.id)).toMatchObject({ state: 'deleted', storageKey: null });
    expect(objects.size).toBe(0);
  });

  it('forgets a deleted row a week after its object went', async () => {
    const owner = await user();
    const file = await put(owner);
    clockOffset = 25 * HOUR;
    await pass();
    clockOffset = 25 * HOUR + 6 * 24 * HOUR;
    expect(await pass()).toMatchObject({ forgotten: 0 });
    expect(await prisma.agentFile.count({ where: { id: file.id } })).toBe(1);
    clockOffset = 25 * HOUR + 7 * 24 * HOUR + 1000;
    expect(await pass()).toMatchObject({ forgotten: 1 });
    expect(await prisma.agentFile.count({ where: { id: file.id } })).toBe(0);
  });

  it('handles 50,000 expired rows across passes, each inside the job profile', async () => {
    const owner = await user();
    const created = new Date(Date.now() - 30 * HOUR);
    const expires = new Date(Date.now() - 6 * HOUR);
    const TOTAL = 50_000;
    for (let at = 0; at < TOTAL; at += 5000) {
      const rows = Array.from({ length: 5000 }, () => {
        const id = randomUUID();
        const storageKey = agentFileKey(owner.userId, id);
        objects.set(storageKey, Buffer.alloc(0));
        // A handle is unique per owner and is ten hex digits of the id: the whole id keeps 50,000 of them apart here.
        return { id, userId: owner.userId, handle: `${fileHandle(id)}${id.slice(-9)}`, source: 'download', name: 'bulk.bin', state: 'ready', size: 10n, storageKey, createdAt: created, expiresAt: expires };
      });
      await prisma.agentFile.createMany({ data: rows });
    }
    const keep = await put(owner, 'keep.pdf');
    expect(objects.size).toBe(TOTAL + 1);

    let passes = 0;
    let deleted = 0;
    let longest = 0;
    for (; passes < 5; passes++) {
      const started = Date.now();
      const totals = await pass();
      longest = Math.max(longest, Date.now() - started);
      expect(totals.expired).toBeLessThanOrEqual(AGENT_FILES_RETENTION_PASS_CAP);
      deleted += totals.deleted;
      if (totals.expired === 0 && totals.deleted === 0) break;
    }
    // Two passes do the work (25,000 each); the third finds nothing.
    expect(passes).toBe(2);
    expect(deleted).toBe(TOTAL);
    expect(longest).toBeLessThan(AGENT_FILES_RETENTION_BUDGET_MS);
    expect(retention.profile).toEqual({ maxRuntimeMs: 15 * 60_000, maxAttempts: 2 });
    expect(await prisma.agentFile.count({ where: { userId: owner.userId, state: 'deleted', storageKey: null } })).toBe(TOTAL);
    expect([...objects.keys()]).toEqual([agentFileKey(owner.userId, keep.id)]);
    expect(await rowOf(keep.id)).toMatchObject({ state: 'ready' });
  }, 600_000);

  it('stops starting batches when its time budget is spent, and the next pass goes on', async () => {
    const owner = await user();
    const file = await put(owner);
    clockOffset = 25 * HOUR;
    Object.assign(retention as unknown as Record<string, unknown>, { elapsed: () => AGENT_FILES_RETENTION_BUDGET_MS });
    try {
      expect(await pass()).toMatchObject({ expired: 0, deleted: 0 });
    } finally {
      Object.assign(retention as unknown as Record<string, unknown>, { elapsed: (since: number) => Date.now() - since });
    }
    expect(await rowOf(file.id)).toMatchObject({ state: 'ready' });
    expect(await pass()).toMatchObject({ expired: 1, deleted: 1 });
  });

  it('lowering keepHours from 24 to 1 expires older files on the next pass; raising it changes no existing expiry', async () => {
    const owner = await user();
    const old = await put(owner, 'old.pdf');
    clockOffset = 2 * HOUR;
    const recent = await put(owner, 'recent.pdf');
    clockOffset = 2 * HOUR + 30 * 60_000;

    settings = { keepHours: 1 };
    const lowered = await pass();
    expect(lowered).toMatchObject({ keepHours: 1, shortened: 2, expired: 1, deleted: 1 });
    // Older than one hour: gone. Thirty minutes old: now expires one hour after it was stored.
    expect(await rowOf(old.id)).toMatchObject({ state: 'deleted', storageKey: null });
    const shortened = await rowOf(recent.id);
    expect(shortened.state).toBe('ready');
    expect(shortened.expiresAt.getTime()).toBe(shortened.createdAt.getTime() + HOUR);
    // A file stored now gets the new period.
    const next = await put(owner, 'next.pdf');
    expect(next.expiresAt.getTime() - next.createdAt.getTime()).toBe(HOUR);

    settings = { keepHours: 720 };
    const raised = await pass();
    expect(raised).toMatchObject({ keepHours: 720, shortened: 0, expired: 0 });
    expect((await rowOf(recent.id)).expiresAt.getTime()).toBe(shortened.expiresAt.getTime());
    expect((await rowOf(next.id)).expiresAt.getTime()).toBe(next.expiresAt.getTime());
  });

  it('expires files while files are switched off', async () => {
    const owner = await user();
    const file = await put(owner);
    settings = { enabled: false };
    expect(await codeOf(files.get(owner, file.id))).toBe('FILES_OFF');
    clockOffset = 25 * HOUR;
    expect(await pass()).toMatchObject({ expired: 1, deleted: 1 });
    expect(objects.size).toBe(0);
  });

  it('deleting a run deletes its files and their objects, and no other file', async () => {
    const owner = await user();
    const db = prisma.forUser({ userId: owner.userId });
    const run = await db.run.create({ data: { userId: owner.userId, goal: 'Download the statement', trigger: 'api', status: 'succeeded' } });
    const other = await db.run.create({ data: { userId: owner.userId, goal: 'Another', trigger: 'api', status: 'succeeded' } });
    const a = await put(owner, 'a.pdf', { runId: run.id });
    const b = await put(owner, 'b.pdf', { runId: run.id });
    const kept = await put(owner, 'kept.pdf', { runId: other.id });
    const loose = await put(owner, 'loose.pdf');
    failing.add(agentFileKey(owner.userId, b.id));

    await app.get(RunDeleteService, { strict: false }).deleteOne(owner.userId, run.id);
    expect(await codeOf(files.open(owner, a.id))).toBe('FILE_NOT_FOUND');
    expect(await codeOf(files.open(owner, b.id))).toBe('FILE_NOT_FOUND');
    expect(await rowOf(a.id)).toMatchObject({ state: 'deleted', runId: null, storageKey: null });
    expect(objects.has(agentFileKey(owner.userId, a.id))).toBe(false);
    // The object that could not be removed keeps its row's key, and the next retention pass removes it.
    expect(await rowOf(b.id)).toMatchObject({ state: 'deleted', runId: null, storageKey: agentFileKey(owner.userId, b.id) });
    failing.clear();
    expect(await pass()).toMatchObject({ expired: 0, deleted: 1 });
    expect(objects.has(agentFileKey(owner.userId, b.id))).toBe(false);

    expect((await files.list(owner)).items.map((f) => f.id).sort()).toEqual([kept.id, loose.id].sort());
    expect(objects.size).toBe(2);
  });

  it('deletes the files of a benchmark trial that has ended or is gone, keeps a running trial\'s and the owner\'s (#1159)', async () => {
    const owner = await user();
    const bench = await prisma.benchmark.create({ data: { userId: owner.userId, name: 'Retention', suiteKey: 'core', suiteVersion: 6, status: 'running', config: {}, appVersion: '0.0.0-test' } });
    const trial = (status: string, i: number) => prisma.benchmarkTrial.create({ data: { benchmarkId: bench.id, challengeId: 'nav-lookup', policyRef: 'builtin:balanced', policyLabel: 'Balanced', trialIndex: i, seed: `${i}`.padStart(32, '0'), status } });
    const [ended, skipped, running, pending] = [await trial('graded', 0), await trial('skipped', 1), await trial('running', 2), await trial('pending', 3)];
    const gone = randomUUID();
    const swept = [await put({ ...owner, trialId: ended.id }, 'ended.pdf'), await put({ ...owner, trialId: skipped.id }, 'skipped.pdf'), await put({ ...owner, trialId: gone }, 'gone.pdf')];
    const kept = [await put({ ...owner, trialId: running.id }, 'running.pdf'), await put({ ...owner, trialId: pending.id }, 'pending.pdf'), await put(owner, 'owner.pdf')];
    expect(await pass()).toMatchObject({ expired: 3, trialFiles: 3, deleted: 3 });
    for (const f of swept) expect(await rowOf(f.id)).toMatchObject({ state: 'deleted', storageKey: null });
    for (const f of kept) expect((await rowOf(f.id)).state).toBe('ready');
    expect(await pass()).toMatchObject({ trialFiles: 0 });
    await prisma.benchmark.delete({ where: { id: bench.id } });
  });

  it('deleting the account deletes every file of it, rows and objects, and nobody else\'s', async () => {
    const leaving = await user();
    const staying = await user();
    const a = await put(leaving, 'a.pdf');
    const b = await put(leaving, 'b.pdf');
    const theirs = await put(staying, 'theirs.pdf');
    const job = await prisma.job.create({ data: { type: 'user.data.purge', status: 'running', reason: 'backfill', payload: {} } });

    const counts = await app.get(UserPurgeRunner, { strict: false }).purgeAndRemoveUser(leaving.userId, job.id);
    expect(counts).toMatchObject({ usersDeleted: 1, 'agent-files.objects.objectsDeleted': 2, 'agent-files.objects.objectsFailed': 0 });
    expect(await prisma.agentFile.count({ where: { id: { in: [a.id, b.id] } } })).toBe(0);
    expect([...objects.keys()]).toEqual([agentFileKey(staying.userId, theirs.id)]);
    expect((await files.open(staying, theirs.id)).meta.id).toBe(theirs.id);
    await prisma.job.delete({ where: { id: job.id } });
  });

  it('the orphan sweep deletes an object with no row, and never an object a row holds', async () => {
    const owner = await user();
    const ready = await put(owner, 'ready.pdf');
    const pending = await files.create(owner, { source: 'download', name: 'arriving.zip' });
    objects.set(agentFileKey(owner.userId, pending.id), Buffer.from('partial'));
    // Expired and marked deleted, but its object delete failed: the row still holds the key, so retention owns it, not the sweep.
    const held = await put(owner, 'held.pdf');
    await prisma.agentFile.update({ where: { id: held.id }, data: { state: 'deleted', deletedAt: new Date() } });
    // No row: a data reset removed it, or a crash left it.
    const orphan = agentFileKey(owner.userId, randomUUID());
    const strangers = agentFileKey(randomUUID(), randomUUID());
    objects.set(orphan, Buffer.from('left behind'));
    objects.set(strangers, Buffer.from('left behind'));
    // A row that says its object is gone, while one is there.
    const stale = await put(owner, 'stale.pdf');
    await prisma.agentFile.update({ where: { id: stale.id }, data: { state: 'deleted', deletedAt: new Date(), storageKey: null } });
    // Not a file key, and another prefix: left alone.
    objects.set('agent-files/notes.txt', Buffer.from('?'));
    objects.set(`runs/${owner.userId}/x/1-shot.jpg`, Buffer.from('jpg'));

    const totals = await orphans.sweep(randomUUID());
    expect(totals).toEqual({ supported: true, listed: 7, deleted: 3, failed: 0, unrecognised: 1 });
    expect([...objects.keys()].sort()).toEqual(
      [agentFileKey(owner.userId, ready.id), agentFileKey(owner.userId, pending.id), agentFileKey(owner.userId, held.id), 'agent-files/notes.txt', `runs/${owner.userId}/x/1-shot.jpg`].sort(),
    );
    expect((await files.open(owner, ready.id)).meta.id).toBe(ready.id);
    // A second sweep finds nothing to delete.
    expect(await orphans.sweep(randomUUID())).toMatchObject({ listed: 4, deleted: 0 });
  });

  it('the orphan sweep is skipped on storage that cannot list, and survives a listing that fails', async () => {
    const owner = await user();
    const orphan = agentFileKey(owner.userId, randomUUID());
    objects.set(orphan, Buffer.from('x'));
    const { list: _omit, ...noList } = memory;
    Object.assign(orphans as unknown as Record<string, unknown>, { objects: noList });
    expect(await orphans.sweep(randomUUID())).toEqual({ supported: false, listed: 0, deleted: 0, failed: 0, unrecognised: 0 });
    Object.assign(orphans as unknown as Record<string, unknown>, {
      objects: {
        ...memory,
        list: async function* () {
          throw new Error(PROVIDER_TEXT);
        },
      },
    });
    expect(await orphans.sweep(randomUUID())).toMatchObject({ supported: false, deleted: 0 });
    Object.assign(orphans as unknown as Record<string, unknown>, { objects: memory });
    expect(objects.has(orphan)).toBe(true);
  });

  it('the crons only enqueue their job', async () => {
    const task = app.get(AgentFilesRetentionTask, { strict: false });
    await task.handleCron();
    await task.handleOrphansCron();
    expect(await prisma.job.count({ where: { type: AGENT_FILES_RETENTION_JOB } })).toBe(1);
    expect(await prisma.job.count({ where: { type: AGENT_FILES_ORPHANS_JOB } })).toBe(1);
  });

  it('writes one audit totals event per pass with counts and bytes, and no file name, handle, key or owner anywhere', async () => {
    const owner = await user();
    const file = await put(owner, 'Q3 payroll (confidential).pdf');
    const key = agentFileKey(owner.userId, file.id);
    clockOffset = 25 * HOUR;
    failing.add(key);
    const logged: string[] = [];
    const spies = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map((level) =>
      jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => void logged.push(args.map((a) => (a instanceof Error ? `${a.name}: ${a.message}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' '))),
    );
    const jobs = [randomUUID(), randomUUID(), randomUUID()];
    try {
      await retention.purge(jobs[0]!, Date.now() + clockOffset);
      failing.clear();
      await retention.purge(jobs[1]!, Date.now() + clockOffset);
      objects.set(agentFileKey(owner.userId, randomUUID()), Buffer.from('x'));
      await orphans.sweep(jobs[2]!);
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
    const events = await prisma.auditEvent.findMany({ where: { targetType: 'job', targetId: { in: jobs } }, orderBy: { createdAt: 'asc' } });
    expect(events.map((e) => [e.action, e.targetId])).toEqual([
      [AGENT_FILES_RETENTION_AUDIT_ACTION, jobs[0]],
      [AGENT_FILES_RETENTION_AUDIT_ACTION, jobs[1]],
      [AGENT_FILES_ORPHANS_AUDIT_ACTION, jobs[2]],
    ]);
    expect(events[0]!.meta).toEqual({ keepHours: 24, shortened: 0, expired: 1, trialFiles: 0, deleted: 0, bytes: 0, objectsFailed: 1, forgotten: 0 });
    expect(events[1]!.meta).toEqual({ keepHours: 24, shortened: 0, expired: 0, trialFiles: 0, deleted: 1, bytes: 9, objectsFailed: 0, forgotten: 0 });
    expect(events[2]!.meta).toEqual({ supported: true, listed: 1, deleted: 1, failed: 0, unrecognised: 0 });
    expect(events.every((e) => e.actorUserId === null)).toBe(true);

    const text = `${JSON.stringify(events)}\n${logged.join('\n')}`;
    expect(logged.join('\n')).toContain(AGENT_FILES_RETENTION_JOB);
    for (const secret of ['payroll', 'confidential', '.pdf', file.handle, file.id, key, owner.userId, 'AKIAPROVIDERSECRET0001', 'private-bucket']) expect(text).not.toContain(secret);
  });
});

describe('the agent files Doctor check (E57.3, #1136)', () => {
  const succeeded = (hoursAgo: number) => prisma.job.create({ data: { type: AGENT_FILES_RETENTION_JOB, status: 'succeeded', reason: 'backfill', payload: {}, finishedAt: new Date(Date.now() - hoursAgo * HOUR) } });

  it('is registered under a permanent id', () => {
    expect([doctor.id, doctor.category]).toEqual(['runs.agent_files_retention', 'runs']);
  });

  it('skips before the first run, warns when the job never succeeded, and passes after a success', async () => {
    expect(await doctor.run()).toMatchObject({ status: 'skip' });
    const queued = await prisma.job.create({ data: { type: AGENT_FILES_RETENTION_JOB, status: 'failed', reason: 'backfill', payload: {} } });
    expect(await doctor.run()).toMatchObject({ status: 'warn' });
    await prisma.job.delete({ where: { id: queued.id } });

    const job = await succeeded(1);
    await prisma.auditEvent.create({ data: { action: AGENT_FILES_RETENTION_AUDIT_ACTION, targetType: 'job', targetId: job.id, meta: { keepHours: 24, deleted: 4, bytes: 4096, objectsFailed: 0 } } });
    const outcome = await doctor.run();
    expect(outcome.status).toBe('pass');
    expect(outcome.detail).toContain('deleting 4 file(s)');
    expect(outcome.data).toMatchObject({ deleted: 4, bytes: 4096, keepHours: 24, liveFiles: 0, liveBytes: 0, ownersNearQuota: 0 });
  });

  it('warns after 3 hours without a success', async () => {
    await succeeded(2.9);
    expect(await doctor.run()).toMatchObject({ status: 'pass' });
    await prisma.job.deleteMany({ where: { type: AGENT_FILES_RETENTION_JOB } });
    await succeeded(3.1);
    const outcome = await doctor.run();
    expect(outcome.status).toBe('warn');
    expect(outcome.detail).toContain('has not succeeded in 3 hours');
    // A later success clears it.
    await succeeded(0.1);
    expect(await doctor.run()).toMatchObject({ status: 'pass' });
  });

  it('warns when an owner holds more than 80% of the storage one owner may hold, and names no owner', async () => {
    await succeeded(0.5);
    const owner = await user();
    settings = { ownerQuotaMb: 1 };
    const big = await files.put(owner, { source: 'owner', name: 'big.bin' }, Readable.from([Buffer.alloc(800 * 1024, 7)], { objectMode: false }));
    expect(await doctor.run()).toMatchObject({ status: 'pass', data: { liveFiles: 1, liveBytes: 800 * 1024, ownersNearQuota: 0 } });
    await files.put(owner, { source: 'owner', name: 'more.bin' }, Readable.from([Buffer.alloc(40 * 1024, 7)], { objectMode: false }));
    const outcome = await doctor.run();
    expect(outcome).toMatchObject({ status: 'warn', data: { liveFiles: 2, ownersNearQuota: 1 } });
    expect(outcome.detail).toContain('more than 80%');
    expect(`${outcome.detail} ${JSON.stringify(outcome.data)}`).not.toContain(owner.userId);
    // A deleted file no longer counts.
    await files.remove(owner, big.id);
    expect(await doctor.run()).toMatchObject({ status: 'pass', data: { liveFiles: 1, ownersNearQuota: 0 } });
  });
});

describe('the administrator\'s agent files settings (E57.3, #1136)', () => {
  const get = (s: Session) => app.inject({ method: 'GET', url: '/api/admin/files/settings', headers: { authorization: `Bearer ${s.token}` } });
  const putSettings = (s: Session, payload: unknown) => app.inject({ method: 'PUT', url: '/api/admin/files/settings', headers: { authorization: `Bearer ${s.token}` }, payload: payload as object });

  it('answers the settings and the usage to an administrator only', async () => {
    const admin = await login('admin');
    const contributor = await login();
    expect((await app.inject({ method: 'GET', url: '/api/admin/files/settings' })).statusCode).toBe(401);
    expect((await get(contributor)).statusCode).toBe(403);
    expect((await putSettings(contributor, { keepHours: 1 })).statusCode).toBe(403);

    const a = await user();
    const b = await user();
    await put(a);
    await put(a);
    await put(b);
    const expired = await put(b);
    await prisma.agentFile.update({ where: { id: expired.id }, data: { expiresAt: new Date(Date.now() - 1000) } });

    const res = await get(admin);
    expect(res.statusCode).toBe(200);
    const body = res.json<{ data: Record<string, unknown> }>().data;
    expect(body).toMatchObject({ enabled: expect.any(Boolean), keepHours: expect.any(Number), maxFileMb: expect.any(Number), ownerQuotaMb: expect.any(Number) });
    expect(body.usage).toEqual({ files: 3, bytes: 27, owners: 2 });
    // Counts only.
    expect(res.body).not.toContain('statement');
    expect(res.body).not.toContain(a.userId);
  });

  it('writes the settings, records an audit event, and refuses a value out of range or an unknown key', async () => {
    const admin = await login('admin');
    const before = (await get(admin)).json<{ data: FilesSettings }>().data;
    try {
      const res = await putSettings(admin, { keepHours: 6, ownerQuotaMb: 2048 });
      expect(res.statusCode).toBe(200);
      expect(res.json<{ data: FilesSettings }>().data).toMatchObject({ enabled: before.enabled, keepHours: 6, maxFileMb: before.maxFileMb, ownerQuotaMb: 2048 });
      // The same document /api/system-settings reads.
      const doc = await app.inject({ method: 'GET', url: '/api/system-settings', headers: { authorization: `Bearer ${admin.token}` } });
      expect(doc.json<{ data: { files: FilesSettings } }>().data.files).toMatchObject({ keepHours: 6, ownerQuotaMb: 2048 });

      const event = await prisma.auditEvent.findFirst({ where: { action: FILES_SETTINGS_CHANGED_AUDIT_ACTION, actorUserId: admin.userId }, orderBy: { createdAt: 'desc' } });
      expect(event).toMatchObject({ targetType: 'system_settings', targetId: 'files' });
      expect(event!.meta).toMatchObject({ changed: expect.arrayContaining(['keepHours', 'ownerQuotaMb']), keepHours: 6, ownerQuotaMb: 2048 });

      // A write that changes nothing records nothing.
      const count = await prisma.auditEvent.count({ where: { action: FILES_SETTINGS_CHANGED_AUDIT_ACTION, actorUserId: admin.userId } });
      expect((await putSettings(admin, { keepHours: 6 })).statusCode).toBe(200);
      expect(await prisma.auditEvent.count({ where: { action: FILES_SETTINGS_CHANGED_AUDIT_ACTION, actorUserId: admin.userId } })).toBe(count);

      for (const bad of [{ keepHours: 0 }, { keepHours: 721 }, { maxFileMb: 501 }, { keepHours: 1.5 }, { enabled: 'yes' }, { keepDays: 3 }]) {
        expect([bad, (await putSettings(admin, bad)).statusCode]).toEqual([bad, 400]);
      }
      expect((await get(admin)).json<{ data: FilesSettings }>().data.keepHours).toBe(6);
    } finally {
      await putSettings(admin, { enabled: before.enabled, keepHours: before.keepHours, maxFileMb: before.maxFileMb, ownerQuotaMb: before.ownerQuotaMb });
    }
  });
});
