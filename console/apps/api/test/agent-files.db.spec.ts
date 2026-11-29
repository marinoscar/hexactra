// The agent file store (E57.2, #1135) against a real, migrated and seeded database: streamed put and get with constant memory, the
// size cap, the owner quota under concurrent writes, owner and trial scoping, the sniffed type, the sanitised name, the fixed expiry,
// the FILES_OFF switch, and what telemetry carries. The objects are kept by a fake of the storage port that writes files in a
// temporary directory: this checks the store's own streaming, not the S3 driver's (the platform's).
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import { Logger } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { agentFileKey } from '../src/agent-files/agent-file-keys';
import { AgentFileError, type AgentFileErrorCode } from '../src/agent-files/agent-files.errors';
import { AgentFileMetrics } from '../src/agent-files/agent-files.metrics';
import type { AgentFileObjects } from '../src/agent-files/agent-files.objects';
import { AGENT_FILE_CREATED_AUDIT_ACTION, AGENT_FILE_DELETED_AUDIT_ACTION, AgentFilesService, type AgentFileMeta, type FileOwner } from '../src/agent-files/agent-files.service';
import { FILES_SETTINGS_DEFAULTS, type FilesSettings } from '../src/agent-files/agent-files.settings';
import { createApp } from '../src/main';
import { PrismaService } from '../src/prisma/prisma.service';
import { RunDeleteService } from '../src/tasks/run-delete.service';
import { installMemoryTracing, spanText } from './helpers/otel-memory';

const MB = 1024 * 1024;
const stamp = `${Date.now()}`;

let app: NestFastifyApplication;
let prisma: PrismaService;
let files: AgentFilesService;
let dir: string;

// ── the fakes ───────────────────────────────────────────────────────────────

/** What the stored settings say; a test changes it. */
let settings: Partial<FilesSettings> = {};
/** Added to the clock, in milliseconds. */
let clockOffset = 0;
const metricCalls: { key: string; value: number; attrs: Record<string, unknown> }[] = [];
const objectTypes = new Map<string, string>();
/** Makes the next `put`, `get` or `delete` of the fake fail, with a message a provider might send. */
let failNext: 'put' | 'get' | 'delete' | null = null;
const PROVIDER_TEXT = 'AccessDenied: key AKIAPROVIDERSECRET0001 may not write s3://private-bucket';

const pathOf = (key: string) => join(dir, encodeURIComponent(key));
const stored = () => readdirSync(dir).map((f) => decodeURIComponent(f));

/** The storage port over files in a temporary directory. A failed `put` LEAVES what it wrote, so the store's own cleanup is what is checked. */
const disk: AgentFileObjects = {
  put: async (key, body, contentType) => {
    if (failNext === 'put') {
      failNext = null;
      body.destroy();
      throw new Error(PROVIDER_TEXT);
    }
    objectTypes.set(key, contentType);
    await pipeline(body, createWriteStream(pathOf(key)));
  },
  get: async (key) => {
    if (failNext === 'get') {
      failNext = null;
      throw new Error(PROVIDER_TEXT);
    }
    if (!existsSync(pathOf(key))) throw new Error('NoSuchKey');
    return createReadStream(pathOf(key));
  },
  delete: async (key) => {
    if (failNext === 'delete') {
      failNext = null;
      throw new Error(PROVIDER_TEXT);
    }
    rmSync(pathOf(key), { force: true });
  },
};

type Internals = { objects?: AgentFileObjects; systemSettings?: { getNamespace: (key: string) => Promise<unknown> }; now: () => Date };
const internals = () => files as unknown as Internals;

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
  dir = mkdtempSync(join(tmpdir(), 'agent-files-spec-'));
  // The test deployment has no configured storage, settings document or metrics exporter: the store gets fakes of all three.
  internals().objects = disk;
  internals().systemSettings = { getNamespace: async (key) => (key === 'files' ? settings : undefined) };
  internals().now = () => new Date(Date.now() + clockOffset);
  (app.get(AgentFileMetrics, { strict: false }) as unknown as { metrics: unknown }).metrics = {
    add: (key: string, value: number, attrs: Record<string, unknown>) => void metricCalls.push({ key, value, attrs }),
  };
});
afterAll(async () => {
  await app?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  settings = {};
  clockOffset = 0;
  failNext = null;
  internals().objects = disk;
});

let users = 0;
async function user(): Promise<FileOwner> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `agent-files-${++users}-${stamp}@example.test`, role: 'contributor' } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { userId: me.json<{ data: { id: string } }>().data.id };
}

