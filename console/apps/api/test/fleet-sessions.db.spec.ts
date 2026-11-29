// The owner's view of the browser sessions (#1164): which are open, which a finished run of theirs left (stale), ending one (a live run's
// only with force), and the sweep now. Against a real database with an in-memory fabric; nobody else's run is read.
import { randomUUID } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { JobsService } from '@marinoscar/platform-api/jobs';

import { createApp } from '../src/main';
import { FabricError, type FabricClient } from '../src/fabric/fabric.client';
import { FleetSessionsService } from '../src/fleet/fleet-sessions.service';
import { FleetService } from '../src/fleet/fleet.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { SUPERSEDED_GRACE_MS } from '../src/tasks/run-session-sweep.job';

let app: NestFastifyApplication;
let prisma: PrismaService;
const stamp = `${Date.now()}`;
const HOST = '11111111-1111-4111-8111-111111111111';

async function login(email: string, role: 'contributor' | 'admin') {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email, role } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { token, userId: me.json<{ data: { id: string } }>().data.id };
}

beforeAll(async () => {
  process.env.JOBS_WORKER_MODE = 'off';
  app = await createApp();
  await app.init();
  prisma = app.get(PrismaService);
});
afterAll(async () => {
  await app?.close();
});

function fabric(sessions: Record<string, unknown>[]) {
  const deleted: string[] = [];
  const request = jest.fn(async (method: string, path: string) => {
    if (method === 'GET' && path === '/v1/sessions') return { sessions };
    if (method === 'DELETE') {
      const id = decodeURIComponent(path.split('/').pop()!);
      if (!sessions.some((s) => s.id === id)) throw new FabricError('api', 'unknown session', 404, 'not_found');
      deleted.push(id);
      return undefined;
    }
    throw new Error(`unexpected fabric call ${method} ${path}`);
  });
  const hosts = jest.fn(async () => [{ id: HOST, name: 'AI-NODE', version: '1', online: true, browser_connected: true, on_demand: false, profiles: ['default'], running_profiles: ['default'], last_seen: new Date().toISOString() }]);
  const client = { request, hosts } as unknown as FabricClient;
  return { client, deleted };
}

describe('the browser sessions view (#1164)', () => {
  it('lists open sessions with host name, run status and the stale mark, reading only the caller\'s runs', async () => {
    const owner = await login(`fs-owner-${stamp}@example.test`, 'contributor');
    const other = await login(`fs-other-${stamp}@example.test`, 'contributor');
    const old = new Date(Date.now() - SUPERSEDED_GRACE_MS - 60_000).toISOString();
    const failed = await prisma.run.create({ data: { userId: owner.userId, goal: 'g', status: 'failed', sessionId: randomUUID(), finishedAt: new Date() } });
    const live = await prisma.run.create({ data: { userId: owner.userId, goal: 'g', status: 'running', sessionId: randomUUID() } });
    const theirs = await prisma.run.create({ data: { userId: other.userId, goal: 'secret goal', status: 'failed', sessionId: randomUUID(), finishedAt: new Date() } });
    const f = fabric([
      { id: failed.sessionId, host_id: HOST, profile: 'default', status: 'active', label: `run ${failed.id}`, created_at: old },
      { id: live.sessionId, host_id: HOST, profile: 'default', status: 'active', label: `run ${live.id}`, created_at: old },
      { id: theirs.sessionId, host_id: HOST, profile: 'default', status: 'active', label: `run ${theirs.id}`, created_at: old },
      { id: randomUUID(), host_id: HOST, profile: 'work', status: 'active', label: 'my CLI session', created_at: old },
      { id: randomUUID(), host_id: HOST, profile: 'default', status: 'ended', label: `run ${failed.id}`, created_at: old },
    ]);
    const service = new FleetSessionsService(f.client, new FleetService(f.client), prisma, {} as JobsService);
    const list = await service.list(owner.userId);
    expect(list).toHaveLength(4);
    const by = (id: string | null) => list.find((s) => s.id === id)!;
    expect(by(failed.sessionId)).toMatchObject({ hostName: 'AI-NODE', profile: 'default', run: 'own', runStatus: 'failed', stale: true });
    expect(by(live.sessionId)).toMatchObject({ run: 'own', runStatus: 'running', stale: false });
    expect(by(theirs.sessionId)).toMatchObject({ run: 'other', runStatus: null, stale: false });
    expect(list.find((s) => s.run === 'none')).toMatchObject({ profile: 'work', stale: false });
    expect(JSON.stringify(list)).not.toMatch(/secret goal|my CLI session|label/);
    expect(await service.list(owner.userId, { all: true })).toHaveLength(5);

    // Ending: a stale one at once; the caller's live run only with force; an unknown one is a 404.
    await service.end(owner.userId, failed.sessionId!);
    await expect(service.end(owner.userId, live.sessionId!)).rejects.toMatchObject({ response: { code: 'RUN_LIVE' } });
    await service.end(owner.userId, live.sessionId!, { force: true });
    await expect(service.end(owner.userId, randomUUID())).rejects.toMatchObject({ status: 404 });
    expect(f.deleted).toEqual([failed.sessionId, live.sessionId]);
  });

  it('lists for fleet:read (a contributor), and changes only with fleet:write', async () => {
    const contributor = await login(`fs-c-${stamp}@example.test`, 'contributor');
    const admin = await login(`fs-a-${stamp}@example.test`, 'admin');
    const call = (token: string, method: 'GET' | 'POST' | 'DELETE', url: string) => app.inject({ method, url: `/api${url}`, headers: { authorization: `Bearer ${token}` } });
    // Past the permission check: no fabric is configured in this tier, so the list is a 503 (not configured).
    const listed = await call(contributor.token, 'GET', '/fleet/sessions');
    expect([listed.statusCode, listed.body]).toEqual([503, expect.stringMatching(/fabric connection is not configured/)]);
    expect((await call(contributor.token, 'POST', '/fleet/sessions/sweep')).statusCode).toBe(403);
    expect((await call(contributor.token, 'DELETE', `/fleet/sessions/${randomUUID()}`)).statusCode).toBe(403);
    const sweep = await call(admin.token, 'POST', '/fleet/sessions/sweep');
    expect(sweep.statusCode).toBe(200);
    expect(sweep.json<{ data: { queued: boolean } }>().data).toHaveProperty('queued');
    expect((await call(admin.token, 'DELETE', '/fleet/sessions/not-a-uuid')).statusCode).toBe(400);
  });
});
