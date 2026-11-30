// No conflicts between automations, the console's half (E57.23, #1157), against a real, migrated and seeded database:
//   - the owner quota under racing writers: never exceeded, whatever the order, also with deletes freeing room meanwhile;
//   - a file read while the retention job deletes it: the read either gets every byte of THAT file or a typed error, never other bytes,
//     and after the pass nothing can open it;
//   - two runs reading one stored file at once: two independent streams, both complete and identical;
//   - a batch (E51.1) of five rows, each run downloading a file named `invoice.pdf`: five files, each tagged with its own run, each with
//     its own bytes; a name never identifies a file;
//   - a download the browser could not give to the run with certainty: the run reads the fixed sentence, and nothing is stored.
// The objects are kept by an in-memory fake of the storage port; the fabric is the in-memory one of the runner specs.
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { AiService } from '@marinoscar/platform-api/ai';
import type { Task } from '@prisma/client';

import { AgentFilesRetentionHandler } from '../src/agent-files/agent-files-retention.jobs';
import { AgentFileError } from '../src/agent-files/agent-files.errors';
import { AgentFilesService, type FileOwner } from '../src/agent-files/agent-files.service';
import type { FilesSettings } from '../src/agent-files/agent-files.settings';
import { createApp } from '../src/main';
import { PrismaService } from '../src/prisma/prisma.service';
import { QuestionEvents } from '../src/questions/question-events';
import { QuestionsService } from '../src/questions/questions.service';
import { GoalRunnerService } from '../src/runner/goal-runner.service';
import { RunStopSignal } from '../src/runner/stop-signal';
import { RunBatchService, type BatchView } from '../src/tasks/run-batch.service';
import { TasksService } from '../src/tasks/tasks.service';
import { FILE_SENTENCES } from '@marinoscar/hexactra-files-agent';
import { memoryObjects, withFileDownloads } from './support/fake-file-downloads';
import { fakeSecretsFabric } from './support/fake-secrets-fabric';

const KB = 1024;
const MB = 1024 * KB;
const HOUR = 3_600_000;
const stamp = `${Date.now()}`;

let app: NestFastifyApplication;
let prisma: PrismaService;
let files: AgentFilesService;
let retention: AgentFilesRetentionHandler;
let batches: RunBatchService;
const stopSignals: RunStopSignal[] = [];
const storage = memoryObjects();
let settings: Partial<FilesSettings> = {};
let clockOffset = 0;
/** Called inside the fake's `get` after the object was found: a test deletes things there, between the lookup and the read. */
let duringGet: (() => Promise<void>) | null = null;

const objects = {
  ...storage,
  get: async (key: string) => {
    const bytes = storage.objects.get(key);
    if (!bytes) throw new Error('NoSuchKey');
    await duringGet?.();
    // The body streams in small pieces, as a provider's does: a reader is still reading when the purge runs.
    return Readable.from(
      (async function* () {
        for (let i = 0; i < bytes.length; i += 16 * KB) {
          yield bytes.subarray(i, i + 16 * KB);
          await new Promise((r) => setImmediate(r));
        }
      })(),
    );
  },
};

const workerMode = process.env.JOBS_WORKER_MODE;
beforeAll(async () => {
  process.env.JOBS_WORKER_MODE = 'off';
  const start = RunStopSignal.start.bind(RunStopSignal);
  jest.spyOn(RunStopSignal, 'start').mockImplementation((source) => {
    const signal = start(source);
    stopSignals.push(signal);
    return signal;
  });
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  if (workerMode === undefined) delete process.env.JOBS_WORKER_MODE;
  else process.env.JOBS_WORKER_MODE = workerMode;
  prisma = app.get(PrismaService);
  files = app.get(AgentFilesService, { strict: false });
  retention = app.get(AgentFilesRetentionHandler, { strict: false });
  batches = app.get(RunBatchService, { strict: false });
  const fakeSettings = { getNamespace: async (key: string) => (key === 'files' ? settings : undefined) };
  Object.assign(files as unknown as Record<string, unknown>, { objects, systemSettings: fakeSettings, now: () => new Date(Date.now() + clockOffset) });
  Object.assign(retention as unknown as Record<string, unknown>, { objects, systemSettings: fakeSettings });
}, 120_000);
afterAll(async () => {
  await Promise.all(stopSignals.map((x) => x.dispose()));
  await app?.close();
});
beforeEach(() => {
  settings = {};
  clockOffset = 0;
  duringGet = null;
});

