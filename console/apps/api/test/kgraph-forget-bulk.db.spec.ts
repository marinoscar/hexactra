// #1283 against a real database: Forget selected / Forget all (`POST /api/kgraph/procedures/forget`). The same retire path as the single
// Forget: every usable version retires and is kept; only the caller's procedures are touched; site facts are kept; kgraph:write; 409 KGRAPH_OFF.
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { PERMISSIONS_KEY } from '@marinoscar/platform-api/identity';
import { procedureVersionSchema } from '@marinoscar/hexactra-kgraph';

import { KgraphController } from '../src/kgraph/kgraph.controller';
import { PrismaProcedureStore } from '../src/kgraph/prisma-procedure-store';
import { createApp } from '../src/main';
import { PrismaService } from '../src/prisma/prisma.service';

let app: NestFastifyApplication;
let prisma: PrismaService;
const stamp = `${Date.now()}`;
const workerMode = process.env.JOBS_WORKER_MODE;
const at = new Date('2026-06-01T00:00:00.000Z').toISOString();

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

type Session = { token: string; userId: string };
async function login(name: string, role: 'contributor' | 'viewer' | 'admin' = 'contributor'): Promise<Session> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `kgforget-${name}-${stamp}@example.test`, role } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { token, userId: me.json<{ data: { id: string } }>().data.id };
}
async function forget(s: Session, procedureIds: unknown) {
  const res = await app.inject({ method: 'POST', url: '/api/kgraph/procedures/forget', headers: { authorization: `Bearer ${s.token}` }, payload: { procedureIds } as object });
  const body = res.json<{ data?: { procedures: number; retired: number }; code?: string; error?: { code?: string } }>();
  return { statusCode: res.statusCode, data: body.data, code: body.code ?? body.error?.code };
}

describe('Forget selected / Forget all (#1283)', () => {
  let admin: Session;
  let owner: Session;
  let other: Session;
  let viewer: Session;
  const ids = { a: `kgp-fa-${stamp}`, b: `kgp-fb-${stamp}`, c: `kgp-fc-${stamp}`, theirs: `kgp-fo-${stamp}` };

  async function seed(s: Session, pid: string, name: string): Promise<string[]> {
    const taskId = (await prisma.forUser({ userId: s.userId }).task.create({ data: { userId: s.userId, name, goal: name } })).id;
    const store = app.get(PrismaProcedureStore);
    await store.putProcedure({ id: pid, owner: s.userId, task: taskId, name, activeVersion: null, createdAt: at, updatedAt: at });
    const versions: string[] = [];
    for (const [n, state] of [[1, 'retired'], [2, 'active']] as const) {
      const id = `kgv-${pid}-${n}`;
      versions.push(id);
      await store.putVersion(s.userId, procedureVersionSchema.parse({ id, procedure: pid, number: n, state, changeClass: n === 1 ? 'initial' : 'structural', sourceRun: null, parent: n === 1 ? null : versions[0], createdAt: at, entry: 's1', sites: [], accounts: [], secretRefs: [], parameters: [], outputs: [], screens: [], elements: [], steps: [{ id: 's1', kind: 'call', label: 'Open', tool: 'navigate', args: { url: { kind: 'literal', value: 'https://shop.example.test/' } } }], edges: [] }));
    }
    await store.putProcedure({ id: pid, owner: s.userId, task: taskId, name, activeVersion: versions[1]!, createdAt: at, updatedAt: at });
    return versions;
  }
  const state = async (s: Session, versionId: string) => (await app.get(PrismaProcedureStore).getVersion(s.userId, versionId))?.state;

  beforeAll(async () => {
    admin = await login('admin', 'admin');
    owner = await login('owner');
    other = await login('other');
    viewer = await login('viewer', 'viewer');
    await app.inject({ method: 'PATCH', url: '/api/system-settings', headers: { authorization: `Bearer ${admin.token}` }, payload: { kgraph: { enabled: true } } });
    for (const s of [owner, other]) await app.inject({ method: 'PATCH', url: '/api/user-settings', headers: { authorization: `Bearer ${s.token}` }, payload: { kgraph: { enabled: true } } });
    await seed(owner, ids.a, 'Pay the bill');
    await seed(owner, ids.b, 'Download the invoice');
    await seed(owner, ids.c, 'Book the table');
    await seed(other, ids.theirs, 'Their task');
    await prisma.kgSiteFact.create({ data: { id: `kgsf-forget-${stamp}`, userId: owner.userId, site: 'shop.example.test', kind: 'navigation', text: 'Invoices are under Billing', identity: `nav-forget-${stamp}`, source: 'owner', status: 'active', createdAt: new Date() } });
  });
  afterAll(async () => {
    await app.inject({ method: 'PATCH', url: '/api/system-settings', headers: { authorization: `Bearer ${admin.token}` }, payload: { kgraph: { enabled: false } } });
  });

  it('declares kgraph:write and refuses a viewer and a malformed body', async () => {
    expect(Reflect.getMetadata(PERMISSIONS_KEY, KgraphController.prototype.forgetMany)).toEqual(['kgraph:write']);
    expect((await forget(viewer, 'all')).statusCode).toBe(403);
    for (const bad of [[], 'everything', [1], undefined]) expect((await forget(owner, bad)).statusCode).toBe(400);
  });

  it('forgets the selected procedures only; another user\'s id is skipped and theirs stays active', async () => {
    const r = await forget(owner, [ids.a, ids.b, ids.theirs, 'kgp-missing']);
    expect([r.statusCode, r.data]).toEqual([200, { procedures: 2, retired: 2 }]);
    expect(await state(owner, `kgv-${ids.a}-2`)).toBe('retired');
    expect(await state(owner, `kgv-${ids.b}-2`)).toBe('retired');
    expect(await state(owner, `kgv-${ids.c}-2`)).toBe('active');
    expect(await state(other, `kgv-${ids.theirs}-2`)).toBe('active');
    // Every version is kept for history.
    expect(await state(owner, `kgv-${ids.a}-1`)).toBe('retired');
    const audits = await prisma.auditEvent.findMany({ where: { actorUserId: owner.userId, action: 'kgraph.procedure.forgotten' } });
    expect(audits.map((a) => a.meta).sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)))).toEqual([{ procedureId: ids.a, retired: 1 }, { procedureId: ids.b, retired: 1 }]);
  });

  it("forgets all of the caller's procedures, keeps their site facts, and leaves another user's untouched", async () => {
    const r = await forget(owner, 'all');
    expect([r.statusCode, r.data]).toEqual([200, { procedures: 3, retired: 1 }]);
    expect(await state(owner, `kgv-${ids.c}-2`)).toBe('retired');
    expect(await state(other, `kgv-${ids.theirs}-2`)).toBe('active');
    expect((await prisma.kgSiteFact.findUnique({ where: { id: `kgsf-forget-${stamp}` } }))?.status).toBe('active');
    expect(await prisma.kgProcedureVersion.count({ where: { procedureId: { in: [ids.a, ids.b, ids.c] } } })).toBe(6);
  });

  it('answers 409 KGRAPH_OFF while the caller\'s switch is off', async () => {
    await app.inject({ method: 'PATCH', url: '/api/user-settings', headers: { authorization: `Bearer ${other.token}` }, payload: { kgraph: { enabled: false } } });
    const r = await forget(other, 'all');
    expect([r.statusCode, r.code]).toEqual([409, 'KGRAPH_OFF']);
    expect(await state(other, `kgv-${ids.theirs}-2`)).toBe('active');
  });
});
