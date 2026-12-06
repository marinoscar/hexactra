// E62.3 (#1398) against a real database: the owner's opt-in masked round record (`dm_round_states`).
// - Off (the default) a run writes no row and is exactly the run it was; on, the same run plus one row per model round.
// - A card number and an email in the page's labels, a password in a field and a query string are found nowhere in the rows or the export.
// - The rows go with their run: deleted with it, and by the run retention rule.
// - The switch is `decisionModel.captureRounds` of the user settings; writing it keeps the namespace's other keys, and another namespace's
//   write keeps it. The user-owned data registry lists the table. The run dataset gains `round_states` only when a run kept one.
import { PassThrough } from 'node:stream';
import { JSON_EXPORT_WRITER, type ExportContext } from '@marinoscar/platform-api/exports';
import type { AiService } from '@marinoscar/platform-api/ai';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Prisma } from '@prisma/client';

import { readCaptureRounds } from '../src/decision-model/capture.settings';
import { ROUND_STATES_USER_OWNED_MODELS } from '../src/decision-model/round-states.ownership';
import { createApp } from '../src/main';
import { APP_USER_DATA_MODELS } from '../src/platform/user-data/user-data.manifest';
import { PrismaService } from '../src/prisma/prisma.service';
import { PrismaSystemService } from '../src/prisma/prisma-system.service';
import { QuestionEvents } from '../src/questions/question-events';
import { QuestionsService } from '../src/questions/questions.service';
import { RUN_DATASET_EXPORT_SOURCE, runDatasetRequestSchema, type RunDatasetRequest } from '../src/run-insights/run-dataset.source';
import { GoalRunnerService } from '../src/runner/goal-runner.service';
import { benchmarkCapturesRounds, benchmarkRunContext } from '../src/runner/host/run-limits';
import { RunRetentionService } from '../src/tasks/run-retention.service';
import { effectiveRetentionRule } from '../src/tasks/run-retention.schemas';
import { TasksService } from '../src/tasks/tasks.service';
import { fakeSecretsFabric } from './support/fake-secrets-fabric';

let app: NestFastifyApplication;
let prisma: PrismaService;
const stamp = `${Date.now()}`;

const CARD = '4111 1111 1111 1111';
const EMAIL = `jane.doe.${stamp}@example.test`;
const PASSWORD = ['S3cret', 'planted', 'pw'].join('-');
const QUERY = `session=${stamp}`;

beforeAll(async () => {
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  prisma = app.get(PrismaService);
});
afterAll(async () => {
  await app?.close();
});

async function login(name: string): Promise<{ userId: string; token: string }> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `${name}-${stamp}@example.test`, role: 'contributor' } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { userId: me.json<{ data: { id: string } }>().data.id, token };
}
const call = (token: string, method: 'GET' | 'PATCH' | 'DELETE', url: string, payload?: object) => app.inject({ method, url: `/api${url}`, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });

type Call = [name: string, args: Record<string, unknown>];
type Tool = { tool: { name: string }; execute: (a: unknown, c: unknown) => Promise<unknown> };
type Req = { tools: Tool[]; onStep?: (s: unknown) => void; input: unknown; [k: string]: unknown };

function scriptedAi(scripts: Call[][]) {
  const inputs: unknown[] = [];
  const runTools = jest.fn(async (req: Req) => {
    inputs.push(req.input);
    let step = 0;
    for (const [name, args] of scripts.shift() ?? []) {
      const t = req.tools.find((x) => x.tool.name === name);
      if (t) await t.execute(args, { userId: 'u' });
      req.onStep?.({ step: ++step, response: { usage: { inputTokens: 10, outputTokens: 5 } }, calls: [] });
    }
    return { final: { outputText: '' }, steps: [], stopReason: 'steps_exhausted' };
  });
  return { ai: { forUser: () => ({ runTools }) } as unknown as AiService, inputs };
}

const notifier = { finished: jest.fn(), needsYou: jest.fn(), started: jest.fn(), savedLoginUsed: jest.fn(), savedApprovalsUsed: jest.fn(), overBudget: jest.fn() };