type Session = { token: string; userId: string };
let users = 0;
async function login(): Promise<Session> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `afc-${++users}-${stamp}@example.test`, role: 'contributor' } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { token, userId: me.json<{ data: { id: string } }>().data.id };
}
const owner = async (): Promise<FileOwner> => ({ userId: (await login()).userId });
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
/** `size` bytes that depend on `seed`. */
function bytesOf(seed: string, size: number): Buffer {
  const out = Buffer.alloc(size);
  let block = createHash('sha256').update(seed).digest();
  for (let i = 0; i < size; i += block.length) {
    block.copy(out, i);
    block = createHash('sha256').update(block).digest();
  }
  return out;
}
const streamOf = (b: Buffer) => Readable.from([b.subarray(0, Math.floor(b.length / 2)), b.subarray(Math.floor(b.length / 2))]);
async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  return Buffer.concat(chunks);
}
const codeOf = (e: unknown) => (e instanceof AgentFileError ? e.code : `other: ${String(e)}`);

describe('the owner quota under racing writers (E57.23)', () => {
  it('is never exceeded, whatever the order: two runs writing at once into one owner\'s quota', async () => {
    settings = { ownerQuotaMb: 1 };
    const o = await owner();
    const quota = 1 * MB;
    // Two "runs" (two writers) each try four files of 200 KB at the same moment: together 1.6 MB into 1 MB.
    const sizes = Array.from({ length: 8 }, (_, i) => 200 * KB + i);
    let peak = 0;
    let sampling = true;
    const sampler = (async () => {
      while (sampling) {
        peak = Math.max(peak, (await files.usage(o)).quotaUsedBytes);
        await new Promise((r) => setTimeout(r, 2));
      }
    })();
    const runs = [randomUUID(), randomUUID()];
    const results = await Promise.allSettled(sizes.map((size, i) => files.put(o, { source: 'download', name: 'invoice.pdf', runId: runs[i % 2] }, streamOf(bytesOf(`w${i}`, size)))));
    sampling = false;
    await sampler;
    const ok = results.filter((r) => r.status === 'fulfilled');
    for (const r of results) if (r.status === 'rejected') expect(codeOf(r.reason)).toBe('QUOTA_EXCEEDED');
    const usage = await files.usage(o);
    expect(usage.quotaUsedBytes).toBeLessThanOrEqual(quota);
    expect(peak).toBeLessThanOrEqual(quota);
    // As many as fit, and no more: four of about 200 KB fit in 1 MB, a fifth does not.
    expect(ok).toHaveLength(Math.floor(quota / (200 * KB + 7)));
    expect(usage.files).toBe(ok.length);
    // Each stored file holds its own writer's bytes.
    for (const [i, r] of results.entries()) {
      if (r.status !== 'fulfilled') continue;
      expect((await files.get(o, r.value.id)).sha256).toBe(sha(bytesOf(`w${i}`, sizes[i]!)));
    }
    // A delete that frees room while others write: the quota still holds.
    const kept = ok.map((r) => (r as PromiseFulfilledResult<{ id: string }>).value.id);
    const again = await Promise.allSettled([files.remove(o, kept[0]!), ...[0, 1, 2].map((i) => files.put(o, { source: 'download', name: 'invoice.pdf' }, streamOf(bytesOf(`x${i}`, 200 * KB))))]);
    expect(again.filter((r) => r.status === 'fulfilled').length).toBeGreaterThanOrEqual(1);
    expect((await files.usage(o)).quotaUsedBytes).toBeLessThanOrEqual(quota);
  });
});

