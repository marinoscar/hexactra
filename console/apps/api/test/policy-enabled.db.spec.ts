// Turning an agent policy off (#1453) against a real, migrated and seeded
// database: the switch per user and policy, the default that stays on, the
// filtered list, and what does not change (spec, version, export, a task or
// a run that names a policy that is off).
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { createApp } from '../src/main';
import { balancedSpec } from '../src/policies/builtin-policies';
import { PolicyResolver } from '../src/policies/policy.resolver';
import { PrismaService } from '../src/prisma/prisma.service';

let app: NestFastifyApplication;
const stamp = `${Date.now()}`;

async function login(email: string, role: 'contributor' | 'viewer' = 'contributor'): Promise<{ token: string; userId: string }> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email, role } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { token, userId: me.json<{ data: { id: string } }>().data.id };
}
const as = (token: string) => ({ authorization: `Bearer ${token}` });
const data = <T,>(res: { json: <U>() => U }): T => res.json<{ data: T }>().data;
const errCode = (res: { json: <U>() => U }): string => res.json<{ error?: { code?: string }; code?: string }>().error?.code ?? res.json<{ code?: string }>().code ?? '';

interface Policy {
  id: string;
  name: string;
  version: number;
  isDefault: boolean;
  enabled: boolean;
  spec: unknown;
}

const list = async (token: string, query = ''): Promise<Policy[]> => data<Policy[]>(await app.inject({ method: 'GET', url: `/api/agent-policies${query}`, headers: as(token) }));
const setEnabled = (token: string, ref: string, enabled: boolean) => app.inject({ method: 'PUT', url: `/api/agent-policies/${encodeURIComponent(ref)}/enabled`, headers: as(token), payload: { enabled } });
const setDefault = (token: string, policyId: string | null) => app.inject({ method: 'PUT', url: '/api/agent-policies/default', headers: as(token), payload: { policyId } });

beforeAll(async () => {
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
});
afterAll(async () => {
  await app?.close();
});