function scrub<T>(value: T): T {
  const text = JSON.stringify(value)
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, '<time>')
    .replace(new RegExp(stamp, 'g'), '<stamp>');
  return JSON.parse(text) as T;
}

/** One run with a page that plants a card number and an email in its labels, a password in a field and a query in its address. */
async function runOnce(userId: string, label: string) {
  const run = await prisma.forUser({ userId }).run.create({ data: { userId, goal: 'Open the bills page and download the bill' } });
  const fabric = fakeSecretsFabric(`https://shop.example.test/account?${QUERY}&email=${encodeURIComponent(EMAIL)}`);
  fabric.state.screenshots = true;
  fabric.page.inputs = [
    { selector: 'a#bills', tag: 'a' },
    { selector: 'span#card', tag: 'span' },
    { selector: 'a#mail', tag: 'a' },
    { selector: '#pw', tag: 'input' },
  ];
  // The fake lists a mark's text from here: two labels, and a field holding a password.
  fabric.page.fields = { 'a#bills': 'Bills', 'span#card': `Card ${CARD} on file`, 'a#mail': `Write to ${EMAIL}`, '#pw': PASSWORD };
  const s = scriptedAi([
    [
      ['plan', { items: [{ id: null, text: 'Open the bills page', status: 'doing' }, { id: null, text: 'Download the bill', status: null }], update: null }],
      ['click', { selector: 'a#bills', reason: 'open the bills' }],
    ],
    [['scroll', { dy: 300 }]],
    [
      ['plan', { items: null, update: [{ id: 'p1', status: 'done', note: null }, { id: 'p2', status: 'done', note: null }] }],
      ['finish', { success: true, result: 'Done.' }],
    ],
  ]);
  const questions = new QuestionsService(prisma, fabric.client, { enqueue: async () => undefined } as never, new QuestionEvents());
  const runner = new GoalRunnerService(prisma, app.get(TasksService), fabric.client, s.ai, notifier as never, questions);
  const outcome = await runner.advance(run.id, userId, null);
  const steps = await prisma.runStep.findMany({ where: { runId: run.id }, orderBy: { seq: 'asc' } });
  const row = await prisma.run.findFirstOrThrow({ where: { id: run.id } });
  const pick = ({ id: _id, runId: _r, createdAt: _c, startedAt: _s, durationMs: _d, ...rest }: Record<string, unknown>) => rest;
  const { id: _i, createdAt: _c, updatedAt: _u, startedAt: _s, finishedAt: _f, leaseUntil: _l, leaseOwner: _o, activeMs: _a, modelMs: _m, userId: _uid, ...runRow } = row as unknown as Record<string, unknown>;
  return { runId: run.id, snap: scrub({ outcome, inputs: s.inputs, actions: fabric.actions, steps: steps.map((x) => pick(x as unknown as Record<string, unknown>)), run: runRow }), label };
}

const PLANTED = [CARD, '1111 1111 1111', '4111111111111111', EMAIL, 'jane.doe', PASSWORD, 'planted-pw', QUERY, '?session'];

function ctxFor(userId: string): ExportContext {
  return { exportId: 'test', scope: 'user', subjectId: userId, requestedById: userId, db: app.get(PrismaSystemService).asSystem('export'), datamodel: Prisma.dmmf.datamodel, pageSize: 50, now: new Date(), timeZone: 'UTC' } as ExportContext;
}
async function dataset(userId: string, request: Partial<RunDatasetRequest>): Promise<{ text: string; tables: Record<string, { rows: Record<string, unknown>[] }> }> {
  const out = new PassThrough();
  const parts: Buffer[] = [];
  out.on('data', (c: Buffer) => parts.push(c));
  await JSON_EXPORT_WRITER.write(RUN_DATASET_EXPORT_SOURCE.collect(ctxFor(userId), runDatasetRequestSchema.parse(request)), out, { source: RUN_DATASET_EXPORT_SOURCE.id, exportedAt: new Date(), appSlug: 'hexactra' });
  const text = Buffer.concat(parts).toString('utf8');
  return { text, tables: (JSON.parse(text) as { datasets: Record<string, { rows: Record<string, unknown>[] }> }).datasets };
}

