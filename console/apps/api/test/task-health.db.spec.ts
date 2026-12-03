// E59.2 (#1293): keep-alive runs are health checks. A run of a task with the check on that fails, gets stuck, has to ask for a
// sign-in or a code, or takes over 3x its usual time sends `tasks.health_check_failed` once, with the plain reason and the fix, and the
// verdict is kept on the task (GET /api/tasks/health). Against a real database, the real end hook and the platform's dispatcher.
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { TASK_HEALTH_CHECK_FAILED_EVENT } from '../src/platform/notifications/hexactra.notifications';
import { createApp } from '../src/main';
import { PrismaService } from '../src/prisma/prisma.service';
import { TaskHealthDoctorCheck } from '../src/tasks/task-health.doctor-check';
import { TasksService } from '../src/tasks/tasks.service';

let app: NestFastifyApplication;
let prisma: PrismaService;
let tasks: TasksService;

beforeAll(async () => {
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  prisma = app.get(PrismaService);
  tasks = app.get(TasksService, { strict: false });
});
afterAll(async () => {
  await app?.close();
});

async function user(email: string): Promise<{ id: string; token: string }> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email, role: 'contributor' } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { id: me.json<{ data: { id: string } }>().data.id, token };
}

const MARRIOTT_GOAL = 'Keep my Marriott session active. Read only; change nothing.\n\n1. Go to https://www.marriott.com/loyalty/myAccount/activity.mi';

async function task(uid: string, name = 'Marriott keep-alive', goal = MARRIOTT_GOAL) {
  return prisma.task.create({ data: { userId: uid, name, goal } });
}

async function run(uid: string, taskId: string, minutesAgo = 2) {
  return prisma.run.create({ data: { userId: uid, taskId, goal: MARRIOTT_GOAL, trigger: 'schedule', status: 'running', startedAt: new Date(Date.now() - minutesAgo * 60_000) } });
}

async function ask(uid: string, runId: string, kind: string, source: string | null = null) {
  await prisma.question.create({ data: { ownerUserId: uid, askedBy: 'agent', runId, kind, source, prompt: 'Please sign in', status: 'answered', expiresAt: new Date(Date.now() + 3_600_000) } });
}

