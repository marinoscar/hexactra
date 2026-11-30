// Agent files: the marker scan (E57.24, #1158; threat model `docs/security-files.md`, row 11). A real run with the real goal runner, the
// real file store (objects in memory), a real database and an in-memory fabric downloads a file whose bytes and name hold markers, reads
// a stored file whose text holds another, and finishes. Then every place the run could leak through is read:
//   - no LOG LINE (Nest's logger, static and per instance, and the process's stdout and stderr) holds a file's bytes, its text or its name;
//   - no span (name, attributes, events, links, status, resource) holds them either;
//   - no step, run row (transcript, activity, result, snapshot, context) or export holds the bytes or the text; a step keeps the name, masked.
// And the AI app limit `allowFiles` (E57.24): on for a new app and a stored one, the owner's to switch off, and with it off an app's run is
// offered no file tool and never reads the owner's storage.
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';

import { Logger } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { AiService } from '@marinoscar/platform-api/ai';

import { createApp } from '../src/main';
import { AgentFilesService } from '../src/agent-files/agent-files.service';
import { ConnectedAppsService } from '../src/connected-apps/connected-apps.service';
import { readAppLimits } from '../src/policies/policy-snapshot';
import { PrismaService } from '../src/prisma/prisma.service';
import { QuestionEvents } from '../src/questions/question-events';
import { QuestionsService } from '../src/questions/questions.service';
import { GoalRunnerService } from '../src/runner/goal-runner.service';
import { RunStopSignal } from '../src/runner/stop-signal';
import { RunTraceService } from '../src/tasks/run-trace.service';
import { TasksService } from '../src/tasks/tasks.service';
import { installMemoryTracing, spanText } from './helpers/otel-memory';
import { memoryObjects, withFileDownloads } from './support/fake-file-downloads';
import { fakeSecretsFabric } from './support/fake-secrets-fabric';

// Markers: a downloaded file's bytes, a stored file's text, and a file name.
const BYTES = 'marker-file-bytes-5e1fa9';
const TEXT = 'marker-file-text-77c0d2';
const NAME = 'marker-name-3b8e41';

let app: NestFastifyApplication;
let prisma: PrismaService;
let files: AgentFilesService;
let otel: ReturnType<typeof installMemoryTracing>;
const stamp = `${Date.now()}`;
const stopSignals: RunStopSignal[] = [];
const logged: string[] = [];
type Internals = { objects?: unknown; systemSettings?: unknown };
let saved: Internals;
const write = { out: process.stdout.write.bind(process.stdout), err: process.stderr.write.bind(process.stderr) };
const text = (args: unknown[]) => args.map((a) => (typeof a === 'string' ? a : a instanceof Error ? `${a.name} ${a.message} ${a.stack ?? ''}` : JSON.stringify(a))).join(' ');

beforeAll(async () => {
  const start = RunStopSignal.start.bind(RunStopSignal);
  jest.spyOn(RunStopSignal, 'start').mockImplementation((source) => {
    const signal = start(source);
    stopSignals.push(signal);
    return signal;
  });
  for (const level of ['log', 'warn', 'error', 'debug', 'verbose', 'fatal'] as const) {
    const proto = Logger.prototype as unknown as Record<string, (...a: unknown[]) => void>;
    const original = proto[level]!;
    jest.spyOn(Logger.prototype, level).mockImplementation(function (this: unknown, ...args: unknown[]) {
      logged.push(text(args));
      return original.apply(this, args);
    });
    const statics = Logger as unknown as Record<string, (...a: unknown[]) => void>;
    const originalStatic = statics[level]!;
    jest.spyOn(Logger, level).mockImplementation((...args: unknown[]) => {
      logged.push(text(args));
      return originalStatic.apply(Logger, args);
    });
  }
  // Whatever reaches the process's own output (a platform logger that writes there, a stray console call).
  jest.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
    logged.push(String(chunk));
    return write.out(chunk as string, ...(rest as []));
  }) as typeof process.stdout.write);
  jest.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
    logged.push(String(chunk));
    return write.err(chunk as string, ...(rest as []));
  }) as typeof process.stderr.write);
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  otel = installMemoryTracing();
  prisma = app.get(PrismaService);
  files = app.get(AgentFilesService, { strict: false });
  const internals = files as unknown as Internals;
  saved = { objects: internals.objects, systemSettings: internals.systemSettings };
  internals.objects = memoryObjects();
  internals.systemSettings = { getNamespace: async (key: string) => (key === 'files' ? {} : undefined) };
}, 120_000);
afterAll(async () => {
  Object.assign(files as unknown as Internals, saved);
  await Promise.all(stopSignals.map((x) => x.dispose()));
  await otel?.uninstall();
  jest.restoreAllMocks();
  await app?.close();
});

