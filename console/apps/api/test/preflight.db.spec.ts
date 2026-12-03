// E59.3 (#1294): the pre-flight of a scheduled run against a real database with a fixed clock. Ten minutes before the firing it
// checks the connections and the sign-ins the task's last runs used, stores what it found, tells the owner once, and the run still
// starts at its time with the problems as a note.
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { createApp } from '../src/main';
import { PrismaService } from '../src/prisma/prisma.service';
import { PreflightService } from '../src/schedules/preflight.service';
import { SchedulesService } from '../src/schedules/schedules.service';
import { RunNotifier } from '../src/tasks/run-notifier';

let app: NestFastifyApplication;
const stamp = `${Date.now()}`;

// No job worker: it would pick the scheduled run up and fail it (no fabric here).
const workerMode = process.env.JOBS_WORKER_MODE;
beforeAll(async () => {
  process.env.JOBS_WORKER_MODE = 'off';
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  if (workerMode === undefined) delete process.env.JOBS_WORKER_MODE;
  else process.env.JOBS_WORKER_MODE = workerMode;
});
afterAll(async () => {
  await app?.close();
});

async function login(email: string) {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email, role: 'contributor' } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { token, userId: me.json<{ data: { id: string } }>().data.id };
}

describe('schedule pre-flight', () => {
  it('checks ten minutes before, notifies once, never blocks the run and leaves a note in it', async () => {
    const { token, userId } = await login(`preflight-${stamp}@example.test`);
    const headers = { authorization: `Bearer ${token}` };
    const prisma = app.get(PrismaService);
    const preflight = app.get(PreflightService);
    const schedules = app.get(SchedulesService);
    const notifier = app.get(RunNotifier);
    const notified = jest.spyOn(notifier, 'preflightFailed');

    const db = prisma.forUser({ userId });
    const task = await db.task.create({ data: { userId, name: 'Marriott keep-alive', goal: 'Keep my Marriott session active: https://www.marriott.com/loyalty. Read only.', needsBrowser: 'never' } });
    // The account the last run read mail with now needs a reconnect.
    await db.connection.create({ data: { userId, provider: 'google', accountId: `acct-${stamp}`, accountEmail: `owner-${stamp}@example.test`, label: `Work ${stamp}`, status: 'needs_reconnect', statusReason: 'GRANT_REVOKED' } });
    const last = await db.run.create({ data: { userId, taskId: task.id, goal: task.goal, status: 'succeeded', trigger: 'schedule' } });
    await prisma.runStep.create({ data: { runId: last.id, seq: 1, kind: 'action', action: 'mail_search', args: { connection: `Work ${stamp}`, subject: 'folio' }, ok: true, summary: 'found 1 message' } });

    const created = await app.inject({ method: 'POST', url: '/api/schedules', headers, payload: { taskId: task.id, cron: '0 9 * * *', timezone: 'UTC' } });
    expect(created.statusCode).toBe(201);
    const s = created.json<{ data: { id: string; nextRunAt: string } }>().data;
    // Only this schedule takes part (a kept database holds earlier runs' schedules).
    await prisma.taskSchedule.updateMany({ where: { id: { not: s.id } }, data: { enabled: false } });
    const firing = new Date(s.nextRunAt);

    // Eleven minutes before: not due yet. Nine minutes before: due.
    expect(await preflight.anyDue(new Date(firing.getTime() - 11 * 60_000))).toBe(false);
    const at = new Date(firing.getTime() - 9 * 60_000);
    expect(await preflight.anyDue(at)).toBe(true);
    const swept = await preflight.sweep(at);
    expect(swept).toEqual({ checked: 1, attention: 1 });

    const row = await prisma.schedulePreflight.findUniqueOrThrow({ where: { scheduleId: s.id } });
    expect(row.firingAt.toISOString()).toBe(firing.toISOString());
    expect(row.status).toBe('attention');
    expect(row.checked).toEqual(expect.arrayContaining(['connection']));
    expect(row.items).toEqual(expect.arrayContaining([{ check: 'connection', code: 'GRANT_REVOKED', text: expect.stringMatching(new RegExp(`^Work ${stamp}: `)), fix: { label: 'Open Connections', link: '/settings/connections' } }]));
    expect(row.notifiedAt).not.toBeNull();
    expect(notified).toHaveBeenCalledTimes(1);
    expect(notified.mock.calls[0]![1]).toMatchObject({ scheduleId: s.id, taskId: task.id, taskName: 'Marriott keep-alive', firingAt: firing.toISOString(), fixLink: expect.any(String) });
    // Nothing secret or personal in what is stored: no email address.
    expect(JSON.stringify(row.items)).not.toContain('@example.test');

    // Checked once per firing: a second sweep finds nothing due and tells nobody again.
    expect(await preflight.anyDue(new Date(at.getTime() + 60_000))).toBe(false);
    expect(await preflight.sweep(new Date(at.getTime() + 60_000))).toEqual({ checked: 0, attention: 0 });
    expect(notified).toHaveBeenCalledTimes(1);

    // The task page reads it with the schedule.
    const listed = await app.inject({ method: 'GET', url: `/api/schedules?taskId=${task.id}`, headers });
    const view = listed.json<{ data: { id: string; preflight?: { status: string; firingAt: string; items: unknown[] } }[] }>().data[0]!;
    expect(view.preflight).toMatchObject({ status: 'attention', firingAt: firing.toISOString() });

    // Never blocks: the firing starts the run at its time, and the problems open its trace as a note.
    const tick = await schedules.tick(new Date(firing.getTime() + 1_000));
    expect(tick.started).toBe(1);
    const run = await db.run.findFirstOrThrow({ where: { taskId: task.id, id: { not: last.id } } });
    expect(run.status).toBe('queued');
    const steps = await prisma.runStep.findMany({ where: { runId: run.id }, orderBy: { seq: 'asc' } });
    expect(steps).toEqual([expect.objectContaining({ seq: 1, kind: 'note', action: 'preflight', summary: expect.stringMatching(/^Pre-flight before this run: Work /) })]);

    // The next firing's result is new: the old one is no longer shown.
    const relisted = await app.inject({ method: 'GET', url: `/api/schedules?taskId=${task.id}`, headers });
    expect(relisted.json<{ data: { preflight?: unknown }[] }>().data[0]!.preflight).toBeUndefined();
  });

  it('a ready pre-flight leaves the run without a note', async () => {
    const { userId } = await login(`preflight-ok-${stamp}@example.test`);
    const prisma = app.get(PrismaService);
    const schedules = app.get(SchedulesService);
    const db = prisma.forUser({ userId });
    const task = await db.task.create({ data: { userId, name: 'Fares', goal: 'Check the fare', needsBrowser: 'never' } });
    const firing = new Date(Date.now() + 3 * 86_400_000);
    const s = await db.taskSchedule.create({ data: { userId, taskId: task.id, cron: '0 9 * * *', timezone: 'UTC', nextRunAt: firing } });
    await prisma.taskSchedule.updateMany({ where: { id: { not: s.id } }, data: { enabled: false } });
    await prisma.schedulePreflight.create({ data: { scheduleId: s.id, firingAt: firing, status: 'ready', checked: ['connection'], items: [] } });
    expect((await schedules.tick(new Date(firing.getTime() + 1_000))).started).toBe(1);
    const run = await db.run.findFirstOrThrow({ where: { taskId: task.id } });
    expect(await prisma.runStep.count({ where: { runId: run.id } })).toBe(0);
  });
});