describe('a file read while the retention job deletes it (E57.23)', () => {
  it('a reader gets every byte of that file or a typed error, never other bytes; after the pass nothing can open it', async () => {
    const o = await owner();
    const body = bytesOf('purged', 2 * MB);
    const file = await files.put(o, { source: 'download', name: 'statement.pdf' }, streamOf(body));
    // The file expires; a run opens it at the last moment, and the purge runs while the bytes are being read.
    clockOffset = 24 * HOUR - 1_000;
    const opened = await files.open(o, file.id);
    clockOffset = 24 * HOUR + 1_000;
    const reading = readAll(opened.stream).then(
      (b) => ({ ok: true as const, b }),
      (e: unknown) => ({ ok: false as const, e }),
    );
    await retention.purge(randomUUID(), Date.now() + clockOffset);
    const read = await reading;
    if (read.ok) expect(sha(read.b)).toBe(sha(body));
    // After the pass: the row first, then the object.
    expect(await prisma.agentFile.findUniqueOrThrow({ where: { id: file.id } })).toMatchObject({ state: 'deleted' });
    expect(storage.objects.has(`agent-files/${o.userId}/${file.id}`)).toBe(false);
    await expect(files.open(o, file.id)).rejects.toMatchObject({ code: expect.stringMatching(/^FILE_(EXPIRED|NOT_FOUND)$/) });
  });

  it('a file deleted between its lookup and its read is a typed error, never another file\'s bytes', async () => {
    const o = await owner();
    const a = await files.put(o, { source: 'download', name: 'invoice.pdf' }, streamOf(bytesOf('a', 64 * KB)));
    const b = await files.put(o, { source: 'download', name: 'invoice.pdf' }, streamOf(bytesOf('b', 64 * KB)));
    duringGet = async () => {
      duringGet = null;
      await files.remove(o, a.id);
    };
    const first = await files.open(o, a.id).then(
      async (r) => ({ ok: true as const, sha: sha(await readAll(r.stream)) }),
      (e: unknown) => ({ ok: false as const, code: codeOf(e) }),
    );
    if (first.ok) expect(first.sha).toBe(sha(bytesOf('a', 64 * KB)));
    else expect(first.code).toMatch(/^(FILE_NOT_FOUND|STORAGE_UNAVAILABLE)$/);
    // The other file of the same name is untouched.
    expect(sha(await readAll((await files.open(o, b.id)).stream))).toBe(sha(bytesOf('b', 64 * KB)));
    await expect(files.open(o, a.id)).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' });
  });
});

describe('two runs reading one stored file at once (E57.23)', () => {
  it('get two independent streams, both complete and identical', async () => {
    const o = await owner();
    const body = bytesOf('shared', 3 * MB + 17);
    const file = await files.put(o, { source: 'owner', name: 'contract.pdf' }, streamOf(body));
    const reads = await Promise.all(Array.from({ length: 4 }, async () => readAll((await files.open(o, file.handle)).stream)));
    for (const r of reads) expect(sha(r)).toBe(sha(body));
    expect((await files.get(o, file.id)).state).toBe('ready');
  });
});

// ── runs ────────────────────────────────────────────────────────────────────

type Call = [name: string, args: Record<string, unknown>];
type Tool = { tool: { name: string }; execute: (a: unknown, c: unknown) => Promise<unknown> };
function scripted(scripts: Call[][]) {
  const outputs: string[] = [];
  const runTools = jest.fn(async (req: { tools: Tool[]; onStep?: (s: unknown) => void }) => {
    let step = 0;
    for (const [name, args] of scripts.shift() ?? []) {
      const t = req.tools.find((x) => x.tool.name === name);
      if (!t) {
        outputs.push(`(not offered: ${name})`);
        continue;
      }
      outputs.push(String(await t.execute(args, { userId: 'u' })));
      req.onStep?.({ step: ++step, response: { usage: { inputTokens: 10, outputTokens: 5 } }, calls: [] });
    }
    return { final: { outputText: '' }, steps: [], stopReason: 'steps_exhausted' };
  });
  return { ai: { forUser: () => ({ runTools }) } as unknown as AiService, outputs };
}
const notifier = { finished: jest.fn(), needsYou: jest.fn(), started: jest.fn(), savedLoginUsed: jest.fn(), savedApprovalsUsed: jest.fn(), overBudget: jest.fn() };
function setup(url = 'https://billing.example.test/invoices') {
  const fabric = fakeSecretsFabric(url);
  const downloads = withFileDownloads(fabric, new URL(url).hostname);
  const runner = (ai: AiService) => {
    const questions = new QuestionsService(prisma, fabric.client, { enqueue: async () => undefined } as never, new QuestionEvents());
    const r = new GoalRunnerService(prisma, app.get(TasksService), fabric.client, ai, notifier as never, questions);
    r.agentFiles = files;
    return r;
  };
  return { fabric, downloads, runner };
}
const FINISH: Call = ['finish', { success: true, result: 'Done.' }];