/** A stream of `total` generated bytes, and its sha256. `every` is called each `step` bytes, between chunks. */
function generated(total: number, chunk: Buffer = CHUNK, every?: () => void, step = 50 * MB) {
  const hash = createHash('sha256');
  let sent = 0;
  let mark = step;
  const stream = Readable.from(
    (async function* () {
      while (sent < total) {
        const part = total - sent >= chunk.length ? chunk : chunk.subarray(0, total - sent);
        hash.update(part);
        sent += part.length;
        if (every && sent >= mark) {
          mark += step;
          every();
        }
        // With `every`, each chunk is its own allocation: a store that kept the chunks would be seen holding them.
        yield every ? Buffer.from(part) : part;
      }
    })(),
    { objectMode: false },
  );
  return { stream, sha256: () => hash.digest('hex'), sent: () => sent };
}
const CHUNK = Buffer.from(Array.from({ length: 256 * 1024 }, (_, i) => (i * 31 + (i >> 8)) % 251));
const bytes = (text: string | Buffer) => Readable.from([Buffer.isBuffer(text) ? text : Buffer.from(text)], { objectMode: false });
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]), Buffer.alloc(64, 1)]);

async function read(stream: Readable, every?: () => void, step = 50 * MB): Promise<{ size: number; sha256: string }> {
  const hash = createHash('sha256');
  let size = 0;
  let mark = step;
  for await (const c of stream) {
    hash.update(c as Buffer);
    size += (c as Buffer).length;
    if (every && size >= mark) {
      mark += step;
      every();
    }
  }
  return { size, sha256: hash.digest('hex') };
}

async function codeOf(p: Promise<unknown>): Promise<AgentFileErrorCode | 'resolved' | 'other'> {
  try {
    await p;
    return 'resolved';
  } catch (e) {
    return e instanceof AgentFileError ? e.code : 'other';
  }
}

const rowOf = (id: string) => prisma.agentFile.findUniqueOrThrow({ where: { id } });
/** A full garbage collection, so what is measured is memory still held, not garbage waiting to be collected. */
setFlagsFromString('--expose-gc');
const collect = runInNewContext('gc') as () => void;
/** Memory still held after a collection: the JavaScript heap and what buffers hold outside it. */
const held = () => {
  // Twice: memory held by buffers outside the heap is released by the sweep that follows a collection.
  collect();
  collect();
  const m = process.memoryUsage();
  return m.heapUsed + m.external;
};

