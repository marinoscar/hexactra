// Stop on a run an outside assistant drives. No worker holds such a run, so a flag alone left it `running` for as long as the
// assistant made no further call. Stop ends it, and its browser session, in the same request.
import { randomUUID } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { createApp } from '../src/main';
import { FabricClient } from '../src/fabric/fabric.client';
import { PrismaService } from '../src/prisma/prisma.service';

let app: NestFastifyApplication;
let prisma: PrismaService;
let userId: string;
let headers: { authorization: string };
let fabric: jest.SpyInstance;

beforeAll(async () => {
  process.env.JOBS_WORKER_MODE = 'off';
  app = await createApp();
  await app.init();
  prisma = app.get(PrismaService);
  fabric = jest.spyOn(app.get(FabricClient), 'request').mockResolvedValue(undefined as never);
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `external-stop-${Date.now()}@example.test`, role: 'contributor' } });
  headers = { authorization: `Bearer ${new URL(String(res.headers.location)).searchParams.get('token')!}` };
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers });
  userId = me.json<{ data: { id: string } }>().data.id;
});
beforeEach(() => fabric.mockClear());
afterAll(async () => {
  fabric?.mockRestore();
  await app?.close();
});

const newRun = (data: Record<string, unknown> = {}) =>
  prisma.run.create({ data: { userId, goal: 'g', status: 'running', trigger: 'external', startedAt: new Date(), sessionId: randomUUID(), ...data } as never });
const stop = (id: string) => app.inject({ method: 'POST', url: `/api/runs/${id}/cancel`, headers });
const sessionCalls = (sessionId: string | null) => fabric.mock.calls.filter(([, path]) => String(path).includes(sessionId!)).map(([method]) => method);

describe('Stop on a run an outside assistant drives', () => {
  it('cancels it at once and ends its session, with no call from the assistant', async () => {
    const run = await newRun();
    const res = await stop(run.id);
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ status: 'cancelled', stopReason: 'cancelled', error: 'Stopped by the user' });
    const row = await prisma.run.findUniqueOrThrow({ where: { id: run.id } });
    expect(row.finishedAt).not.toBeNull();
    expect(row.cancelRequestedAt).not.toBeNull();
    expect(sessionCalls(run.sessionId)).toEqual(['DELETE']);
  });

  it('ends a run already stuck with Stop requested, and keeps the time of the first press', async () => {
    const first = new Date(Date.now() - 20 * 60_000);
    const run = await newRun({ cancelRequested: true, cancelRequestedAt: first });
    expect((await stop(run.id)).json().data.status).toBe('cancelled');
    expect((await prisma.run.findUniqueOrThrow({ where: { id: run.id } })).cancelRequestedAt).toEqual(first);
    expect(sessionCalls(run.sessionId)).toEqual(['DELETE']);
  });

  it("tells the assistant's next call that the user stopped it, and sends no action", async () => {
    const run = await newRun();
    await stop(run.id);
    fabric.mockClear();
    const res = await app.inject({ method: 'POST', url: `/api/browser/sessions/${run.id}/actions`, headers, payload: { action: { type: 'screenshot' } } });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('SESSION_CANCELLED');
    expect(sessionCalls(run.sessionId)).toEqual([]);
  });

  it("only flags a running run of the console's own runner: its worker ends it", async () => {
    const run = await newRun({ trigger: 'manual' });
    expect((await stop(run.id)).json().data).toMatchObject({ status: 'running', cancelRequested: true });
    expect(sessionCalls(run.sessionId)).toEqual([]);
  });
});