describe('a batch whose rows each download a file of the same name (E57.23, E51.1)', () => {
  it('ends with five files named invoice.pdf, each tagged with its own run and holding its own bytes', async () => {
    const s = await login();
    const task: Task = await prisma.forUser({ userId: s.userId }).task.create({
      data: { userId: s.userId, name: `Download an invoice ${stamp}`, goal: 'Download the invoice of {{Customer}}', parameters: [{ key: 'customer', label: 'Customer', type: 'text', required: true }] },
    });
    const customers = ['Ana', 'Luis', 'Marta', 'Noor', 'Sven'];
    const res = await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/batches`, headers: { authorization: `Bearer ${s.token}` }, payload: { rows: customers.map((c) => ({ inputs: { Customer: c } })) } });
    expect(res.statusCode).toBe(201);
    const batchId = res.json<{ data: BatchView }>().data.id;
    const { downloads, runner } = setup();
    const content = (c: string) => `%PDF-1.7 the invoice of ${c}`;
    const runIds: string[] = [];
    for (const c of customers) {
      // One row at a time: the next row's run exists only once this one ended.
      const live = await prisma.run.findMany({ where: { batchId, status: { in: ['queued', 'running'] } } });
      expect(live).toHaveLength(1);
      runIds.push(live[0]!.id);
      downloads.onClick.set('#invoice', { name: 'invoice.pdf', content: content(c) });
      const m = scripted([[['click', { selector: '#invoice', reason: 'download the invoice' }], ['wait_for_download', { timeout_seconds: null }]], [FINISH]]);
      expect(await runner(m.ai).advance(live[0]!.id, s.userId, null)).toBe('succeeded');
      expect(m.outputs[1]).toContain('"invoice.pdf"');
    }
    expect(await batches.get(s.userId, batchId)).toMatchObject({ status: 'done' });
    const stored = await prisma.agentFile.findMany({ where: { userId: s.userId, state: 'ready' }, orderBy: { createdAt: 'asc' } });
    expect(stored.map((f) => f.name)).toEqual(customers.map(() => 'invoice.pdf'));
    expect(stored.map((f) => f.runId)).toEqual(runIds);
    expect(new Set(stored.map((f) => f.handle)).size).toBe(5);
    expect(stored.map((f) => f.sha256)).toEqual(customers.map((c) => sha(content(c))));
    // Each run lists only its own file: the name never decides which one.
    for (const [i, runId] of runIds.entries()) {
      const listed = (await files.list({ userId: s.userId }, { runId })).items;
      expect(listed.map((f) => f.id)).toEqual([stored[i]!.id]);
    }
    expect(downloads.transfers.size).toBe(0);
  });
});

describe('a download the browser could not give to the run with certainty (E57.23)', () => {
  it('the run reads the fixed sentence at once, the step records a count, and nothing is stored', async () => {
    const s = await login();
    const run = await prisma.forUser({ userId: s.userId }).run.create({ data: { userId: s.userId, goal: 'Export the report' } });
    const { downloads, runner } = setup();
    // The page's export went to nobody: another job on the same browser had the same page open.
    downloads.unmatched = 1;
    const m = scripted([[['click', { selector: '#export', reason: 'export' }], ['wait_for_download', { timeout_seconds: 60 }]], [FINISH]]);
    const t = Date.now();
    expect(await runner(m.ai).advance(run.id, s.userId, null)).toBe('succeeded');
    expect(m.outputs[1]).toBe(FILE_SENTENCES.unmatched);
    expect(m.outputs[1]).toMatch(/^A download finished but could not be matched to this job/);
    expect(Date.now() - t).toBeLessThan(30_000);
    const step = (await prisma.runStep.findMany({ where: { runId: run.id, action: 'wait_for_download' } }))[0];
    expect(step).toMatchObject({ ok: true, summary: 'a download could not be matched to this job (not kept)', args: { timeout_seconds: 60, unmatched: 1 } });
    expect(await prisma.agentFile.count({ where: { userId: s.userId } })).toBe(0);
  });
});