const notices = (uid: string) => prisma.notification.findMany({ where: { userId: uid, eventKey: TASK_HEALTH_CHECK_FAILED_EVENT } });
/** The browser channel's delivery rows, once the dispatch has written `n` of them (it settles after `notify` returns). */
async function sentFor(uid: string, n: number) {
  const read = () => prisma.notificationDelivery.findMany({ where: { userId: uid, eventKey: TASK_HEALTH_CHECK_FAILED_EVENT, channel: 'browser' } });
  for (let i = 0; i < 50; i++) {
    const rows = await read();
    if (rows.length >= n) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  // A little longer, so a second (wrong) notification would show.
  await new Promise((r) => setTimeout(r, 200));
  return read();
}

describe('health checks (E59.2)', () => {
  it('a sign-in question after a saved login sends one notification with the plain reason, and keeps the verdict', async () => {
    const { id: uid, token } = await user(`health-ask-${Date.now()}@example.test`);
    const t = await task(uid);
    const r = await run(uid, t.id);
    await prisma.runStep.create({ data: { runId: r.id, seq: 1, kind: 'action', action: 'navigate', args: { url: 'https://www.marriott.com/loyalty/myAccount/activity.mi' }, summary: 'opened the page' } });
    await prisma.runStep.create({ data: { runId: r.id, seq: 2, kind: 'action', action: 'sign_in_with_saved_login', args: { ref: 'login-1' }, summary: "signed in with the saved login 'Marriott'" } });
    await ask(uid, r.id, 'login');
    await tasks.transition(uid, r.id, 'succeeded', { result: 'Points: 1000' });

    const deliveries = await sentFor(uid, 1);
    expect(deliveries).toHaveLength(1);
    const data = await notices(uid);
    expect(JSON.stringify(data)).toContain('Marriott keep-alive needs attention');
    expect(JSON.stringify(data)).toContain('marriott.com asked for the password (saved login rejected)');

    const res = await app.inject({ method: 'GET', url: '/api/tasks/health', headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ data: { items: Record<string, unknown>[]; sites: Record<string, unknown>[] } }>().data;
    expect(body.items).toEqual([
      expect.objectContaining({ taskId: t.id, on: true, source: 'default', site: 'marriott.com', status: 'failed', problem: 'asked', lastRunId: r.id, reason: 'marriott.com asked for the password (saved login rejected)' }),
    ]);
    // The run succeeded once the owner signed in: the site is signed in as of then.
    expect(body.sites).toEqual([expect.objectContaining({ site: 'marriott.com', status: 'failed' })]);
    expect(body.sites[0]!.signedInAt).toEqual(expect.any(String));
  });

  it('a failed run and a stall each notify; an ordinary success is ok and silent', async () => {
    const { id: uid } = await user(`health-fail-${Date.now()}@example.test`);
    const t = await task(uid, 'ATT keep-alive', 'Keep my AT&T session active. Go to https://www.att.com/acctmgmt/billing/mybillingcenter');
    const failed = await run(uid, t.id);
    await tasks.transition(uid, failed.id, 'failed', { error: 'The agent could not reach the goal' });
    expect((await prisma.taskHealth.findUniqueOrThrow({ where: { taskId: t.id } })).problem).toBe('failed');

    const stalled = await run(uid, t.id);
    await tasks.transition(uid, stalled.id, 'failed', { error: 'Stopped: no progress', stopReason: 'stalled' });
    expect(await prisma.taskHealth.findUniqueOrThrow({ where: { taskId: t.id } })).toMatchObject({ status: 'failed', problem: 'stalled', site: 'att.com', lastRunId: stalled.id });
    expect(await sentFor(uid, 2)).toHaveLength(2);

    const fine = await run(uid, t.id);
    await tasks.transition(uid, fine.id, 'succeeded', { result: 'Balance: 10' });
    expect(await prisma.taskHealth.findUniqueOrThrow({ where: { taskId: t.id } })).toMatchObject({ status: 'ok', problem: null, reason: null, lastRunId: fine.id });
    expect(await sentFor(uid, 2)).toHaveLength(2);
  });

  it('a run over 3x the median of the earlier successes is slow', async () => {
    const { id: uid } = await user(`health-slow-${Date.now()}@example.test`);
    const t = await task(uid);
    const start = Date.now() - 3 * 86_400_000;
    for (let i = 0; i < 3; i++) {
      await prisma.run.create({ data: { userId: uid, taskId: t.id, goal: MARRIOTT_GOAL, status: 'succeeded', startedAt: new Date(start + i * 3_600_000), finishedAt: new Date(start + i * 3_600_000 + 2 * 60_000) } });
    }
    const r = await run(uid, t.id, 10);
    await tasks.transition(uid, r.id, 'succeeded', { result: 'ok' });
    const row = await prisma.taskHealth.findUniqueOrThrow({ where: { taskId: t.id } });
    expect(row).toMatchObject({ status: 'failed', problem: 'slow' });
    expect(row.reason).toMatch(/^It took 10 min, over 3× its usual 2 min$/);
    expect(await sentFor(uid, 1)).toHaveLength(1);
  });

  it('is off for an ordinary task until the owner turns it on; the owner can turn a keep-alive off', async () => {
    const { id: uid, token } = await user(`health-switch-${Date.now()}@example.test`);
    const plain = await task(uid, 'Weekly report', 'Download the weekly report from https://reports.example.com');
    const r1 = await run(uid, plain.id);
    await tasks.transition(uid, r1.id, 'failed', { error: 'boom' });
    expect(await prisma.taskHealth.findUnique({ where: { taskId: plain.id } })).toBeNull();
    expect(await sentFor(uid, 0)).toHaveLength(0);

    const put = await app.inject({ method: 'PUT', url: `/api/tasks/${plain.id}/health`, headers: { authorization: `Bearer ${token}` }, payload: { enabled: true } });
    expect(put.statusCode).toBe(200);
    expect(put.json<{ data: Record<string, unknown> }>().data).toMatchObject({ taskId: plain.id, on: true, source: 'owner', site: 'example.com' });
    const r2 = await run(uid, plain.id);
    await tasks.transition(uid, r2.id, 'failed', { error: 'boom' });
    expect(await sentFor(uid, 1)).toHaveLength(1);

    const keep = await task(uid);
    const off = await app.inject({ method: 'PUT', url: `/api/tasks/${keep.id}/health`, headers: { authorization: `Bearer ${token}` }, payload: { enabled: false } });
    expect(off.json<{ data: Record<string, unknown> }>().data).toMatchObject({ on: false, source: 'owner' });
    const r3 = await run(uid, keep.id);
    await tasks.transition(uid, r3.id, 'failed', { error: 'boom' });
    expect(await sentFor(uid, 1)).toHaveLength(1);

    const back = await app.inject({ method: 'PUT', url: `/api/tasks/${keep.id}/health`, headers: { authorization: `Bearer ${token}` }, payload: { enabled: null } });
    expect(back.json<{ data: Record<string, unknown> }>().data).toMatchObject({ on: true, source: 'default' });

    // Another user's task is a 404.
    const other = await user(`health-other-${Date.now()}@example.test`);
    const theirs = await app.inject({ method: 'PUT', url: `/api/tasks/${keep.id}/health`, headers: { authorization: `Bearer ${other.token}` }, payload: { enabled: true } });
    expect(theirs.statusCode).toBe(404);
  });

  it('the Doctor counts the tasks whose last check failed (counts only)', async () => {
    const { id: uid } = await user(`health-doctor-${Date.now()}@example.test`);
    const t = await task(uid);
    const r = await run(uid, t.id);
    await tasks.transition(uid, r.id, 'failed', { error: 'boom' });
    const outcome = await app.get(TaskHealthDoctorCheck, { strict: false }).run();
    expect(outcome.status).toBe('warn');
    expect(Number(outcome.data?.failing)).toBeGreaterThan(0);
    expect(JSON.stringify(outcome)).not.toContain(uid);
    expect(JSON.stringify(outcome)).not.toContain('marriott');
  });
});
