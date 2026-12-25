// A run an outside assistant drives ends after 60 minutes without activity. No worker holds it, so an assistant that went quiet
// left it `running`, with its browser session open, for days. The wait for the owner is never counted.
import { randomUUID } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { createApp } from '../src/main';
import { FabricClient, FabricError } from '../src/fabric/fabric.client';
import { PrismaService } from '../src/prisma/prisma.service';
import { EXTERNAL_IDLE_ERROR, EXTERNAL_IDLE_SWEEP_JOB, ExternalIdleSweep, ExternalIdleSweepTask } from '../src/tasks/external-idle.job';

let app: NestFastifyApplication;
let prisma: PrismaService;
let sweeper: ExternalIdleSweep;
let userId: string;
let headers: { authorization: string };
let request: jest.SpyInstance;
/** The machine a person controls, or whether the fabric is down. */
let controlled: string | null = null;
let down = false;
const HOST = randomUUID();

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);

beforeAll(async () => {
  process.env.JOBS_WORKER_MODE = 'off';
  app = await createApp();
  await app.init();
  prisma = app.get(PrismaService);
  sweeper = app.get(ExternalIdleSweep);
  request = jest.spyOn(app.get(FabricClient), 'request').mockImplementation((async (method: string, path: string) => {
    if (down) throw new FabricError('unreachable', 'Cannot reach the fabric');
    if (method === 'GET' && path.endsWith('/takeover')) {
      if (controlled && path.includes(controlled)) return { lease_id: 'l' };
      throw new FabricError('api', 'no takeover', 404, 'not_found');
    }
    if (method === 'GET' && path.startsWith('/v1/sessions/')) return { host_id: HOST };
    return undefined;
  }) as never);
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `external-idle-${Date.now()}@example.test`, role: 'contributor' } });
  headers = { authorization: `Bearer ${new URL(String(res.headers.location)).searchParams.get('token')!}` };
  userId = (await app.inject({ method: 'GET', url: '/api/auth/me', headers })).json<{ data: { id: string } }>().data.id;
});
beforeEach(async () => {
  request.mockClear();
  controlled = null;
  down = false;
  await prisma.run.deleteMany({ where: { userId } });
});
afterAll(async () => {
  request?.mockRestore();
  await app?.close();
});

/** A run started three hours ago whose last step is `lastStep` minutes old. */
async function newRun(lastStep: number, data: Record<string, unknown> = {}) {
  const run = await prisma.run.create({
    data: { userId, goal: 'g', status: 'running', trigger: 'external', sessionId: randomUUID(), createdAt: ago(180), startedAt: ago(180), activeSince: ago(180), stepCount: 1, ...data } as never,
  });
  await prisma.runStep.create({ data: { runId: run.id, seq: 1, kind: 'action', action: 'text', ok: true, summary: 's', createdAt: ago(lastStep) } });
  return run;
}
const ask = (runId: string, data: Record<string, unknown>) =>
  prisma.question.create({ data: { ownerUserId: userId, askedBy: 'agent:x', runId, prompt: 'p', ...data } as never });
const read = (id: string) => prisma.run.findUniqueOrThrow({ where: { id } });
const deletes = () => request.mock.calls.filter(([m]) => m === 'DELETE').map(([, p]) => p);

describe('an external run without activity', () => {
  it('ends after 60 minutes with the reason, and its session once; the assistant is told the session ended', async () => {
    const run = await newRun(61);
    expect(await sweeper.anyDue()).toBe(true);
    expect(await sweeper.sweep()).toBe(1);
    expect(await read(run.id)).toMatchObject({ status: 'cancelled', stopReason: 'cancelled', error: EXTERNAL_IDLE_ERROR, cancelRequestedAt: null });
    expect(deletes()).toEqual([`/v1/sessions/${run.sessionId}`]);
    const res = await app.inject({ method: 'POST', url: `/api/browser/sessions/${run.id}/actions`, headers, payload: { action: { type: 'screenshot' } } });
    expect(res.json().code).toBe('SESSION_ENDED');
    expect(await sweeper.sweep()).toBe(0);
  });

  it('is kept by a step within the hour, or a return to running', async () => {
    await newRun(59);
    await newRun(120, { activeSince: ago(5) });
    expect(await sweeper.anyDue()).toBe(false);
    expect(await sweeper.sweep()).toBe(0);
  });

  it('is kept while the owner can still answer, and for an hour after the answer or the expiry', async () => {
    const open = await newRun(170, { status: 'waiting_human', activeSince: null });
    await ask(open.id, { status: 'pending', expiresAt: ago(-600) });
    const approval = await newRun(170);
    await ask(approval.id, { status: 'pending', expiresAt: ago(-600) });
    const answered = await newRun(170);
    await ask(answered.id, { status: 'answered', expiresAt: ago(100), answeredAt: ago(30) });
    const expired = await newRun(170, { status: 'waiting_human', activeSince: null });
    await ask(expired.id, { status: 'expired', expiresAt: ago(30) });
    const unmirrored = await newRun(170, { status: 'waiting_human', activeSince: null, handoffExpiresAt: ago(-600) });
    expect(await sweeper.sweep()).toBe(0);
    expect((await read(unmirrored.id)).status).toBe('waiting_human');
  });

  it('ends once an answer nobody came back for is an hour old', async () => {
    const answered = await newRun(170, { status: 'waiting_human', activeSince: null, handoffExpiresAt: ago(-600) });
    await ask(answered.id, { status: 'answered', expiresAt: ago(-600), answeredAt: ago(61) });
    const expired = await newRun(170, { status: 'waiting_human', activeSince: null, handoffExpiresAt: ago(61) });
    await ask(expired.id, { status: 'expired', expiresAt: ago(61) });
    expect(await sweeper.sweep()).toBe(2);
    expect((await read(answered.id)).status).toBe('cancelled');
    expect((await read(expired.id)).status).toBe('cancelled');
  });

  it('is kept while a person controls its machine, or while the fabric cannot say', async () => {
    const run = await newRun(170);
    controlled = HOST;
    expect(await sweeper.sweep()).toBe(0);
    controlled = null;
    down = true;
    expect(await sweeper.sweep()).toBe(0);
    expect((await read(run.id)).status).toBe('running');
    down = false;
    expect(await sweeper.sweep()).toBe(1);
  });

  it("never touches a run of the console's own runner", async () => {
    const run = await newRun(170, { trigger: 'manual' });
    expect(await sweeper.sweep()).toBe(0);
    expect((await read(run.id)).status).toBe('running');
  });

  it('the cron enqueues the job only when a run is due', async () => {
    const task = app.get(ExternalIdleSweepTask);
    const jobs = () => prisma.job.count({ where: { type: EXTERNAL_IDLE_SWEEP_JOB } });
    const before = await jobs();
    await newRun(5);
    await task.handleCron();
    expect(await jobs()).toBe(before);
    await newRun(170);
    await task.handleCron();
    expect(await jobs()).toBe(before + 1);
    await prisma.job.deleteMany({ where: { type: EXTERNAL_IDLE_SWEEP_JOB } });
  });
});
