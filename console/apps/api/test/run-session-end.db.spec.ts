// A finished run never leaves its browser session open (#1132): an open session holds the profile, and every later run's fresh start
// then keeps the old browser ("another session is using the same profile"). On 2026-11-29 a node kept an old extension for a day so.
// Proven here against a real database with an in-memory fabric: every terminal transition ends the run's session once, a job that
// throws ends it, and the sweep ends what a dead worker left (a finished, missing or superseded run) and nothing else.
import { randomUUID } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { createApp } from '../src/main';
import { FabricError, type FabricClient } from '../src/fabric/fabric.client';
import { PrismaService } from '../src/prisma/prisma.service';
import { GoalRunHandler } from '../src/runner/goal-runner.jobs';
import { orphanedSessions, runIdOfLabel, RunSessionSweep, SUPERSEDED_GRACE_MS } from '../src/tasks/run-session-sweep.job';
import { TasksService } from '../src/tasks/tasks.service';

let app: NestFastifyApplication;
let prisma: PrismaService;
let userId: string;
const stamp = `${Date.now()}`;

beforeAll(async () => {
  process.env.JOBS_WORKER_MODE = 'off';
  app = await createApp();
  await app.init();
  prisma = app.get(PrismaService);
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `session-end-${stamp}@example.test`, role: 'contributor' } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  userId = me.json<{ data: { id: string } }>().data.id;
});
afterAll(async () => {
  await app?.close();
});

/** A fabric holding `sessions`; DELETE ends one (an unknown one is a 404, as the fabric answers). */
function fabric(sessions: { id: string; status: string; label?: string; created_at?: string }[] = []) {
  const deleted: string[] = [];
  const request = jest.fn(async (method: string, path: string) => {
    if (method === 'GET' && path === '/v1/sessions') return { sessions };
    if (method === 'DELETE' && path.startsWith('/v1/sessions/')) {
      const id = decodeURIComponent(path.slice('/v1/sessions/'.length));
      deleted.push(id);
      const s = sessions.find((x) => x.id === id);
      if (!s) throw new FabricError('api', 'unknown session', 404, 'not_found');
      s.status = 'ended';
      return undefined;
    }
    throw new Error(`unexpected fabric call ${method} ${path}`);
  });
  return { client: { request } as unknown as FabricClient, deleted };
}

async function newRun(data: Record<string, unknown> = {}) {
  return prisma.run.create({ data: { userId, goal: 'g', status: 'running', sessionId: randomUUID(), ...data } as never });
}

describe('a run ends its browser session when it ends (#1132)', () => {
  it('every terminal transition ends the session once; a live one keeps it', async () => {
    const f = fabric();
    const tasks = new TasksService(prisma, undefined, f.client);
    for (const to of ['succeeded', 'failed', 'cancelled'] as const) {
      const run = await newRun();
      await tasks.transition(userId, run.id, to, {});
      expect(f.deleted.filter((id) => id === run.sessionId)).toHaveLength(1);
    }
    const live = await newRun();
    await tasks.transition(userId, live.id, 'paused', {});
    expect(f.deleted).not.toContain(live.sessionId);
  });

  it('a caller that already ended the session is not repeated, and a run without one sends nothing', async () => {
    const f = fabric();
    const tasks = new TasksService(prisma, undefined, f.client);
    const run = await newRun();
    await tasks.transition(userId, run.id, 'succeeded', {}, { sessionEnded: true });
    const none = await newRun({ sessionId: null });
    await tasks.transition(userId, none.id, 'failed', {});
    expect(f.deleted).toEqual([]);
  });

  it('a run whose job throws (the benchmark of 2026-11-28) is failed and its session ended', async () => {
    const f = fabric();
    const run = await newRun();
    const runner = { advance: async () => { throw new Error('invalid_json_schema'); } };
    const handler = new GoalRunHandler({ register: () => undefined } as never, runner as never, prisma, {} as never, undefined, undefined, f.client);
    await expect(handler.process({ id: 'j', payload: { runId: run.id, userId }, orgId: null } as never)).rejects.toThrow('invalid_json_schema');
    expect((await prisma.run.findUniqueOrThrow({ where: { id: run.id } })).status).toBe('failed');
    expect(f.deleted).toEqual([run.sessionId]);
  });
});

describe('the session sweep (#1132)', () => {
  const old = new Date(Date.now() - SUPERSEDED_GRACE_MS - 60_000).toISOString();
  const recent = new Date(Date.now() - 2 * 60_000).toISOString();

  it('ends the sessions of finished, missing and superseded runs, and nothing else', async () => {
    const finished = await newRun({ status: 'failed', finishedAt: new Date() });
    const live = await newRun();
    const resumed = await newRun();
    const fresh = await newRun({ sessionId: null });
    const missing = randomUUID();
    const s = (id: string, label: string, created_at: string, status = 'active') => ({ id, label, created_at, status });
    const f = fabric([
      s(finished.sessionId!, `run ${finished.id}`, recent),
      s(randomUUID(), `claude: run ${missing}`, recent),
      s(live.sessionId!, `run ${live.id}`, old),
      s(randomUUID(), `run ${resumed.id}`, old), // an older session of a run that opened another
      s(randomUUID(), `run ${fresh.id}`, recent), // opened, not yet written on its run
      s(randomUUID(), 'my own session', old), // not the console's
      s(randomUUID(), `run ${finished.id}`, new Date().toISOString()), // under a minute old
      s(randomUUID(), `run ${finished.id}`, old, 'ended'),
    ]);
    const before = f.deleted.length;
    const r = await new RunSessionSweep(prisma, f.client).sweep();
    expect(r).toEqual({ open: 7, ended: 3 });
    expect(f.deleted.slice(before)).toEqual([finished.sessionId, expect.any(String), expect.any(String)]);
    const listed = (await f.client.request<{ sessions: { id: string; label: string; status: string }[] }>('GET', '/v1/sessions')).sessions;
    expect(listed.filter((x) => x.status === 'ended').map((x) => x.label).sort()).toEqual([`claude: run ${missing}`, `run ${finished.id}`, `run ${finished.id}`, `run ${resumed.id}`].sort());
  });

  it('reads the run from both label forms and ignores any other', () => {
    const id = randomUUID();
    expect(runIdOfLabel(`run ${id}`)).toBe(id);
    expect(runIdOfLabel(`codex: run ${id}`)).toBe(id);
    expect(runIdOfLabel(`rerun ${id}`)).toBeNull();
    expect(runIdOfLabel(null)).toBeNull();
    expect(orphanedSessions([{ id: 's', status: 'active', label: `run ${id}` }], new Map(), Date.now())).toEqual([]);
  });

  it('does nothing without a fabric', async () => {
    expect(await new RunSessionSweep(prisma).sweep()).toEqual({ open: 0, ended: 0 });
  });
});