async function login(name: string): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `files-leak-${name}-${stamp}@example.test`, role: 'contributor' } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return me.json<{ data: { id: string } }>().data.id;
}

type Call = [name: string, args: Record<string, unknown>];
type Tool = { tool: { name: string }; execute: (a: unknown, c: unknown) => Promise<unknown> };

function scripted(scripts: Call[][]) {
  const offered: string[][] = [];
  const outputs: string[] = [];
  const runTools = jest.fn(async (req: { tools: Tool[]; onStep?: (s: unknown) => void }) => {
    offered.push(req.tools.map((t) => t.tool.name));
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
  return { ai: { forUser: () => ({ runTools }) } as unknown as AiService, offered, outputs };
}

const notifier = { finished: jest.fn(), needsYou: jest.fn(), started: jest.fn(), savedLoginUsed: jest.fn(), savedApprovalsUsed: jest.fn(), overBudget: jest.fn() };

function setup() {
  const fabric = fakeSecretsFabric('https://bank.example.test/statements');
  const downloads = withFileDownloads(fabric, 'bank.example.test');
  const runner = (ai: AiService) => {
    const questions = new QuestionsService(prisma, fabric.client, { enqueue: async () => undefined } as never, new QuestionEvents());
    const r = new GoalRunnerService(prisma, app.get(TasksService), fabric.client, ai, notifier as never, questions);
    r.agentFiles = files;
    return r;
  };
  return { fabric, downloads, runner };
}

const READ = { page_from: null, page_to: null, sheet: null, max_rows: null, offset: null };
const FINISH: Call = ['finish', { success: true, result: 'Done.' }];

describe('agent files: the marker scan (E57.24)', () => {
  it('no log line, span, step, run row or export holds a file’s bytes or text; no log line or span holds its name', async () => {
    const userId = await login('scan');
    const db = prisma.forUser({ userId });
    const run = await db.run.create({ data: { userId, goal: 'Download the statement and read the notes' } });
    const notes = await files.put({ userId }, { source: 'owner', name: `notes-${NAME}.txt` }, Readable.from([Buffer.from(`Meeting notes. ${TEXT} The end.\n`)]));
    const { fabric, downloads, runner } = setup();
    downloads.onClick.set('#statement', { name: `statement-${NAME}.pdf`, content: `%PDF-1.7 ${BYTES}` });
    logged.length = 0;
    otel.reset();
    const m = scripted([
      [
        ['click', { selector: '#statement', reason: 'download the statement' }],
        ['wait_for_download', { timeout_seconds: null }],
        ['files_list', { source: null, from_this_job: null }],
        ['file_info', { file: notes.handle }],
        ['file_read', { ...READ, file: notes.handle }],
      ],
      [FINISH],
    ]);
    expect(await runner(m.ai).advance(run.id, userId, null)).toBe('succeeded');

    // The run did what the scan is about: it stored the download and read the notes.
    const stored = await prisma.agentFile.findMany({ where: { userId, state: 'ready', source: 'download' } });
    expect(stored.map((f) => f.name)).toEqual([`statement-${NAME}.pdf`]);
    expect(m.outputs[4]).toContain(TEXT);
    expect(fabric.actions.map((a) => a.type)).toEqual(expect.arrayContaining(['downloads_poll', 'download_pull']));

    // Logs: something was logged (the scan sees the logger), and none of it names a file or holds its bytes or text.
    expect(logged.length).toBeGreaterThan(0);
    for (const marker of [BYTES, TEXT, NAME]) expect(logged.filter((l) => l.includes(marker))).toEqual([]);

    // Spans: the run's spans exist, the file tools' among them, and none holds a marker.
    const spans = otel.spans();
    expect(spans.some((s) => s.name === 'execute_tool file_read')).toBe(true);
    expect(spans.some((s) => s.name === 'agent_files.write')).toBe(true);
    const spanTexts = spans.map(spanText);
    for (const marker of [BYTES, TEXT, NAME]) expect(spanTexts.filter((t) => t.includes(marker))).toEqual([]);

    // Steps, the run row and the export: the name (masked) is there, the bytes and the text are not.
    const steps = await prisma.runStep.findMany({ where: { runId: run.id } });
    const row = await db.run.findUniqueOrThrow({ where: { id: run.id } });
    const exported = JSON.stringify(await app.get(RunTraceService, { strict: false }).exportJson(userId, run.id, { screenshots: 'none' }));
    const kept = JSON.stringify({ steps, transcript: row.transcript, activity: row.activity, result: row.result, snapshot: row.policySnapshot, context: row.context });
    expect(kept).toContain(`statement-${NAME}.pdf`);
    for (const marker of [BYTES, TEXT]) {
      expect(kept).not.toContain(marker);
      expect(exported).not.toContain(marker);
    }
    // The audit trail names no file content either.
    const audit = JSON.stringify(await prisma.auditEvent.findMany({ where: { actorUserId: userId } }));
    for (const marker of [BYTES, TEXT]) expect(audit).not.toContain(marker);
  });
});

describe('the AI app limit allowFiles (E57.24)', () => {
  it("is on for a new app and a stored one, is the owner's to switch off, and is read into a run's limits", async () => {
    const userId = await login('app-limit');
    const apps = app.get(ConnectedAppsService);
    expect((await apps.limits(userId, randomUUID())).allowFiles).toBe(true);
    const clientId = randomUUID();
    await prisma.connectedAppSettings.create({ data: { userId, clientId } });
    expect((await apps.limits(userId, clientId)).allowFiles).toBe(true);
    expect((await apps.patch(userId, clientId, { allowFiles: false })).allowFiles).toBe(false);
    expect((await apps.limits(userId, clientId)).allowFiles).toBe(false);
    expect(readAppLimits({ clientId, allowedDomains: [], allowFiles: false })?.allowFiles).toBe(false);
    // A run recorded before the limit existed reads it as on, as every run of the owner.
    expect(readAppLimits({ clientId, allowedDomains: [] })?.allowFiles).toBe(true);
  });

  it("an app's run is offered the file tools while the limit is on, and none, with no read of the owner's storage, when it is off", async () => {
    const userId = await login('app-run');
    const db = prisma.forUser({ userId });
    const appLimits = { clientId: 'client-a', clientName: 'App A', allowedDomains: [], confirmPurchases: false, allowSavedLogins: false, allowSavedIdentity: false, allowSavedCards: false, allowConnections: true, allowWebSearch: true, policyId: null, allowedPolicyIds: [], appliedPolicyId: null, maxConcurrentRuns: 2, dailyRunLimit: 50, dailyCostLimitUsd: null };
    const on = await db.run.create({ data: { userId, goal: 'List my files', origin: 'mcp', trigger: 'mcp', appLimits: { ...appLimits, allowFiles: true } as never } });
    const off = await db.run.create({ data: { userId, goal: 'List my files', origin: 'mcp', trigger: 'mcp', appLimits: { ...appLimits, allowFiles: false } as never } });
    const a = scripted([[FINISH]]);
    await setup().runner(a.ai).advance(on.id, userId, null);
    expect(a.offered[0]).toEqual(expect.arrayContaining(['files_list', 'file_read']));
    const available = jest.spyOn(files, 'available');
    const b = scripted([[['files_list', { source: null, from_this_job: null }], FINISH]]);
    await setup().runner(b.ai).advance(off.id, userId, null);
    expect(b.offered[0]!.filter((n) => /^files?_|download|upload/.test(n))).toEqual([]);
    expect(b.outputs[0]).toBe('(not offered: files_list)');
    expect(available).not.toHaveBeenCalled();
    available.mockRestore();
    expect((await db.run.findUniqueOrThrow({ where: { id: off.id } })).policySnapshot).not.toHaveProperty('files');
  });
});
