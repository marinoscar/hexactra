// The run plan on `GET /runs/:id` (E60.4, #1336): the plan of the run's memory, masked, with the server's step stamps and the progress;
// null for a run without one; never the rest of the transcript (the notes, the log).
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { createApp } from '../src/main';
import { PrismaService } from '../src/prisma/prisma.service';
import { runPlanView } from '../src/tasks/run-plan.view';

let app: NestFastifyApplication;
let token = '';
let userId = '';
const stamp = `${Date.now()}`;

beforeAll(async () => {
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `plan-view-${stamp}@example.test`, role: 'contributor' } });
  token = new URL(String(res.headers.location)).searchParams.get('token')!;
  userId = (await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } })).json<{ data: { id: string } }>().data.id;
});
afterAll(async () => {
  await app?.close();
});

const get = async (id: string) => (await app.inject({ method: 'GET', url: `/api/runs/${id}`, headers: { authorization: `Bearer ${token}` } })).json<{ data: Record<string, unknown> }>().data;

describe('GET /runs/:id plan', () => {
  it('returns the plan masked, with stamps and progress, and never the notes or the log', async () => {
    const db = app.get(PrismaService).forUser({ userId });
    const transcript = {
      log: ['secret log line'],
      notes: 'private working notes',
      plan: { version: 3, items: [{ id: 'p1', text: 'Read the profile', status: 'done', startSeq: 2, endSeq: 5 }, { id: 'p2', text: 'Email ab@example.test about it', status: 'blocked', note: 'No reply', startSeq: 6, endSeq: 6 }, { id: 'p3', text: 'Write the document', status: 'pending' }] },
    };
    const run = await db.run.create({ data: { userId, goal: 'Research it', trigger: 'manual', transcript: transcript as never } });
    const view = await get(run.id);
    expect(view.plan).toEqual({
      version: 3,
      done: 1,
      total: 3,
      items: [
        { id: 'p1', text: 'Read the profile', status: 'done', note: null, startSeq: 2, endSeq: 5 },
        { id: 'p2', text: expect.not.stringContaining('ab@example.test'), status: 'blocked', note: 'No reply', startSeq: 6, endSeq: 6 },
        { id: 'p3', text: 'Write the document', status: 'pending', note: null, startSeq: null, endSeq: null },
      ],
    });
    const body = JSON.stringify(view);
    expect(body).not.toContain('private working notes');
    expect(body).not.toContain('secret log line');
  });

  it('is null for a run without a plan', async () => {
    const db = app.get(PrismaService).forUser({ userId });
    const run = await db.run.create({ data: { userId, goal: 'Do it', trigger: 'manual' } });
    expect((await get(run.id)).plan).toBeNull();
  });

  it('ignores a stored shape that is not a plan', () => {
    expect(runPlanView(null)).toBeNull();
    expect(runPlanView({ plan: { items: [{ id: 'p1', text: 'x', status: 'weird' }] } })).toBeNull();
    expect(runPlanView({ plan: { items: [] } })).toBeNull();
  });
});