describe('turning an agent policy off (#1453)', () => {
  it('turns a built-in and an own policy off and on, lists them with enabled, and filters with enabled=true', async () => {
    const alice = await login(`pol-off-${stamp}@example.test`);
    expect((await list(alice.token)).every((p) => p.enabled)).toBe(true);
    const own = data<Policy>(await app.inject({ method: 'POST', url: '/api/agent-policies', headers: as(alice.token), payload: { name: 'Mine', spec: balancedSpec() } }));
    expect(own.enabled).toBe(true);

    const off = await setEnabled(alice.token, 'builtin:economy', false);
    expect(off.statusCode).toBe(200);
    expect(data<Policy>(off)).toMatchObject({ id: 'builtin:economy', enabled: false });
    expect(data<Policy>(await setEnabled(alice.token, own.id, false))).toMatchObject({ id: own.id, enabled: false, version: own.version });

    const all = await list(alice.token);
    expect(all.filter((p) => !p.enabled).map((p) => p.id).sort()).toEqual(['builtin:economy', own.id].sort());
    expect((await list(alice.token, '?enabled=true')).map((p) => p.id)).toEqual(['builtin:balanced', 'builtin:thorough', 'builtin:unlimited']);
    expect((await list(alice.token, '?enabled=false')).map((p) => p.id).sort()).toEqual(['builtin:economy', own.id].sort());
    expect(data<Policy>(await app.inject({ method: 'GET', url: `/api/agent-policies/${own.id}`, headers: as(alice.token) }))).toMatchObject({ enabled: false });

    // Another user is unaffected.
    const bob = await login(`pol-off-bob-${stamp}@example.test`);
    expect((await list(bob.token)).every((p) => p.enabled)).toBe(true);

    // Turning off twice is idempotent; on again removes the row.
    expect((await setEnabled(alice.token, 'builtin:economy', false)).statusCode).toBe(200);
    expect(data<Policy>(await setEnabled(alice.token, 'builtin:economy', true))).toMatchObject({ enabled: true });
    expect(data<Policy>(await setEnabled(alice.token, own.id, true))).toMatchObject({ enabled: true });
    expect(await app.get(PrismaService).agentPolicyPref.count({ where: { userId: alice.userId } })).toBe(0);

    // Every change is audited once.
    const audits = await app.get(PrismaService).auditEvent.findMany({ where: { actorUserId: alice.userId, action: 'policy.enabled_changed' }, orderBy: { createdAt: 'asc' } });
    expect(audits.map((a) => a.meta)).toEqual([
      { policyRef: 'builtin:economy', enabled: false },
      { policyRef: own.id, enabled: false },
      { policyRef: 'builtin:economy', enabled: true },
      { policyRef: own.id, enabled: true },
    ]);
  });

  it('refuses to turn the default off (Balanced while none is chosen) with 409 POLICY_IS_DEFAULT', async () => {
    const alice = await login(`pol-off-default-${stamp}@example.test`);
    const balanced = await setEnabled(alice.token, 'builtin:balanced', false);
    expect(balanced.statusCode).toBe(409);
    expect(errCode(balanced)).toBe('POLICY_IS_DEFAULT');

    expect((await setDefault(alice.token, 'builtin:thorough')).statusCode).toBe(200);
    expect(errCode(await setEnabled(alice.token, 'builtin:thorough', false))).toBe('POLICY_IS_DEFAULT');
    // Balanced is no longer the default: it can go off now.
    expect(data<Policy>(await setEnabled(alice.token, 'builtin:balanced', false))).toMatchObject({ enabled: false });

    // Choosing a policy that is off as the default turns it back on, so one policy is always on.
    expect((await setEnabled(alice.token, 'builtin:economy', false)).statusCode).toBe(200);
    expect((await setDefault(alice.token, 'builtin:economy')).statusCode).toBe(200);
    expect((await list(alice.token)).find((p) => p.id === 'builtin:economy')).toMatchObject({ enabled: true, isDefault: true });
    // Back to no choice: Balanced is the default again, and on.
    expect((await setDefault(alice.token, null)).statusCode).toBe(200);
    expect((await list(alice.token)).find((p) => p.id === 'builtin:balanced')).toMatchObject({ enabled: true, isDefault: true });
    expect((await list(alice.token, '?enabled=true')).length).toBeGreaterThan(0);
  });

  it('answers 404 for a policy that is not the caller\'s and 403 to a read-only user', async () => {
    const alice = await login(`pol-off-own-${stamp}@example.test`);
    const bob = await login(`pol-off-own-bob-${stamp}@example.test`);
    const own = data<Policy>(await app.inject({ method: 'POST', url: '/api/agent-policies', headers: as(alice.token), payload: { name: 'Hers', spec: balancedSpec() } }));
    expect(errCode(await setEnabled(bob.token, own.id, false))).toBe('POLICY_NOT_FOUND');
    expect((await setEnabled(alice.token, 'builtin:nope', false)).statusCode).toBe(404);
    const viewer = await login(`pol-off-viewer-${stamp}@example.test`, 'viewer');
    expect((await setEnabled(viewer.token, 'builtin:economy', false)).statusCode).toBe(403);
    expect((await app.inject({ method: 'PUT', url: '/api/agent-policies/builtin:economy/enabled', headers: as(alice.token), payload: {} })).statusCode).toBe(400);
  });

  it('changes nothing else: spec, version and export stay the same, and a task naming an off policy keeps it and runs under it', async () => {
    const alice = await login(`pol-off-keep-${stamp}@example.test`);
    const own = data<Policy>(await app.inject({ method: 'POST', url: '/api/agent-policies', headers: as(alice.token), payload: { name: 'Kept', spec: balancedSpec() } }));
    const task = data<{ id: string; policyId: string }>(await app.inject({ method: 'POST', url: '/api/tasks', headers: as(alice.token), payload: { name: 'Uses it', goal: 'g', policyId: own.id } }));
    const exportBefore = (await app.inject({ method: 'GET', url: '/api/agent-policies/export?ids=all', headers: as(alice.token) })).json<{ policies: unknown[] }>().policies;

    expect((await setEnabled(alice.token, own.id, false)).statusCode).toBe(200);
    expect((await setEnabled(alice.token, 'builtin:thorough', false)).statusCode).toBe(200);

    const after = data<Policy>(await app.inject({ method: 'GET', url: `/api/agent-policies/${own.id}`, headers: as(alice.token) }));
    expect(after).toMatchObject({ version: own.version, spec: own.spec, name: own.name });
    const exportAfter = (await app.inject({ method: 'GET', url: '/api/agent-policies/export?ids=all', headers: as(alice.token) })).json<{ policies: unknown[] }>().policies;
    expect(exportAfter).toEqual(exportBefore);
    expect(JSON.stringify(exportAfter)).not.toMatch(/enabled/);

    // The task keeps it; a run resolves it; naming an off policy is still accepted.
    expect(data<{ policyId: string }>(await app.inject({ method: 'GET', url: `/api/tasks/${task.id}`, headers: as(alice.token) })).policyId).toBe(own.id);
    expect(await app.get(PolicyResolver).forRun({ userId: alice.userId, taskId: task.id })).toMatchObject({ source: 'task', policy: { id: own.id } });
    expect((await app.inject({ method: 'POST', url: '/api/tasks', headers: as(alice.token), payload: { name: 'Names it', goal: 'g', policyId: 'builtin:thorough' } })).statusCode).toBe(201);

    // Deleting the policy deletes its row (after moving the task off it).
    expect((await app.inject({ method: 'DELETE', url: `/api/agent-policies/${own.id}?reassignTo=builtin:balanced`, headers: as(alice.token) })).statusCode).toBe(204);
    expect(await app.get(PrismaService).agentPolicyPref.findMany({ where: { userId: alice.userId }, select: { policyRef: true } })).toEqual([{ policyRef: 'builtin:thorough' }]);
  });
});
