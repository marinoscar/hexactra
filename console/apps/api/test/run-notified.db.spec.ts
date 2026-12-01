// E58.26: the first sign-in card of a run sends "An agent needs you", and what that notification did is kept on the handoff step
// and shown in the run export (codes only), against a real database and the platform's real dispatcher. The Doctor's
// `runs.notifications` check reads the same delivery rows and the push subscriptions, counts only.
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { RUN_NEEDS_YOU_EVENT } from '../src/platform/notifications/hexactra.notifications';
import { createApp } from '../src/main';
import { PrismaService } from '../src/prisma/prisma.service';
import { RunNotificationsDoctorCheck } from '../src/tasks/run-notifications.doctor-check';
import { RunNotifier } from '../src/tasks/run-notifier';
import { RunTraceService } from '../src/tasks/run-trace.service';
import { TasksService } from '../src/tasks/tasks.service';

let app: NestFastifyApplication;
let prisma: PrismaService;
let notifier: RunNotifier;
let tasks: TasksService;

beforeAll(async () => {
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  prisma = app.get(PrismaService);
  notifier = app.get(RunNotifier, { strict: false });
  tasks = app.get(TasksService, { strict: false });
});
afterAll(async () => {
  await app?.close();
});

async function user(email: string): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email, role: 'contributor' } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return me.json<{ data: { id: string } }>().data.id;
}

/** A run whose FIRST request is a sign-in card, as the runner records it: the handoff step, then `waiting_human`, then `needsYou`. */
async function firstSignInCard(uid: string) {
  const run = await prisma.run.create({ data: { userId: uid, goal: 'Keep my hotel session active', trigger: 'manual', status: 'running', startedAt: new Date() } });
  await prisma.runStep.create({ data: { runId: run.id, seq: 1, kind: 'action', action: 'saved_logins', ok: true, summary: 'looked up saved logins: no match' } });
  await prisma.runStep.create({ data: { runId: run.id, seq: 2, kind: 'handoff', action: null, args: { kind: 'login', input: 'credentials' }, ok: true, summary: 'asked a person (login): Please sign in' } });
  const handoffId = '00000000-0000-4000-8000-000000012740';
  const expiresAt = new Date(Date.now() + 60 * 60_000);
  await tasks.transition(uid, run.id, 'waiting_human', { handoffId, handoffExpiresAt: expiresAt });
  await notifier.needsYou(uid, { ...run, handoffId }, 'Please provide your sign-in so I can check your points.', 'login', 'credentials', expiresAt);
  await notifier.settled();
  return run;
}

describe('the first sign-in card of a run (E58.26)', () => {
  it('sends runs.needs_you with its delivery rows, and keeps the result on the handoff step', async () => {
    const uid = await user(`notified-first-${Date.now()}@example.test`);
    const since = new Date(Date.now() - 1000);
    const run = await firstSignInCard(uid);

    const rows = await prisma.notificationDelivery.findMany({ where: { userId: uid, eventKey: RUN_NEEDS_YOU_EVENT, createdAt: { gte: since } } });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.find((r) => r.channel === 'browser')).toMatchObject({ status: 'sent' });
    // One handoff is ONE dispatch: one delivery row per channel and one inbox row (the browser channel's). With a device, the push
    // channel writes a second inbox row of its own (the id its payload carries): the "two rows 30-110 ms apart" seen in the owner's
    // console are those two channels of one notification, not two notifications (see the third case).
    for (const channel of new Set(rows.map((r) => r.channel))) expect(rows.filter((r) => r.channel === channel)).toHaveLength(1);
    expect(await prisma.notification.count({ where: { userId: uid, eventKey: RUN_NEEDS_YOU_EVENT } })).toBe(1);

    const step = await prisma.runStep.findUniqueOrThrow({ where: { runId_seq: { runId: run.id, seq: 2 } }, include: { notifiedRecord: true } });
    const notified = step.notifiedRecord!.notified as { at: string; channels: Record<string, string> };
    expect(notified.channels.browser).toBe('sent');
    // No device: the push channel's "No push subscriptions" row is not a failure.
    expect(notified.channels.push).toBe('off');
    expect(['sent', 'throttled', 'failed', 'off']).toContain(notified.channels.email);
    expect(Object.keys(notified.channels).sort()).toEqual(['browser', 'email', 'push']);
    expect(Number.isNaN(Date.parse(notified.at))).toBe(false);
    // Codes only: no address, message or error text.
    expect(JSON.stringify(notified)).not.toMatch(/@|subscriptions|Please/);
    // The other steps are untouched.
    expect((await prisma.runStep.findUniqueOrThrow({ where: { runId_seq: { runId: run.id, seq: 1 } }, include: { notifiedRecord: true } })).notifiedRecord).toBeNull();
  });

  it('the run export shows it on the handoff step only', async () => {
    const uid = await user(`notified-export-${Date.now()}@example.test`);
    const run = await firstSignInCard(uid);
    const trace = await app.get(RunTraceService, { strict: false }).build(uid, run.id, { screenshots: 'none' });
    const [action, handoff] = trace.steps;
    expect(action).not.toHaveProperty('notified');
    expect(handoff.notified).toMatchObject({ channels: { browser: 'sent', push: 'off' } });
  });

  it('a failed push is recorded as failed, and the Doctor reports it with the subscriptions per user (counts only)', async () => {
    const uid = await user(`notified-push-${Date.now()}@example.test`);
    // A device whose push cannot be sent here (no VAPID keys in the test deployment, or an unreachable endpoint).
    await prisma.pushSubscription.create({ data: { userId: uid, endpoint: `https://push.invalid/e58-26/${uid}`, p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM', auth: 'tBHItJI5svbpez7KI4CCXg' } });
    const run = await firstSignInCard(uid);
    const step = await prisma.runStep.findUniqueOrThrow({ where: { runId_seq: { runId: run.id, seq: 2 } }, include: { notifiedRecord: true } });
    expect((step.notifiedRecord!.notified as { channels: Record<string, string> }).channels.push).toBe('failed');
    // One push attempt, and the inbox rows are the browser channel's and the push channel's: two rows, one notification.
    expect(await prisma.notificationDelivery.count({ where: { userId: uid, eventKey: RUN_NEEDS_YOU_EVENT, channel: 'push' } })).toBe(1);
    expect(await prisma.notification.count({ where: { userId: uid, eventKey: RUN_NEEDS_YOU_EVENT } })).toBe(2);

    const outcome = await app.get(RunNotificationsDoctorCheck, { strict: false }).run();
    expect(outcome.status).toBe('warn');
    expect(Number(outcome.data?.pushFailed)).toBeGreaterThan(0);
    expect(JSON.stringify(outcome)).not.toContain(uid);
    expect(JSON.stringify(outcome)).not.toContain('push.invalid');
  });
});
