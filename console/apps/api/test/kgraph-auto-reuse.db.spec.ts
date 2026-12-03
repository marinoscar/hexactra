// E59.8 (#1299) against a real database: a task in Learn only whose learned steps matched its last two clean runs switches to Learn and
// reuse by itself when no step sends, pays, uploads or writes, once, with one notification; the owner's Undo keeps it in Learn only for
// good. A procedure with a commit-class step stays in Learn only and the task's card says it is ready for the owner to review and switch.
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { AiService } from '@marinoscar/platform-api/ai';
import { NotificationsService } from '@marinoscar/platform-api/notifications';
import { randomUUID } from 'node:crypto';

import { aVersion, call, lit } from '@marinoscar/hexactra-kgraph/testing';

import { KgraphAutoReuseService } from '../src/kgraph/auto-reuse.service';
import { KgraphAfterRun } from '../src/kgraph/kgraph-compile.job';
import { COMPILE_OUTCOME_NODE, KgraphCompileService } from '../src/kgraph/kgraph-compile.service';
import { KgraphEnabledService } from '../src/kgraph/kgraph-enabled.service';
import { PrismaProcedureStore } from '../src/kgraph/prisma-procedure-store';
import { createApp } from '../src/main';
import { PrismaService } from '../src/prisma/prisma.service';
import { QuestionEvents } from '../src/questions/question-events';
import { QuestionsService } from '../src/questions/questions.service';
import { GoalRunnerService } from '../src/runner/goal-runner.service';
import { TasksService } from '../src/tasks/tasks.service';
import { fakeSecretsFabric, type SecretsFabric } from './support/fake-secrets-fabric';

let app: NestFastifyApplication;
let prisma: PrismaService;
const stamp = `${Date.now()}`;
const workerMode = process.env.JOBS_WORKER_MODE;

beforeAll(async () => {
  process.env.JOBS_WORKER_MODE = 'off';
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  if (workerMode === undefined) delete process.env.JOBS_WORKER_MODE;
  else process.env.JOBS_WORKER_MODE = workerMode;
  prisma = app.get(PrismaService);
});
afterAll(async () => {
  await app?.close();
});

async function login(email: string, role: 'contributor' | 'admin' = 'contributor') {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email, role } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { userId: me.json<{ data: { id: string } }>().data.id, token };
}
const patch = (token: string, url: string, payload: object) => app.inject({ method: 'PATCH', url: `/api${url}`, headers: { authorization: `Bearer ${token}` }, payload });

type Call = [name: string, args: Record<string, unknown>];
type Tool = { tool: { name: string }; execute: (a: unknown, c: unknown) => Promise<unknown> };
function scriptedAi(scripts: Call[][]) {
  const runTools = jest.fn(async (req: { tools: Tool[]; onStep?: (s: unknown) => void }) => {
    let step = 0;
    for (const [name, args] of scripts.shift() ?? []) {
      const t = req.tools.find((x) => x.tool.name === name);
      if (t) await t.execute(args, { userId: 'u' });
      req.onStep?.({ step: ++step, response: { usage: { inputTokens: 10, outputTokens: 5 } }, calls: [] });
    }
    return { final: { outputText: '' }, steps: [], stopReason: 'steps_exhausted' };
  });
  return { forUser: () => ({ runTools }) } as unknown as AiService;
}
const notifier = { finished: jest.fn(), needsYou: jest.fn(), started: jest.fn(), savedLoginUsed: jest.fn(), savedApprovalsUsed: jest.fn(), overBudget: jest.fn() };
function runnerOf(fabric: SecretsFabric, ai: AiService) {
  const questions = new QuestionsService(prisma, fabric.client, { enqueue: async () => undefined } as never, new QuestionEvents());
  const r = new GoalRunnerService(prisma, app.get(TasksService), fabric.client, ai, notifier as never, questions);
  r.kgraph = app.get(KgraphEnabledService);
  r.kgraphAfterRun = app.get(KgraphAfterRun);
  return r;
}

type TaskKg = { taskId: string; mode: string; available: boolean; autoReuse?: { state: string; versionNumber: number; reasons: string[] } | null };