describe('the masked round record (E62.3)', () => {
  let owner: { userId: string; token: string };
  let offRun: Awaited<ReturnType<typeof runOnce>>;
  let onRun: Awaited<ReturnType<typeof runOnce>>;

  beforeAll(async () => {
    owner = await login('rounds-owner');
    offRun = await runOnce(owner.userId, 'off');
    expect((await call(owner.token, 'PATCH', '/user-settings', { decisionModel: { captureRounds: true } })).statusCode).toBe(200);
    onRun = await runOnce(owner.userId, 'on');
  });

  it('is off by default: no row, and the run with it on is the same run', async () => {
    expect(await prisma.dmRoundState.count({ where: { runId: offRun.runId } })).toBe(0);
    expect(onRun.snap).toEqual(offRun.snap);
    expect(await prisma.dmRoundState.count({ where: { runId: onRun.runId } })).toBe(3);
  });

  it('keeps per round the masked marks, the address without its query, the plan item and the tier, joined to the steps by seq', async () => {
    const rows = await prisma.dmRoundState.findMany({ where: { runId: onRun.runId }, orderBy: { round: 'asc' } });
    expect(rows.map((r) => r.round)).toEqual([1, 2, 3]);
    expect(rows.every((r) => r.userId === owner.userId && r.tier === 'standard' && r.shown)).toBe(true);
    expect(rows[0]!.url).toBe('https://shop.example.test/account');
    expect(rows[0]!.planItemId).toBeNull();
    expect(rows[1]).toMatchObject({ planItemId: 'p1', planItem: 'Open the bills page' });
    expect(rows[0]!.marks).toContain('[1] a "Bills"');
    // The card's label is there, masked; the field is there without what it holds.
    expect(rows[0]!.marks).toMatch(/\[2\] span "Card •+1111 on file"|\[2\] span "Card [^"]*1111 on file"/);
    expect(rows[0]!.marks).toContain('[4] input at');
    // The steps of round r are seq_r up to seq_{r+1}, exclusive.
    const steps = await prisma.runStep.findMany({ where: { runId: onRun.runId }, orderBy: { seq: 'asc' }, select: { seq: true, action: true } });
    const of = (i: number) => steps.filter((s) => s.seq >= rows[i]!.seq && (i + 1 >= rows.length || s.seq < rows[i + 1]!.seq)).map((s) => s.action);
    expect(of(0)).toEqual(['plan', 'click']);
    expect(of(1)).toEqual(['scroll']);
    expect(of(2)[0]).toBe('plan');
  });

  it('never holds the planted card number, email, password or query', async () => {
    const stored = JSON.stringify(await prisma.dmRoundState.findMany({ where: { runId: onRun.runId } }));
    for (const p of PLANTED) expect(stored).not.toContain(p);
  });

  it('the run dataset adds round_states with includeSteps, masked, and only when a run kept one', async () => {
    const withSteps = await dataset(owner.userId, { includeSteps: true });
    const rounds = withSteps.tables.round_states!.rows;
    expect(rounds.filter((r) => r.run_id === onRun.runId).map((r) => r.round)).toEqual([1, 2, 3]);
    expect(rounds.some((r) => r.run_id === offRun.runId)).toBe(false);
    expect(rounds[0]).toMatchObject({ seq: expect.any(Number), tier: 'standard', url: 'https://shop.example.test/account', shown: true });
    expect(Object.keys(rounds[0]!).sort()).toEqual(['created_at', 'marks', 'plan_item', 'plan_item_id', 'round', 'run_id', 'seq', 'shown', 'tier', 'url']);
    for (const p of PLANTED) expect(withSteps.text).not.toContain(p);
    expect((await dataset(owner.userId, {})).tables.round_states).toBeUndefined();
    // An owner who never kept one gets the file exactly as before: no round_states table.
    const other = await login('rounds-other');
    await prisma.run.create({ data: { userId: other.userId, goal: 'g', status: 'succeeded' } });
    expect((await dataset(other.userId, { includeSteps: true })).tables.round_states).toBeUndefined();
  });

  it('goes with its run: deleted with it, and by the retention rule', async () => {
    const deleted = await runOnce(owner.userId, 'delete');
    expect(await prisma.dmRoundState.count({ where: { runId: deleted.runId } })).toBe(3);
    expect((await call(owner.token, 'DELETE', `/runs/${deleted.runId}`)).statusCode).toBe(204);
    expect(await prisma.dmRoundState.count({ where: { runId: deleted.runId } })).toBe(0);

    const kept = await runOnce(owner.userId, 'retention');
    expect(await prisma.dmRoundState.count({ where: { runId: kept.runId } })).toBe(3);
    const later = new Date(Date.now() + 10 * 86_400_000);
    const done = await app.get(RunRetentionService).apply(owner.userId, effectiveRetentionRule({ keepDays: 1, keepPerTask: null, keepFailedDays: null }, null), { now: later, floorHours: 0 });
    expect(done.deleted).toBeGreaterThan(0);
    expect(await prisma.dmRoundState.count({ where: { runId: kept.runId } })).toBe(0);
    expect(await prisma.dmRoundState.count({ where: { userId: owner.userId } })).toBe(0);
  });

  it('the switch is one key of decisionModel: its write keeps the siblings, and another namespace keeps it', async () => {
    const u = await login('rounds-settings');
    // E62.15's keys, as that build writes them.
    await prisma.userSettings.upsert({ where: { userId: u.userId }, create: { userId: u.userId, value: { decisionModel: { enabled: true, defaultMode: 'compare' } } }, update: { value: { decisionModel: { enabled: true, defaultMode: 'compare' } } } });
    expect(readCaptureRounds((await prisma.userSettings.findUniqueOrThrow({ where: { userId: u.userId } })).value)).toBe(false);
    expect((await call(u.token, 'PATCH', '/user-settings', { decisionModel: { captureRounds: true } })).statusCode).toBe(200);
    const after = (await prisma.userSettings.findUniqueOrThrow({ where: { userId: u.userId } })).value as { decisionModel: Record<string, unknown> };
    expect(after.decisionModel).toEqual({ enabled: true, defaultMode: 'compare', captureRounds: true });
    expect((await call(u.token, 'PATCH', '/user-settings', { chat: { useSavedTasks: false } })).statusCode).toBe(200);
    const again = (await prisma.userSettings.findUniqueOrThrow({ where: { userId: u.userId } })).value as { decisionModel: Record<string, unknown> };
    expect(again.decisionModel).toEqual({ enabled: true, defaultMode: 'compare', captureRounds: true });
    expect((await call(u.token, 'PATCH', '/user-settings', { decisionModel: { captureRounds: false } })).statusCode).toBe(200);
    expect(readCaptureRounds((await prisma.userSettings.findUniqueOrThrow({ where: { userId: u.userId } })).value)).toBe(false);
  });

  it('is listed in the user-owned data registry: deleted with the user and in their data export', () => {
    expect(APP_USER_DATA_MODELS).toContainEqual({ model: 'DmRoundState', category: 'browser-tasks' });
    expect(ROUND_STATES_USER_OWNED_MODELS).toEqual([expect.objectContaining({ model: 'DmRoundState', ownerField: 'userId', purge: 'delete', export: 'include' })]);
  });

  it('a benchmark trial keeps it only when its benchmark asked, never from the owner switch', () => {
    const base = { benchmarkId: 'b', trialId: 't', allowedDomains: ['challenge.example.test'], confirmRiskyActions: false };
    expect(benchmarkCapturesRounds({ trigger: 'benchmark', context: benchmarkRunContext(base) })).toBe(false);
    expect(benchmarkRunContext(base).benchmark).not.toHaveProperty('captureRounds');
    expect(benchmarkCapturesRounds({ trigger: 'benchmark', context: benchmarkRunContext({ ...base, captureRounds: true }) })).toBe(true);
    // A run that is not a trial never reads the benchmark entry.
    expect(benchmarkCapturesRounds({ trigger: 'manual', context: benchmarkRunContext({ ...base, captureRounds: true }) })).toBe(false);
  });
});