describe('the agent file store (#1135)', () => {
  it('stores a stream and reads it back: a ready row, the object under agent-files/<userId>/<id>, by id or by handle', async () => {
    const owner = await user();
    const run = await prisma.forUser({ userId: owner.userId }).run.create({ data: { userId: owner.userId, goal: 'Download the statement', trigger: 'api', status: 'running' } });
    const text = 'date,amount\n2026-03-01,12.50\n';
    const pending = await files.create(owner, { source: 'download', name: 'march.csv', runId: run.id, origin: 'https://secure.bank.example.co.uk/statements/march.csv?acct=1' });
    expect(pending).toMatchObject({ state: 'pending', size: 0, sha256: null, source: 'download', runId: run.id, chatId: null, trialId: null, name: 'march.csv', originDomain: 'example.co.uk' });
    expect(pending.handle).toMatch(/^file_[0-9a-f]{10}$/);
    expect(pending.handle).toBe(`file_${pending.id.replace(/-/g, '').slice(0, 10)}`);

    const ready = await files.write(owner, pending.id, bytes(text));
    expect(ready).toMatchObject({ id: pending.id, state: 'ready', size: text.length, sha256: createHash('sha256').update(text).digest('hex'), contentType: 'text/csv', mismatch: false, failureCode: null });
    expect(ready).not.toHaveProperty('storageKey');

    const key = agentFileKey(owner.userId, pending.id);
    expect(key).toBe(`agent-files/${owner.userId}/${pending.id}`);
    expect((await rowOf(pending.id)).storageKey).toBe(key);
    expect(stored()).toContain(key);
    expect(objectTypes.get(key)).toBe('text/csv');

    expect(await files.get(owner, pending.id)).toEqual(ready);
    expect(await files.get(owner, pending.handle)).toEqual(ready);
    const opened = await files.open(owner, pending.handle);
    expect(opened.meta).toEqual(ready);
    expect(await read(opened.stream)).toEqual({ size: text.length, sha256: ready.sha256 });

    const second = await files.put(owner, { source: 'owner', name: 'notes.txt', origin: 'ignored.example.com' }, bytes('hello'));
    expect(second).toMatchObject({ state: 'ready', source: 'owner', originDomain: null, contentType: 'text/plain', runId: null });
    expect((await files.list(owner)).items.map((f) => f.id)).toEqual([second.id, pending.id]);
    expect((await files.list(owner, { runId: run.id })).items.map((f) => f.id)).toEqual([pending.id]);
    expect((await files.list(owner, { source: 'owner' })).items.map((f) => f.id)).toEqual([second.id]);
    const page = await files.list(owner, { limit: 1 });
    expect(page.items.map((f) => f.id)).toEqual([second.id]);
    expect(page.nextCursor).toBe(second.id);
    expect(await files.list(owner, { limit: 1, cursor: page.nextCursor! })).toEqual({ items: [ready], nextCursor: null });
    expect(await files.usage(owner)).toEqual({ files: 2, bytes: text.length + 5, quotaUsedBytes: text.length + 5, quotaBytes: 5120 * MB, maxFileBytes: 500 * MB });
    expect(await files.available()).toBe(true);
  });

  it('writes a 500 MB stream and reads it back with constant memory; the sha256 matches', async () => {
    const owner = await user();
    const total = 500 * MB;
    // Held memory is sampled every 50 MB, while the file is written and again while it is read back.
    const before = held();
    const samples: number[] = [];
    const sample = () => void samples.push(held() - before);
    const source = generated(total, CHUNK, sample);
    const meta = await files.put(owner, { source: 'download', name: 'big.bin' }, source.stream);
    const back = await read((await files.open(owner, meta.id)).stream, sample);
    expect(samples).toHaveLength(20);
    const sha256 = source.sha256();
    expect(meta).toMatchObject({ state: 'ready', size: total, sha256 });
    expect(back).toEqual({ size: total, sha256 });
    expect(statSync(pathOf(agentFileKey(owner.userId, meta.id))).size).toBe(total);
    // A store that held the file, or a tenth of it, would hold 50 MB or more. Streaming holds a few chunks at any moment.
    expect(Math.max(...samples)).toBeLessThan(16 * MB);
    await files.remove(owner, meta.id);
    expect(stored()).not.toContain(agentFileKey(owner.userId, meta.id));

    // The measurement itself: storage that holds a whole file before writing it is seen holding it.
    const holding: number[] = [];
    internals().objects = {
      ...disk,
      put: async (key, body, contentType) => {
        const chunks: Buffer[] = [];
        for await (const c of body) chunks.push(c as Buffer);
        holding.push(held() - before);
        await disk.put(key, Readable.from(chunks, { objectMode: false }), contentType);
      },
    };
    const control = await files.put(owner, { source: 'download', name: 'held.bin' }, generated(100 * MB, CHUNK, () => undefined).stream);
    expect(holding[0]).toBeGreaterThan(50 * MB);
    await files.remove(owner, control.id);
  }, 300_000);

  it('aborts a stream longer than maxFileMb: the partial object is deleted and the row is failed with FILE_TOO_LARGE', async () => {
    settings = { maxFileMb: 1 };
    const owner = await user();
    const source = generated(40 * MB);
    const pending = await files.create(owner, { source: 'download', name: 'too-big.zip' });
    await expect(files.write(owner, pending.id, source.stream)).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' });
    // Stopped soon after the cap, not after the whole stream.
    expect(source.sent()).toBeLessThan(4 * MB);
    expect(stored()).not.toContain(agentFileKey(owner.userId, pending.id));
    expect(await rowOf(pending.id)).toMatchObject({ state: 'failed', failureCode: 'FILE_TOO_LARGE', storageKey: null, sha256: null });
    expect(await files.get(owner, pending.id)).toMatchObject({ state: 'failed', failureCode: 'FILE_TOO_LARGE' });
    expect(await codeOf(files.open(owner, pending.id))).toBe('FILE_NOT_FOUND');
    expect((await files.list(owner)).items).toEqual([]);

    // A size the source announced is refused before a row exists; a caller's own lower cap applies too.
    expect(await codeOf(files.create(owner, { source: 'download', name: 'x', expectedSize: 2 * MB }))).toBe('FILE_TOO_LARGE');
    settings = {};
    const capped = await files.create(owner, { source: 'benchmark', name: 'fixture.bin' });
    await expect(files.write(owner, capped.id, generated(2 * MB).stream, { maxBytes: MB })).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' });
    expect(await rowOf(capped.id)).toMatchObject({ state: 'failed', failureCode: 'FILE_TOO_LARGE' });
    expect(stored().filter((k) => k.includes(owner.userId))).toEqual([]);
  });

  it('lets exactly one of two concurrent writes through when together they exceed the quota', async () => {
    settings = { ownerQuotaMb: 1 };
    const owner = await user();
    const a = await files.create(owner, { source: 'download', name: 'a.bin' });
    const b = await files.create(owner, { source: 'download', name: 'b.bin' });
    const results = await Promise.allSettled([files.write(owner, a.id, generated(700 * 1024).stream), files.write(owner, b.id, generated(700 * 1024).stream)]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ code: 'QUOTA_EXCEEDED' });
    const rows = await prisma.agentFile.findMany({ where: { userId: owner.userId }, orderBy: { state: 'asc' } });
    expect(rows.map((r) => [r.state, r.failureCode])).toEqual([
      ['failed', 'QUOTA_EXCEEDED'],
      ['ready', null],
    ]);
    // Only the winner's object is left.
    expect(stored().filter((k) => k.includes(owner.userId))).toEqual([agentFileKey(owner.userId, rows[1]!.id)]);
    expect(await files.usage(owner)).toMatchObject({ files: 1, bytes: 700 * 1024, quotaBytes: MB });

    // Many at once: the quota holds whatever the order (six files of 300 KB into 1 MB: three fit).
    const many = await user();
    const pending = await Promise.all(Array.from({ length: 6 }, (_, i) => files.create(many, { source: 'web', name: `${i}.bin` })));
    const settled = await Promise.allSettled(pending.map((p) => files.write(many, p.id, generated(300 * 1024).stream)));
    expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
    for (const r of settled) if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'QUOTA_EXCEEDED' });
    expect(await files.usage(many)).toMatchObject({ files: 3, bytes: 900 * 1024 });
    expect(stored().filter((k) => k.includes(many.userId))).toHaveLength(3);
  });

  it('checks the quota at create and again while streaming', async () => {
    settings = { ownerQuotaMb: 1 };
    const owner = await user();
    await files.put(owner, { source: 'owner', name: 'first.bin' }, generated(600 * 1024).stream);
    // While streaming: a long file is stopped at the next check, long before its end.
    const long = generated(200 * MB);
    const pending = await files.create(owner, { source: 'download', name: 'long.bin' });
    await expect(files.write(owner, pending.id, long.stream)).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });
    expect(long.sent()).toBeLessThan(40 * MB);
    expect(await rowOf(pending.id)).toMatchObject({ state: 'failed', failureCode: 'QUOTA_EXCEEDED', storageKey: null });
    expect(stored()).not.toContain(agentFileKey(owner.userId, pending.id));
    // At create: an announced size that cannot fit, and an owner with no room left.
    expect(await codeOf(files.create(owner, { source: 'download', name: 'x', expectedSize: 500 * 1024 }))).toBe('QUOTA_EXCEEDED');
    await files.put(owner, { source: 'owner', name: 'second.bin' }, generated(424 * 1024).stream);
    expect(await files.usage(owner)).toMatchObject({ bytes: MB, quotaUsedBytes: MB, quotaBytes: MB });
    expect(await codeOf(files.create(owner, { source: 'download', name: 'x' }))).toBe('QUOTA_EXCEEDED');
    // An expired file no longer counts.
    clockOffset = 25 * 3_600_000;
    expect(await files.usage(owner)).toMatchObject({ files: 0, bytes: 0, quotaUsedBytes: 0 });
    expect(await codeOf(files.create(owner, { source: 'download', name: 'x' }))).toBe('resolved');
  });

  it('never lets a user read, list, write or delete another user\'s file', async () => {
    const alice = await user();
    const bob = await user();
    const file = await files.put(alice, { source: 'owner', name: 'private.txt' }, bytes('for alice only'));
    const pending = await files.create(alice, { source: 'owner', name: 'pending.txt' });

    for (const ref of [file.id, file.handle]) {
      expect(await codeOf(files.get(bob, ref))).toBe('FILE_NOT_FOUND');
      expect(await codeOf(files.open(bob, ref))).toBe('FILE_NOT_FOUND');
      expect(await codeOf(files.remove(bob, ref))).toBe('FILE_NOT_FOUND');
    }
    expect(await codeOf(files.write(bob, pending.id, bytes('overwrite')))).toBe('FILE_NOT_FOUND');
    expect((await files.list(bob)).items).toEqual([]);
    expect(await files.usage(bob)).toMatchObject({ files: 0, bytes: 0, quotaUsedBytes: 0 });
    // The scoped client itself: the row does not exist for another user, whatever the query says.
    const asBob = prisma.forUser({ userId: bob.userId });
    expect(await asBob.agentFile.findFirst({ where: { id: file.id } })).toBeNull();
    expect(await asBob.agentFile.findMany({ where: { userId: alice.userId } })).toEqual([]);
    expect(await asBob.agentFile.count()).toBe(0);
    expect((await asBob.agentFile.updateMany({ where: { id: file.id }, data: { state: 'deleted' } })).count).toBe(0);

    // Untouched for its owner.
    expect(await files.get(alice, file.id)).toMatchObject({ state: 'ready' });
    expect((await read((await files.open(alice, file.id)).stream)).size).toBe(14);
    expect(await rowOf(pending.id)).toMatchObject({ state: 'pending' });
  });

  it('keeps a benchmark trial\'s files and the owner\'s apart', async () => {
    const owner = await user();
    const trial: FileOwner = { userId: owner.userId, trialId: '7d0f3a6e-0000-4000-8000-000000000001' };
    const other: FileOwner = { userId: owner.userId, trialId: '7d0f3a6e-0000-4000-8000-000000000002' };
    const own = await files.put(owner, { source: 'owner', name: 'own.txt' }, bytes('own'));
    const fixture = await files.put(trial, { source: 'benchmark', name: 'fixture.txt' }, bytes('fixture'));
    expect(fixture.trialId).toBe(trial.trialId);

    expect((await files.list(owner)).items.map((f) => f.id)).toEqual([own.id]);
    expect((await files.list(trial)).items.map((f) => f.id)).toEqual([fixture.id]);
    expect((await files.list(other)).items).toEqual([]);
    for (const [scope, ref] of [
      [trial, own.id],
      [trial, own.handle],
      [owner, fixture.id],
      [owner, fixture.handle],
      [other, fixture.id],
    ] as const) {
      expect(await codeOf(files.get(scope, ref))).toBe('FILE_NOT_FOUND');
      expect(await codeOf(files.open(scope, ref))).toBe('FILE_NOT_FOUND');
      expect(await codeOf(files.remove(scope, ref))).toBe('FILE_NOT_FOUND');
    }
    expect(await files.usage(owner)).toMatchObject({ files: 1, bytes: 3, quotaUsedBytes: 10 });
    expect(await files.usage(trial)).toMatchObject({ files: 1, bytes: 7, quotaUsedBytes: 10 });
    await files.remove(trial, fixture.id);
    expect((await files.list(trial)).items).toEqual([]);
    expect(await files.get(owner, own.id)).toMatchObject({ state: 'ready' });
  });

  it('stores a PNG named report.pdf as image/png with mismatch: true', async () => {
    const owner = await user();
    const file = await files.put(owner, { source: 'download', name: 'report.pdf' }, bytes(PNG));
    expect(file).toMatchObject({ name: 'report.pdf', contentType: 'image/png', mismatch: true, state: 'ready' });
    expect(objectTypes.get(agentFileKey(owner.userId, file.id))).toBe('image/png');
    expect(await files.put(owner, { source: 'download', name: 'chart.png' }, bytes(PNG))).toMatchObject({ contentType: 'image/png', mismatch: false });
    // The type is decided by the first bytes even when they arrive a byte at a time.
    const dribble = Readable.from((function* () { for (const b of PNG) yield Buffer.from([b]); })(), { objectMode: false });
    expect(await files.put(owner, { source: 'web', name: 'slow.pdf' }, dribble)).toMatchObject({ contentType: 'image/png', mismatch: true, size: PNG.length });
    expect(await files.put(owner, { source: 'web', name: 'empty.pdf' }, Readable.from([], { objectMode: false }))).toMatchObject({ contentType: 'application/octet-stream', mismatch: false, size: 0, sha256: createHash('sha256').digest('hex') });
  });

  it('stores only the sanitised name, and never puts a name in the object key', async () => {
    const owner = await user();
    const cases: [string, string][] = [
      ['../../etc/passwd', 'passwd'],
      ['agnp.exe', 'agnp.exe'],
      ['CON.txt', '_CON.txt'],
      [`${'n'.repeat(600)}.pdf`, `${'n'.repeat(196)}.pdf`],
      ['', 'file'],
      ['...', 'file'],
      ['invoice‮gpj.exe', 'invoicegpj.exe'],
    ];
    for (const [given, kept] of cases) {
      const file = await files.put(owner, { source: 'download', name: given }, bytes('x'));
      expect(file.name).toBe(kept);
      const row = await rowOf(file.id);
      expect(row.name).toBe(kept);
      expect(row.storageKey).toBe(`agent-files/${owner.userId}/${file.id}`);
      // The original is not kept anywhere in the row.
      const text = JSON.stringify(row, (_k, v) => (typeof v === 'bigint' ? Number(v) : v));
      for (const gone of ['..', 'etc', '\u202e', 'n'.repeat(197)]) expect(text).not.toContain(gone);
    }
  });

  it('fixes expiresAt at creation: no method extends it, and a file past it is gone for every read', async () => {
    settings = { keepHours: 2 };
    const owner = await user();
    const pending = await files.create(owner, { source: 'download', name: 'statement.pdf' });
    expect(pending.expiresAt.getTime() - pending.createdAt.getTime()).toBe(2 * 3_600_000);
    const expiresAt = pending.expiresAt.getTime();
    const unchanged = async () => expect((await rowOf(pending.id)).expiresAt.getTime()).toBe(expiresAt);

    // A later setting changes nothing for a file that exists, and neither does any method.
    settings = { keepHours: 720 };
    clockOffset = 30 * 60_000;
    await files.write(owner, pending.id, bytes('%PDF-1.7\n'));
    await unchanged();
    for (const use of [() => files.get(owner, pending.id), () => files.open(owner, pending.handle).then((o) => read(o.stream)), () => files.list(owner), () => files.usage(owner)]) {
      await use();
      await unchanged();
    }
    expect((await files.list(owner)).items).toHaveLength(1);

    // One millisecond before, it is there; at expiresAt it is gone, though no retention job ran and the row is still `ready`.
    clockOffset = expiresAt - Date.now() - 5_000;
    expect(await files.get(owner, pending.id)).toMatchObject({ state: 'ready' });
    clockOffset = expiresAt - Date.now() + 1;
    expect(await codeOf(files.get(owner, pending.id))).toBe('FILE_EXPIRED');
    expect(await codeOf(files.get(owner, pending.handle))).toBe('FILE_EXPIRED');
    expect(await codeOf(files.open(owner, pending.id))).toBe('FILE_EXPIRED');
    expect((await files.list(owner)).items).toEqual([]);
    expect(await files.usage(owner)).toMatchObject({ files: 0, bytes: 0 });
    expect(await rowOf(pending.id)).toMatchObject({ state: 'ready' });
    await unchanged();

    // A pending file past its expiry cannot be written; an expired file can still be deleted, and stays expired.
    const late = await files.create(owner, { source: 'download', name: 'late.pdf' });
    clockOffset += 721 * 3_600_000;
    expect(await codeOf(files.write(owner, late.id, bytes('x')))).toBe('FILE_EXPIRED');
    await files.remove(owner, pending.id);
    await unchanged();
    expect(await codeOf(files.get(owner, pending.id))).toBe('FILE_EXPIRED');
    expect(await codeOf(files.remove(owner, pending.id))).toBe('FILE_EXPIRED');
  });

  it('answers FILES_OFF from every method and writes nothing while files.enabled is false', async () => {
    const owner = await user();
    const existing = await files.put(owner, { source: 'owner', name: 'kept.txt' }, bytes('kept'));
    const pending = await files.create(owner, { source: 'owner', name: 'pending.txt' });
    const rowsBefore = await prisma.agentFile.findMany({ where: { userId: owner.userId }, orderBy: { id: 'asc' } });
    const auditBefore = await prisma.auditEvent.count({ where: { actorUserId: owner.userId } });
    const objectsBefore = stored();

    settings = { enabled: false };
    expect(await files.available()).toBe(false);
    const unread = generated(4 * MB);
    const calls: Promise<unknown>[] = [
      files.create(owner, { source: 'owner', name: 'new.txt' }),
      files.write(owner, pending.id, bytes('x')),
      files.put(owner, { source: 'owner', name: 'new.txt' }, unread.stream),
      files.get(owner, existing.id),
      files.open(owner, existing.id),
      files.list(owner),
      files.usage(owner),
      files.remove(owner, existing.id),
    ];
    for (const call of calls) expect(await codeOf(call)).toBe('FILES_OFF');
    expect(unread.sent()).toBe(0);
    expect(unread.stream.destroyed).toBe(true);

    expect(await prisma.agentFile.findMany({ where: { userId: owner.userId }, orderBy: { id: 'asc' } })).toEqual(rowsBefore);
    expect(await prisma.auditEvent.count({ where: { actorUserId: owner.userId } })).toBe(auditBefore);
    expect(stored()).toEqual(objectsBefore);

    settings = {};
    expect(await files.get(owner, existing.id)).toMatchObject({ state: 'ready' });
  });

  it('answers STORAGE_UNAVAILABLE without passing a provider\'s words on, and rethrows a broken source as it is', async () => {
    const owner = await user();
    const pending = await files.create(owner, { source: 'download', name: 'a.bin' });
    failNext = 'put';
    const failure = await files.write(owner, pending.id, generated(MB).stream).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(AgentFileError);
    expect(failure).toMatchObject({ code: 'STORAGE_UNAVAILABLE', message: 'File storage is not available right now.' });
    expect(await rowOf(pending.id)).toMatchObject({ state: 'failed', failureCode: 'STORAGE_UNAVAILABLE', storageKey: null });

    const file = await files.put(owner, { source: 'owner', name: 'b.txt' }, bytes('b'));
    failNext = 'get';
    expect(await files.open(owner, file.id).catch((e: unknown) => e)).toMatchObject({ code: 'STORAGE_UNAVAILABLE', message: 'File storage is not available right now.' });

    // The stream being stored breaks off: the row is failed with no code of the store's, nothing is kept, the source's error comes back.
    const broken = Readable.from(
      (async function* () {
        yield CHUNK;
        yield CHUNK;
        throw new Error('ECONNRESET from the fabric');
      })(),
      { objectMode: false },
    );
    const half = await files.create(owner, { source: 'download', name: 'half.bin' });
    await expect(files.write(owner, half.id, broken)).rejects.toThrow('ECONNRESET from the fabric');
    expect(await rowOf(half.id)).toMatchObject({ state: 'failed', failureCode: null, storageKey: null });
    expect(stored()).not.toContain(agentFileKey(owner.userId, half.id));

    // No storage at all (the storage slice is off).
    internals().objects = undefined;
    expect(await files.available()).toBe(false);
    expect(await codeOf(files.create(owner, { source: 'owner', name: 'c.txt' }))).toBe('STORAGE_UNAVAILABLE');
    expect(await codeOf(files.open(owner, file.id))).toBe('STORAGE_UNAVAILABLE');
    expect(await files.get(owner, file.id)).toMatchObject({ state: 'ready' });
  });

  it('deletes a file: the row is deleted, the object is gone, and an object that would not go is kept for the retention job', async () => {
    const owner = await user();
    const run = await prisma.forUser({ userId: owner.userId }).run.create({ data: { userId: owner.userId, goal: 'Save the invoice', trigger: 'api', status: 'running' } });
    const file = await files.put(owner, { source: 'download', name: 'invoice.pdf', runId: run.id }, bytes('%PDF-1.7\n'));
    const key = agentFileKey(owner.userId, file.id);
    await files.remove(owner, file.handle);
    expect(stored()).not.toContain(key);
    const row = await rowOf(file.id);
    expect(row).toMatchObject({ state: 'deleted', storageKey: null });
    expect(row.deletedAt).toBeInstanceOf(Date);
    for (const call of [files.get(owner, file.id), files.open(owner, file.id), files.remove(owner, file.id)]) expect(await codeOf(call)).toBe('FILE_NOT_FOUND');
    expect((await files.list(owner)).items).toEqual([]);

    // The audit trail: created and deleted, with the file id, source, size and run id. No name.
    const events = await prisma.auditEvent.findMany({ where: { actorUserId: owner.userId, targetType: 'agent_file', targetId: file.id }, orderBy: { createdAt: 'asc' } });
    expect(events.map((e) => e.action)).toEqual([AGENT_FILE_CREATED_AUDIT_ACTION, AGENT_FILE_DELETED_AUDIT_ACTION]);
    for (const e of events) expect(e.meta).toEqual({ fileId: file.id, source: 'download', size: 9, runId: run.id });

    // The object delete fails: the file is gone for the owner, and the row keeps the key so the retention job can retry.
    const stuck = await files.put(owner, { source: 'owner', name: 'stuck.txt' }, bytes('stuck'));
    failNext = 'delete';
    await files.remove(owner, stuck.id);
    expect(await rowOf(stuck.id)).toMatchObject({ state: 'deleted', storageKey: agentFileKey(owner.userId, stuck.id) });
    expect(await codeOf(files.open(owner, stuck.id))).toBe('FILE_NOT_FOUND');

    // Deleted while it is being written: the write ends with FILE_NOT_FOUND and its bytes are removed.
    const pending = await files.create(owner, { source: 'download', name: 'racing.bin' });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = Readable.from(
      (async function* () {
        yield CHUNK;
        await gate;
        yield CHUNK;
      })(),
      { objectMode: false },
    );
    const writing = files.write(owner, pending.id, slow);
    // A second write of the same file is refused while the first runs.
    await new Promise((r) => setTimeout(r, 50));
    expect(await codeOf(files.write(owner, pending.id, bytes('again')))).toBe('FILE_NOT_FOUND');
    await files.remove(owner, pending.id);
    release();
    expect(await codeOf(writing)).toBe('FILE_NOT_FOUND');
    expect(stored()).not.toContain(agentFileKey(owner.userId, pending.id));
    expect(await rowOf(pending.id)).toMatchObject({ state: 'deleted', storageKey: null });
  });

  it('keeps a file when its run is deleted: the file forgets the run and lives until its own expiry', async () => {
    const owner = await user();
    const run = await prisma.forUser({ userId: owner.userId }).run.create({ data: { userId: owner.userId, goal: 'Download the statement', trigger: 'api', status: 'succeeded' } });
    const file = await files.put(owner, { source: 'download', name: 'statement.pdf', runId: run.id }, bytes('%PDF-1.7\n'));
    await app.get(RunDeleteService, { strict: false }).deleteOne(owner.userId, run.id);
    expect(await prisma.run.findUnique({ where: { id: run.id } })).toBeNull();
    expect(await files.get(owner, file.id)).toMatchObject({ state: 'ready', runId: null, expiresAt: file.expiresAt });
    expect((await read((await files.open(owner, file.id)).stream)).size).toBe(9);
    expect((await files.list(owner, { runId: run.id })).items).toEqual([]);
  });

  it('never puts a file name, a domain, a handle or an id in a log line, a span or a metric', async () => {
    const owner = await user();
    const tracing = installMemoryTracing();
    const logged: string[] = [];
    const spies = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map((level) =>
      jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => void logged.push(args.map((a) => (a instanceof Error ? `${a.name}: ${a.message}\n${a.stack}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' '))),
    );
    metricCalls.length = 0;
    const NAME = 'Zebra-Quartz-statement-9931.pdf';
    const seen: AgentFileMeta[] = [];
    try {
      // A stored file, read, listed and deleted.
      const ok = await files.put(owner, { source: 'download', name: NAME, origin: 'https://private-zebra-bank.example/quartz/9931' }, bytes('%PDF-1.7\n'));
      seen.push(ok);
      await read((await files.open(owner, ok.handle)).stream);
      await files.get(owner, ok.id);
      await files.list(owner);
      // Every way a write is refused, and a provider that fails with its own words.
      settings = { maxFileMb: 1 };
      const big = await files.create(owner, { source: 'web', name: `big-${NAME}`, origin: 'private-zebra-bank.example' });
      seen.push(big);
      await files.write(owner, big.id, generated(3 * MB).stream).catch(() => undefined);
      settings = { ownerQuotaMb: 1 };
      const full = await files.create(owner, { source: 'mail', name: `full-${NAME}` });
      seen.push(full);
      await files.write(owner, full.id, generated(2 * MB).stream).catch(() => undefined);
      settings = {};
      const down = await files.create(owner, { source: 'account', name: `down-${NAME}` });
      seen.push(down);
      failNext = 'put';
      await files.write(owner, down.id, bytes('x')).catch(() => undefined);
      failNext = 'get';
      await files.open(owner, ok.id).catch(() => undefined);
      const cut = await files.create(owner, { source: 'mcp', name: `cut-${NAME}` });
      seen.push(cut);
      await files.write(owner, cut.id, Readable.from((async function* () { yield CHUNK; throw new Error(`reading ${NAME} failed`); })(), { objectMode: false })).catch(() => undefined);
      await files.open(owner, 'file_0000000000').catch(() => undefined);
      failNext = 'delete';
      await files.remove(owner, ok.id);
      settings = { enabled: false };
      await files.put(owner, { source: 'owner', name: NAME }, bytes('x')).catch(() => undefined);
      await files.list(owner).catch(() => undefined);
    } finally {
      for (const s of spies) s.mockRestore();
    }
    const spans = tracing.spans().filter((s) => s.name.startsWith('agent_files.'));
    await tracing.uninstall();

    // What was captured is what the issue names, and nothing else.
    expect(new Set(spans.map((s) => s.name))).toEqual(new Set(['agent_files.write', 'agent_files.open']));
    for (const s of spans) expect(Object.keys(s.attributes).sort()).toEqual(expect.arrayContaining(['agent_files.outcome', 'agent_files.size_bucket']));
    for (const s of spans) for (const k of Object.keys(s.attributes)) expect(['agent_files.source', 'agent_files.size_bucket', 'agent_files.outcome']).toContain(k);
    expect(new Set(spans.filter((s) => s.name === 'agent_files.write').map((s) => s.attributes['agent_files.outcome']))).toEqual(new Set(['ok', 'file_too_large', 'quota_exceeded', 'storage_unavailable', 'source_failed']));
    expect(new Set(spans.filter((s) => s.name === 'agent_files.open').map((s) => s.attributes['agent_files.outcome']))).toEqual(new Set(['ok', 'storage_unavailable', 'file_not_found']));
    expect(new Set(metricCalls.map((m) => m.key))).toEqual(new Set(['agentFilesBytes', 'agentFilesCount', 'agentFilesRejected']));
    expect(metricCalls.filter((m) => m.key === 'agentFilesBytes')).toEqual([{ key: 'agentFilesBytes', value: 9, attrs: { source: 'download' } }]);
    expect(new Set(metricCalls.filter((m) => m.key === 'agentFilesCount').map((m) => m.attrs.state))).toEqual(new Set(['ready', 'failed', 'deleted']));
    expect(new Set(metricCalls.filter((m) => m.key === 'agentFilesRejected').map((m) => m.attrs.reason))).toEqual(new Set(['file_too_large', 'quota_exceeded', 'storage_unavailable', 'source_failed', 'files_off']));
    for (const m of metricCalls) expect(Object.keys(m.attrs).every((k) => ['source', 'state', 'reason'].includes(k))).toBe(true);
    expect(logged.length).toBeGreaterThan(0);

    const telemetry = [...spans.map(spanText), ...logged, ...metricCalls.map((m) => JSON.stringify(m))].join('\n');
    const forbidden = [NAME, 'zebra', 'quartz', '9931', 'private-zebra-bank', PROVIDER_TEXT, 'AKIAPROVIDERSECRET0001', 'private-bucket', owner.userId, ...seen.flatMap((f) => [f.id, f.handle])];
    for (const word of forbidden) expect(telemetry.toLowerCase()).not.toContain(word.toLowerCase());

    // The audit trail names the file by id only.
    const audit = JSON.stringify(await prisma.auditEvent.findMany({ where: { actorUserId: owner.userId, targetType: 'agent_file' } }));
    for (const word of [NAME, 'zebra', 'quartz', 'private-zebra-bank', ...seen.map((f) => f.handle)]) expect(audit.toLowerCase()).not.toContain(word.toLowerCase());
    expect(audit).toContain(seen[0]!.id);
  });
});