describe('learned procedures switch to reuse after clean runs when safe (#1299)', () => {
  let owner: { userId: string; token: string };
  let admin: { token: string };
  beforeAll(async () => {
    admin = await login(`kgauto-admin-${stamp}@example.test`, 'admin');
    owner = await login(`kgauto-owner-${stamp}@example.test`);
    await patch(admin.token, '/system-settings', { kgraph: { enabled: true, pacing: 'fast' } });
    await patch(owner.token, '/user-settings', { kgraph: { enabled: true } });
  });
  afterAll(async () => {
    await patch(admin.token, '/system-settings', { kgraph: { enabled: false } });
  });

  const db = () => prisma.forUser({ userId: owner.userId });
  const taskKg = async (taskId: string) => {
    const res = await app.inject({ method: 'GET', url: `/api/tasks/${taskId}/kgraph`, headers: { authorization: `Bearer ${owner.token}` } });
    expect(res.statusCode).toBe(200);
    return res.json<{ data: TaskKg }>().data;
  };
  const putMode = (taskId: string, mode: string) => app.inject({ method: 'PUT', url: `/api/tasks/${taskId}/kgraph`, headers: { authorization: `Bearer ${owner.token}` }, payload: { mode } });

  it('a safe keep-alive switches once after two matching clean runs, notifies once, and Undo keeps it in Learn only', async () => {
    const compiler = app.get(KgraphCompileService);
    const auto = app.get(KgraphAutoReuseService);
    const notify = jest.spyOn(app.get(NotificationsService), 'notify').mockResolvedValue(undefined as never);
    // A task the owner never set is in Learn only (#1031).
    const task = await db().task.create({ data: { userId: owner.userId, name: 'Marriott keep-alive', goal: 'Sign in to the shop', confirmRiskyActions: false } });
    const runOf = async (handoff = false) => {
      const run = await db().run.create({ data: { userId: owner.userId, taskId: task.id, goal: 'Sign in to the shop' } });
      const fabric = fakeSecretsFabric('https://shop.example.test/start');
      fabric.page.inputs = [{ selector: '#q', tag: 'input' }, { selector: '#go', tag: 'button' }];
      const script: Call[] = [['navigate', { url: 'https://shop.example.test/account', reason: 'open' }], ['type_text', { selector: '#q', text: 'me', submit: false }], ['click', { selector: '#go', reason: 'in' }], ['finish', { success: true, result: 'Signed in.' }]];
      await runnerOf(fabric, scriptedAi([script])).advance(run.id, owner.userId, null);
      expect((await prisma.run.findUniqueOrThrow({ where: { id: run.id } })).status).toBe('succeeded');
      if (handoff) {
        const seq = (await prisma.runStep.aggregate({ where: { runId: run.id }, _max: { seq: true } }))._max.seq ?? 0;
        await prisma.runStep.create({ data: { runId: run.id, seq: seq + 1, kind: 'handoff', action: 'answered', ok: true, summary: 'answered', durationMs: 0 } });
      }
      return run.id;
    };

    // Run 1 is learned; one clean run is not enough.
    const r1 = await runOf();
    expect(await compiler.compileRun(owner.userId, r1)).toBe('compiled');
    expect(await auto.afterCompile(owner.userId, r1)).toBe('waiting');
    // Run 2 asked the owner for something (a handoff): it matches, but it is not clean, so nothing switches.
    const r2 = await runOf(true);
    expect(await compiler.compileRun(owner.userId, r2)).toBe('matched');
    expect(await auto.afterCompile(owner.userId, r2)).toBe('waiting');
    expect((await taskKg(task.id)).mode).toBe('learn');
    // Run 3 matches, cleanly: runs 3 and 2 are the latest two, and 2 had a handoff. Run 4 matches too: now the latest two are clean.
    const r3 = await runOf();
    expect(await compiler.compileRun(owner.userId, r3)).toBe('matched');
    expect(await auto.afterCompile(owner.userId, r3)).toBe('waiting');
    const r4 = await runOf();
    expect(await compiler.compileRun(owner.userId, r4)).toBe('matched');
    expect(await auto.afterCompile(owner.userId, r4)).toBe('switched');

    // The run's panel says it matched the learned version.
    const panel = await app.inject({ method: 'GET', url: `/api/kgraph/runs/${r4}`, headers: { authorization: `Bearer ${owner.token}` } });
    expect(panel.json<{ data: { learned: { outcome: string; reason: string } } }>().data.learned).toMatchObject({ outcome: 'matched', reason: 'Matched version 1: this run did the same steps.' });

    // The task is in reuse now; its next run is the candidate's verification run (the candidate is unchanged).
    const kg = await taskKg(task.id);
    expect(kg.mode).toBe('reuse');
    expect(kg.autoReuse).toMatchObject({ state: 'switched', versionNumber: 1, reasons: [] });
    const proc = (await app.get(PrismaProcedureStore).findProcedureForTask(owner.userId, task.id))!;
    expect((await app.get(PrismaProcedureStore).listVersions(owner.userId, proc.id)).map((v) => v.state)).toEqual(['candidate']);
    // One notification, naming the task, linking to it.
    const sent = notify.mock.calls.filter(([event]) => event === 'kgraph.reuse_on');
    expect(sent).toEqual([['kgraph.reuse_on', owner.userId, { taskId: task.id, task: 'Marriott keep-alive', url: `/tasks/${task.id}` }]]);
    const audit = await prisma.auditEvent.findFirst({ where: { action: 'kgraph.task_mode_changed', targetId: task.id }, orderBy: { createdAt: 'desc' } });
    expect(audit?.meta).toMatchObject({ from: 'learn', to: 'reuse', by: 'auto' });

    // Undo: the owner sets Learn only. The rule never switches this task again, and nothing more is sent.
    expect((await putMode(task.id, 'learn')).statusCode).toBe(200);
    expect((await taskKg(task.id)).autoReuse).toBeUndefined();
    expect(await auto.afterCompile(owner.userId, r4)).toBe('skipped');
    expect((await taskKg(task.id)).mode).toBe('learn');
    expect(notify.mock.calls.filter(([event]) => event === 'kgraph.reuse_on')).toHaveLength(1);
    notify.mockRestore();
  });

  it('a procedure that sends stays in Learn only and is shown as ready for the owner to review and switch', async () => {
    const auto = app.get(KgraphAutoReuseService);
    const store = app.get(PrismaProcedureStore);
    const notify = jest.spyOn(app.get(NotificationsService), 'notify').mockResolvedValue(undefined as never);
    const task = await db().task.create({ data: { userId: owner.userId, name: 'Weekly report mail', goal: 'Mail the report', confirmRiskyActions: false } });
    await prisma.kgTaskSettings.create({ data: { taskId: task.id, userId: owner.userId, mode: 'learn' } });
    const r1 = await db().run.create({ data: { userId: owner.userId, taskId: task.id, goal: 'Mail the report', status: 'succeeded' } });
    const r2 = await db().run.create({ data: { userId: owner.userId, taskId: task.id, goal: 'Mail the report', status: 'succeeded' } });
    const procedureId = `kgp-${randomUUID()}`;
    const now = new Date().toISOString();
    await store.putProcedure({ id: procedureId, owner: owner.userId, task: task.id, name: 'Weekly report mail', activeVersion: null, createdAt: now, updatedAt: now });
    const version = aVersion([call('n', 'navigate', { url: lit('https://shop.example.test/report') }), call('m', 'mail_send', { subject: lit('Report') })], { id: `kgv-${randomUUID()}`, procedure: procedureId, sourceRun: r1.id });
    await store.putVersion(owner.userId, version);
    await prisma.kgTrace.createMany({
      data: [
        { userId: owner.userId, runId: r1.id, seq: 1, tool: 'navigate', family: 'browser', commits: false, bindings: {}, post: {}, ok: true, outcome: 'ran' },
        { userId: owner.userId, runId: r1.id, seq: 2, tool: 'mail_send', family: 'accounts', commits: true, bindings: {}, post: {}, ok: true, outcome: 'ran' },
      ],
    });
    await db().kgNode.create({ data: { id: `kgc-${randomUUID()}`, userId: owner.userId, type: COMPILE_OUTCOME_NODE, key: r2.id, label: 'matched', props: { outcome: 'matched', versionId: version.id, versionNumber: 1, otherVersionNumber: 1 } } });

    expect(await auto.afterCompile(owner.userId, r2.id)).toBe('suggested');
    const kg = await taskKg(task.id);
    expect(kg.mode).toBe('learn');
    expect(kg.autoReuse).toMatchObject({ state: 'ready', versionNumber: 1, reasons: ['a change to a connected account'] });
    expect(notify.mock.calls.filter(([event]) => event === 'kgraph.reuse_on')).toHaveLength(0);
    // The owner's switch is the only way: once in reuse, the card's suggestion is gone.
    expect((await putMode(task.id, 'reuse')).statusCode).toBe(200);
    expect((await taskKg(task.id)).autoReuse).toBeUndefined();
    notify.mockRestore();
  });
});
