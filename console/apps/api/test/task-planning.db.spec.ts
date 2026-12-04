// The task's Planning setting (E60.2, #1334): stored and returned by the API (default `auto`), validated, exported and imported with the
// task, and a run of a task on `always` is asked for a plan before it acts; a run of a task on `auto` reads nothing about a plan.
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { PLAN_REQUIRED_LINE } from '@marinoscar/hexactra-agent';
import { createApp } from '../src/main';
import { RunStopSignal } from '../src/runner/stop-signal';
import { connectionKit, fakeFabric, scriptedModel, type Kit } from './support/connection-run-kit';

let app: NestFastifyApplication;
let kit: Kit;
const stamp = `${Date.now()}`;
const stopSignals: RunStopSignal[] = [];
let token = '';
let userId = '';

beforeAll(async () => {
  const start = RunStopSignal.start.bind(RunStopSignal);
  jest.spyOn(RunStopSignal, 'start').mockImplementation((source) => {
    const signal = start(source);
    stopSignals.push(signal);
    return signal;
  });
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  kit = connectionKit(app);
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `planning-${stamp}@example.test`, role: 'contributor' } });
  token = new URL(String(res.headers.location)).searchParams.get('token')!;
  userId = (await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } })).json<{ data: { id: string } }>().data.id;
});
afterAll(async () => {
  await kit?.cleanup();
  await Promise.all(stopSignals.map((x) => x.dispose()));
  await app?.close();
});

const api = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) => app.inject({ method, url: `/api${url}`, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload: payload as never } : {}) });
const unwrap = <T>(r: { json: () => unknown }) => (r.json() as { data: T }).data;

describe('task planning setting', () => {
  it('defaults to auto, takes always, refuses anything else, and patches', async () => {
    const plain = unwrap<{ id: string; planning: string }>(await api('POST', '/tasks', { name: `Plain ${stamp}`, goal: 'Do the errand' }));
    expect(plain.planning).toBe('auto');
    const always = unwrap<{ id: string; planning: string }>(await api('POST', '/tasks', { name: `Research ${stamp}`, goal: 'Research it', planning: 'always' }));
    expect(always.planning).toBe('always');
    expect((await api('POST', '/tasks', { name: `Bad ${stamp}`, goal: 'x', planning: 'never' })).statusCode).toBe(400);
    expect(unwrap<{ planning: string }>(await api('PATCH', `/tasks/${plain.id}`, { planning: 'always' })).planning).toBe('always');
    expect(unwrap<{ planning: string }>(await api('GET', `/tasks/${plain.id}`)).planning).toBe('always');
  });

  it('a run of a task on always is asked for a plan first, and its snapshot keeps it', async () => {
    const db = kit.prisma.forUser({ userId });
    const task = await db.task.create({ data: { userId, name: `Always ${stamp}`, goal: 'Research it', planning: 'always', confirmRiskyActions: false } });
    const run = await db.run.create({ data: { userId, goal: 'Research it', taskId: task.id, trigger: 'manual' } });
    const model = scriptedModel([[['finish', { success: false, result: 'Stopped.' }]]]);
    await kit.runner(model, fakeFabric()).advance(run.id, userId, null);
    expect(model.offered[0]).toContain('plan');
    expect(model.inputs[0]).toContain(PLAN_REQUIRED_LINE);
    const stored = await db.run.findFirst({ where: { id: run.id }, select: { policySnapshot: true } });
    expect((stored!.policySnapshot as { planning?: string }).planning).toBe('always');
  });

  it('a run of a task on auto is offered the plan tool and reads nothing about a plan', async () => {
    const db = kit.prisma.forUser({ userId });
    const task = await db.task.create({ data: { userId, name: `Auto ${stamp}`, goal: 'Do the errand', confirmRiskyActions: false } });
    const run = await db.run.create({ data: { userId, goal: 'Do the errand', taskId: task.id, trigger: 'manual' } });
    const model = scriptedModel([[['finish', { success: false, result: 'Stopped.' }]]]);
    await kit.runner(model, fakeFabric()).advance(run.id, userId, null);
    expect(model.offered[0]).toContain('plan');
    expect(model.inputs[0]).not.toContain(PLAN_REQUIRED_LINE);
    const stored = await db.run.findFirst({ where: { id: run.id }, select: { policySnapshot: true } });
    expect('planning' in (stored!.policySnapshot as object)).toBe(false);
  });
});
