// E62.8 (#1403) and E62.16 (#1452) against a real database: a policy's agent mode (per user) and a run's override, resolved once into the
// run's policy snapshot.
//  - `GET|PUT /api/agent-policies/{id}/decision-model`: any policy the user can use, built-ins included; another user's policy is a 404;
//    refused (409 DECISION_MODEL_OFF) while the administrator's or the user's switch is off; "Use my default" follows the user's default;
//    every change audited; the policy's spec, version and export never change; deleting a policy deletes its setting.
//  - `GET|PUT /api/tasks/{id}/decision-model`: the task's Safe to run twice flag and what its next run takes (from its policy); no agent
//    mode of its own (`agentMode` is a 400).
//  - `agentMode` on `POST /api/runs` and `POST /api/tasks/{id}/runs`: refused (400 AGENT_MODE_UNAVAILABLE, nothing written) while a switch is
//    off; recorded in `dm_runs` with the run.
//  - The snapshot: `decisionModel` only when the mode is not Standard, the source recorded in `dm_runs`; a benchmark trial stays Standard.
//  - A mode widens nothing: the snapshots of one task's runs in the three modes differ only by `decisionModel`.
//  - Standard binds no decision port: a Standard run's real snapshot never calls the factory.
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { DecisionKeyStatusService } from '../src/decision-model/decision-key-status';
import { POLICY_AGENT_MODE_CHANGED_AUDIT_ACTION } from '../src/decision-model/policy-agent-mode.service';
import { TASK_AGENT_MODE_CHANGED_AUDIT_ACTION } from '../src/decision-model/task-agent-mode.service';
import { createApp } from '../src/main';
import type { RunPolicySnapshot } from '../src/policies/policy-snapshot';
import { PrismaService } from '../src/prisma/prisma.service';
import { GoalRunnerService } from '../src/runner/goal-runner.service';
import { decisionPortFor } from '../src/runner/host/decision-port';
import { benchmarkRunContext } from '../src/runner/host/run-limits';

let app: NestFastifyApplication;
let prisma: PrismaService;
let runner: GoalRunnerService;
const stamp = `${Date.now()}`;
const workerMode = process.env.JOBS_WORKER_MODE;

beforeAll(async () => {
  process.env.JOBS_WORKER_MODE = 'off';
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  if (workerMode === undefined) delete process.env.JOBS_WORKER_MODE;
  else process.env.JOBS_WORKER_MODE = workerMode;
  prisma = app.get(PrismaService);
  runner = app.get(GoalRunnerService, { strict: false });
  // The backend has a key (the organisation's, as the AI settings would say): never a real one, never read.
  app.get(DecisionKeyStatusService, { strict: false }).source = { sourceForSystem: async () => 'org' } as never;
});
afterAll(async () => {
  if (app) await adminSwitch(false);
  await app?.close();
});

type Session = { token: string; userId: string };
async function login(name: string, role: 'contributor' | 'admin' = 'contributor'): Promise<Session> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `am-${name}-${stamp}@example.test`, role } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { token, userId: me.json<{ data: { id: string } }>().data.id };
}
type Res<T> = { statusCode: number; data: T; code?: string; body: string };
async function call<T = Record<string, unknown>>(s: Session, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown): Promise<Res<T>> {
  const res = await app.inject({ method, url: `/api${url}`, headers: { authorization: `Bearer ${s.token}` }, ...(payload === undefined ? {} : { payload: payload as object }) });
  const body = res.body ? res.json<{ data?: T; code?: string; error?: { code?: string } }>() : undefined;
  return { statusCode: res.statusCode, data: body?.data as T, code: body?.code ?? body?.error?.code, body: res.body };
}

let admin: Session;
async function adminSwitch(enabled: boolean) {
  admin ??= await login('admin', 'admin');
  const r = await call(admin, 'PUT', '/admin/decision-model', { enabled });
  expect(r.statusCode).toBe(200);
}
async function userSwitch(s: Session, enabled: boolean, defaultMode?: 'standard' | 'decision_model' | 'compare') {
  const r = await call(s, 'PUT', '/me/decision-model', { enabled, ...(defaultMode ? { defaultMode } : {}) });
  expect(r.statusCode).toBe(200);
}
async function policyMode(s: Session, ref: string, agentMode: 'default' | 'standard' | 'decision_model' | 'compare') {
  const r = await call(s, 'PUT', `/agent-policies/${ref}/decision-model`, { agentMode });
  expect(r.statusCode).toBe(200);
  return r;
}
async function ownPolicy(s: Session, name: string): Promise<string> {
  const r = await call<{ id: string }>(s, 'POST', '/agent-policies/builtin:balanced/duplicate', { name: `${name} ${stamp}` });
  expect(r.statusCode).toBe(201);
  return r.data.id;
}
async function task(s: Session, name: string, policyRef: string | null = null) {
  return prisma.forUser({ userId: s.userId }).task.create({ data: { userId: s.userId, name: `${name} ${stamp}`, policyRef, goal: 'Download the latest bill', allowedDomains: ['bills.example.test'], confirmRiskyActions: true } });
}
/** The run's snapshot, taken as its first advance takes it. */
async function snapshotOf(s: Session, runId: string): Promise<RunPolicySnapshot> {
  const db = prisma.forUser({ userId: s.userId });
  const run = await db.run.findFirstOrThrow({ where: { id: runId } });
  const task = run.taskId ? await db.task.findFirst({ where: { id: run.taskId }, select: { policyRef: true } }) : null;
  return runner.policySnapshot(db, { ...run, task: { policyRef: task?.policyRef ?? null } } as never, { log: [], chunks: 0 } as never, null);
}
async function dmRun(s: Session, runId: string) {
  return prisma.forUser({ userId: s.userId }).dmRun.findFirst({ where: { runId }, select: { agentMode: true, source: true, reason: true, comparisonId: true } });
}
async function runCount(s: Session) {
  return prisma.forUser({ userId: s.userId }).run.count({ where: { userId: s.userId } });
}
async function startTaskRun(s: Session, taskId: string, body: object = {}) {
  return call<{ id: string }>(s, 'POST', `/tasks/${taskId}/runs`, body);
}
async function startRun(s: Session, body: object = {}) {
  return call<{ id: string }>(s, 'POST', '/runs', { goal: 'Open https://bills.example.test/ and read the total', ...body });
}

describe('everything off (the default): nothing is offered, nothing changes', () => {
  let owner: Session;
  beforeAll(async () => {
    await adminSwitch(false);
    owner = await login('off');
  });

  it('the task and policy routes are refused and the override is refused with nothing written', async () => {
    const t = await task(owner, 'Off');
    expect(await call(owner, 'GET', `/tasks/${t.id}/decision-model`)).toMatchObject({ statusCode: 409, code: 'DECISION_MODEL_OFF' });
    expect(await call(owner, 'PUT', `/tasks/${t.id}/decision-model`, { safeToRunTwice: true })).toMatchObject({ statusCode: 409, code: 'DECISION_MODEL_OFF' });
    expect(await call(owner, 'GET', '/agent-policies/builtin:balanced/decision-model')).toMatchObject({ statusCode: 409, code: 'DECISION_MODEL_OFF' });
    expect(await call(owner, 'PUT', '/agent-policies/builtin:balanced/decision-model', { agentMode: 'decision_model' })).toMatchObject({ statusCode: 409, code: 'DECISION_MODEL_OFF' });
    const before = await runCount(owner);
    expect(await startTaskRun(owner, t.id, { agentMode: 'decision_model' })).toMatchObject({ statusCode: 400, code: 'AGENT_MODE_UNAVAILABLE' });
    expect(await startRun(owner, { agentMode: 'compare' })).toMatchObject({ statusCode: 400, code: 'AGENT_MODE_UNAVAILABLE' });
    // `standard` is refused too: the field exists only while the decision model is on for the caller.
    expect(await startRun(owner, { agentMode: 'standard' })).toMatchObject({ statusCode: 400, code: 'AGENT_MODE_UNAVAILABLE' });
    expect(await runCount(owner)).toBe(before);
    expect(await prisma.forUser({ userId: owner.userId }).dmTaskSettings.count({ where: { userId: owner.userId } })).toBe(0);
    expect(await prisma.forUser({ userId: owner.userId }).dmPolicySettings.count({ where: { userId: owner.userId } })).toBe(0);
  });

  it("a run's snapshot has no decisionModel field, no dm_runs row is written and no port is bound", async () => {
    const t = await task(owner, 'Off run');
    // A stored policy choice from when it was on is kept and unused.
    await prisma.forUser({ userId: owner.userId }).dmPolicySettings.create({ data: { policyRef: 'builtin:balanced', userId: owner.userId, agentMode: 'decision_model' } });
    const r = await startTaskRun(owner, t.id);
    expect(r.statusCode).toBe(201);
    const snap = await snapshotOf(owner, r.data.id);
    expect('decisionModel' in snap).toBe(false);
    expect(JSON.stringify(snap)).not.toContain('decisionModel');
    expect(await dmRun(owner, r.data.id)).toBeNull();
    const make = jest.fn(() => ({ ask: async () => null, label: () => 'x' }));
    expect(decisionPortFor(snap, make)).toBeNull();
    expect(make).not.toHaveBeenCalled();
  });
});

describe('the administrator on, the user off', () => {
  let owner: Session;
  beforeAll(async () => {
    await adminSwitch(true);
    owner = await login('useroff');
  });

  it('the task routes and the override are refused; runs are Standard with the reason recorded', async () => {
    const t = await task(owner, 'User off');
    expect(await call(owner, 'GET', `/tasks/${t.id}/decision-model`)).toMatchObject({ statusCode: 409, code: 'DECISION_MODEL_OFF' });
    expect(await startTaskRun(owner, t.id, { agentMode: 'decision_model' })).toMatchObject({ statusCode: 400, code: 'AGENT_MODE_UNAVAILABLE' });
    const r = await startTaskRun(owner, t.id);
    const snap = await snapshotOf(owner, r.data.id);
    expect('decisionModel' in snap).toBe(false);
    expect(await dmRun(owner, r.data.id)).toEqual({ agentMode: 'standard', source: 'forced_standard', reason: 'user_off', comparisonId: null });
  });
});

describe('both switches on', () => {
  let owner: Session;
  let other: Session;
  beforeAll(async () => {
    await adminSwitch(true);
    owner = await login('on');
    other = await login('other');
    await userSwitch(owner, true, 'standard');
  });

  it('the policy route: any policy, built-ins included, "Use my default" first, owner only, audited; the policy itself never changes', async () => {
    const mine = await ownPolicy(owner, 'Mine');
    const first = await call(owner, 'GET', '/agent-policies/builtin:economy/decision-model');
    expect(first).toMatchObject({ statusCode: 200, data: { policyId: 'builtin:economy', policyName: 'Economy', agentMode: 'default', effective: { mode: 'standard', source: 'user', reason: 'default' } } });
    const builtinBefore = await call(owner, 'GET', '/agent-policies/builtin:economy');
    const mineBefore = await call(owner, 'GET', `/agent-policies/${mine}`);
    const exportBefore = await app.inject({ method: 'GET', url: `/api/agent-policies/export?ids=${mine}`, headers: { authorization: `Bearer ${owner.token}` } });

    const on = await policyMode(owner, 'builtin:economy', 'decision_model');
    expect(on.data).toEqual({ policyId: 'builtin:economy', policyName: 'Economy', agentMode: 'decision_model', effective: { mode: 'decision_model', source: 'policy' } });
    await policyMode(owner, mine, 'compare');
    expect((await call(owner, 'GET', `/agent-policies/${mine}/decision-model`)).data).toMatchObject({ policyId: mine, agentMode: 'compare', effective: { mode: 'compare', source: 'policy' } });
    expect(await call(owner, 'PUT', `/agent-policies/${mine}/decision-model`, { agentMode: 'sometimes' })).toMatchObject({ statusCode: 400 });
    expect(await call(owner, 'PUT', `/agent-policies/${mine}/decision-model`, { agentMode: 'compare', spec: {} })).toMatchObject({ statusCode: 400 });
    expect(await call(owner, 'GET', '/agent-policies/builtin:nothing/decision-model')).toMatchObject({ statusCode: 404, code: 'POLICY_NOT_FOUND' });

    // Another user's policy is a 404 like a missing one (the other user has the switches on too), and their built-in setting is their own.
    await userSwitch(other, true);
    expect(await call(other, 'GET', `/agent-policies/${mine}/decision-model`)).toMatchObject({ statusCode: 404, code: 'POLICY_NOT_FOUND' });
    expect(await call(other, 'PUT', `/agent-policies/${mine}/decision-model`, { agentMode: 'standard' })).toMatchObject({ statusCode: 404 });
    expect((await call(other, 'GET', '/agent-policies/builtin:economy/decision-model')).data).toMatchObject({ agentMode: 'default' });

    // The policy's spec, version and export are unchanged: the setting is the user's, not the policy's.
    expect((await call(owner, 'GET', '/agent-policies/builtin:economy')).data).toEqual(builtinBefore.data);
    expect((await call(owner, 'GET', `/agent-policies/${mine}`)).data).toEqual(mineBefore.data);
    const exportAfter = await app.inject({ method: 'GET', url: `/api/agent-policies/export?ids=${mine}`, headers: { authorization: `Bearer ${owner.token}` } });
    const file = (r: { body: string }) => {
      const { exportedAt: _e, ...rest } = JSON.parse(r.body) as Record<string, unknown>;
      return rest;
    };
    expect(exportAfter.statusCode).toBe(200);
    expect(file(exportAfter)).toEqual(file(exportBefore));
    expect(exportAfter.body).not.toContain('decision');

    const audits = await prisma.auditEvent.findMany({ where: { action: POLICY_AGENT_MODE_CHANGED_AUDIT_ACTION, actorUserId: owner.userId }, orderBy: { createdAt: 'asc' }, select: { targetType: true, targetId: true, meta: true } });
    expect(audits).toEqual([
      { targetType: 'agent_policy', targetId: 'builtin:economy', meta: { policyId: 'builtin:economy', from: 'default', to: 'decision_model' } },
      { targetType: 'agent_policy', targetId: mine, meta: { policyId: mine, from: 'default', to: 'compare' } },
    ]);

    // Turning the user's switch off hides it and keeps the stored value.
    await userSwitch(owner, false);
    expect(await call(owner, 'GET', '/agent-policies/builtin:economy/decision-model')).toMatchObject({ statusCode: 409, code: 'DECISION_MODEL_OFF' });
    await userSwitch(owner, true, 'standard');
    expect((await call(owner, 'GET', '/agent-policies/builtin:economy/decision-model')).data).toMatchObject({ agentMode: 'decision_model' });

    // Deleting a policy deletes its setting.
    expect((await call(owner, 'DELETE', `/agent-policies/${mine}`)).statusCode).toBe(204);
    expect(await prisma.forUser({ userId: owner.userId }).dmPolicySettings.findFirst({ where: { policyRef: mine } })).toBeNull();
    expect(await prisma.forUser({ userId: owner.userId }).dmPolicySettings.findFirst({ where: { policyRef: 'builtin:economy' } })).not.toBeNull();
    await policyMode(owner, 'builtin:economy', 'default');
  });

  it('the task route: Safe to run twice and what the next run takes, from its policy; no agent mode of its own', async () => {
    const mine = await ownPolicy(owner, 'Task policy');
    const t = await task(owner, 'Routes');
    const first = await call(owner, 'GET', `/tasks/${t.id}/decision-model`);
    expect(first).toMatchObject({ statusCode: 200, data: { taskId: t.id, safeToRunTwice: false, policy: { id: 'builtin:balanced', name: 'Balanced' }, effective: { mode: 'standard', source: 'user', reason: 'default' } } });
    expect(Object.keys(first.data)).not.toContain('agentMode');
    // The task's agent mode is gone (E62.16): the field is refused.
    expect(await call(owner, 'PUT', `/tasks/${t.id}/decision-model`, { agentMode: 'decision_model' })).toMatchObject({ statusCode: 400 });
    await userSwitch(other, true);
    expect(await call(other, 'GET', `/tasks/${t.id}/decision-model`)).toMatchObject({ statusCode: 404, code: 'DECISION_MODEL_TASK_NOT_FOUND' });
    expect(await call(other, 'PUT', `/tasks/${t.id}/decision-model`, { safeToRunTwice: true })).toMatchObject({ statusCode: 404 });

    await policyMode(owner, 'builtin:balanced', 'decision_model');
    expect((await call(owner, 'GET', `/tasks/${t.id}/decision-model`)).data).toMatchObject({ policy: { id: 'builtin:balanced', name: 'Balanced' }, effective: { mode: 'decision_model', source: 'policy' } });
    // A task with its own policy takes that policy's setting.
    const own = await task(owner, 'Own policy', mine);
    await policyMode(owner, mine, 'compare');
    expect((await call(owner, 'GET', `/tasks/${own.id}/decision-model`)).data).toMatchObject({ policy: { id: mine }, effective: { mode: 'compare', source: 'policy' } });

    const flag = await call(owner, 'PUT', `/tasks/${t.id}/decision-model`, { safeToRunTwice: true });
    expect(flag.data).toMatchObject({ safeToRunTwice: true });
    await call(owner, 'PUT', `/tasks/${t.id}/decision-model`, { safeToRunTwice: true });
    const audits = await prisma.auditEvent.findMany({ where: { action: TASK_AGENT_MODE_CHANGED_AUDIT_ACTION, targetId: t.id }, select: { actorUserId: true, meta: true } });
    expect(audits).toEqual([{ actorUserId: owner.userId, meta: { taskId: t.id, from: { safeToRunTwice: false }, to: { safeToRunTwice: true } } }]);
    await policyMode(owner, 'builtin:balanced', 'default');
  });

  it("\"Use my default\" follows the user default; the policy's On and Off override it; the run records the source", async () => {
    const t = await task(owner, 'Resolution');
    // Compare is never a snapshot's mode (E62.12): the task's first compare run is the Standard arm of an alternate comparison.
    const cases: { userDefault: 'standard' | 'decision_model' | 'compare'; policyMode: 'default' | 'standard' | 'decision_model' | null; snapshot: object | undefined; row: object; compared?: boolean }[] = [
      { userDefault: 'standard', policyMode: null, snapshot: undefined, row: { agentMode: 'standard', source: 'user', reason: 'default' } },
      { userDefault: 'decision_model', policyMode: null, snapshot: { mode: 'decision_model', source: 'user', live: ['d1', 'd2', 'd3', 'judge'] }, row: { agentMode: 'decision_model', source: 'user', reason: 'default' } },
      { userDefault: 'compare', policyMode: 'default', snapshot: undefined, row: { agentMode: 'standard', source: 'user', reason: 'default' }, compared: true },
      { userDefault: 'decision_model', policyMode: 'standard', snapshot: undefined, row: { agentMode: 'standard', source: 'policy', reason: null } },
      { userDefault: 'standard', policyMode: 'decision_model', snapshot: { mode: 'decision_model', source: 'policy', live: ['d1', 'd2', 'd3', 'judge'] }, row: { agentMode: 'decision_model', source: 'policy', reason: null } },
    ];
    for (const c of cases) {
      await userSwitch(owner, true, c.userDefault);
      if (c.policyMode) await policyMode(owner, 'builtin:balanced', c.policyMode);
      const r = await startTaskRun(owner, t.id);
      expect(r.statusCode).toBe(201);
      const snap = await snapshotOf(owner, r.data.id);
      expect(snap.decisionModel).toEqual(c.snapshot);
      if (!c.snapshot) expect('decisionModel' in snap).toBe(false);
      expect(await dmRun(owner, r.data.id)).toEqual({ ...c.row, comparisonId: c.compared ? expect.any(String) : null });
    }
    await policyMode(owner, 'builtin:balanced', 'default');
  });

  it("the mode follows the policy the run resolved to: the task's, a run's own policy, and a run with no task", async () => {
    await userSwitch(owner, true, 'standard');
    const fast = await ownPolicy(owner, 'Fast');
    await policyMode(owner, fast, 'decision_model');
    // A task with its own policy.
    const t = await task(owner, 'Task policy run', fast);
    const r = await startTaskRun(owner, t.id);
    const snap = await snapshotOf(owner, r.data.id);
    expect(snap.ref).toBe(fast);
    expect(snap.decisionModel).toEqual({ mode: 'decision_model', source: 'policy', live: ['d1', 'd2', 'd3', 'judge'] });
    // A one-off run under the default policy (Balanced, "Use my default") follows the user default; under the run's own policy, that one's setting.
    const plain = await startRun(owner);
    expect('decisionModel' in (await snapshotOf(owner, plain.data.id))).toBe(false);
    const chosen = await startRun(owner, { policyId: fast });
    expect(chosen.statusCode).toBe(201);
    expect((await snapshotOf(owner, chosen.data.id)).decisionModel).toEqual({ mode: 'decision_model', source: 'policy', live: ['d1', 'd2', 'd3', 'judge'] });
    expect(await dmRun(owner, chosen.data.id)).toEqual({ agentMode: 'decision_model', source: 'policy', reason: null, comparisonId: null });
    // A run with no task under a Compare policy runs Standard (nothing to alternate with).
    await policyMode(owner, fast, 'compare');
    const compare = await startRun(owner, { policyId: fast });
    expect('decisionModel' in (await snapshotOf(owner, compare.data.id))).toBe(false);
    expect(await dmRun(owner, compare.data.id)).toEqual({ agentMode: 'standard', source: 'policy', reason: null, comparisonId: null });
    // A task under a Compare policy alternates, per task.
    const a = await startTaskRun(owner, t.id);
    const b = await startTaskRun(owner, t.id);
    const modes = [await snapshotOf(owner, a.data.id), await snapshotOf(owner, b.data.id)].map((x) => x.decisionModel?.mode ?? 'standard');
    expect([...modes].sort()).toEqual(['decision_model', 'standard']);
    const rows = [await dmRun(owner, a.data.id), await dmRun(owner, b.data.id)];
    expect(rows.map((x) => x!.source)).toEqual(['policy', 'policy']);
    expect(rows[0]!.comparisonId).toBe(rows[1]!.comparisonId);
  });

  it('the run override wins over the policy and the default, on both start routes, and is recorded with the run', async () => {
    await userSwitch(owner, true, 'decision_model');
    await policyMode(owner, 'builtin:balanced', 'standard');
    const t = await task(owner, 'Override');
    const r = await startTaskRun(owner, t.id, { agentMode: 'compare' });
    expect(r.statusCode).toBe(201);
    // The response is the run as before: no new field.
    expect(Object.keys(r.data)).not.toContain('agentMode');
    // Compare (E62.12) is turned into a concrete mode at the first advance: the task's first alternate run is Standard.
    expect(await dmRun(owner, r.data.id)).toEqual({ agentMode: 'compare', source: 'run', reason: null, comparisonId: null });
    expect((await snapshotOf(owner, r.data.id)).decisionModel).toBeUndefined();
    expect(await dmRun(owner, r.data.id)).toEqual({ agentMode: 'standard', source: 'run', reason: null, comparisonId: expect.any(String) });

    const s = await startRun(owner, { agentMode: 'decision_model' });
    expect(s.statusCode).toBe(201);
    expect((await snapshotOf(owner, s.data.id)).decisionModel).toEqual({ mode: 'decision_model', source: 'run', live: ['d1', 'd2', 'd3', 'judge'] });
    expect(await dmRun(owner, s.data.id)).toEqual({ agentMode: 'decision_model', source: 'run', reason: null, comparisonId: null });

    // An ad-hoc run without an override follows its policy's setting (Off), over the user's default.
    const d = await startRun(owner);
    expect('decisionModel' in (await snapshotOf(owner, d.data.id))).toBe(false);
    expect(await dmRun(owner, d.data.id)).toEqual({ agentMode: 'standard', source: 'policy', reason: null, comparisonId: null });
    expect(await startRun(owner, { agentMode: 'fast' })).toMatchObject({ statusCode: 400 });
    await policyMode(owner, 'builtin:balanced', 'default');
  });

  it('a switch turned off between the start and the first advance forces Standard (the kill switch wins)', async () => {
    const t = await task(owner, 'Kill switch');
    const r = await startTaskRun(owner, t.id, { agentMode: 'decision_model' });
    expect(r.statusCode).toBe(201);
    await adminSwitch(false);
    try {
      const snap = await snapshotOf(owner, r.data.id);
      expect('decisionModel' in snap).toBe(false);
      expect(await dmRun(owner, r.data.id)).toEqual({ agentMode: 'standard', source: 'forced_standard', reason: 'admin_off', comparisonId: null });
    } finally {
      await adminSwitch(true);
    }
  });

  it('the snapshot is resolved once: a later change of the policy setting or the switches never changes a live run', async () => {
    await userSwitch(owner, true, 'standard');
    const t = await task(owner, 'Once');
    await policyMode(owner, 'builtin:balanced', 'decision_model');
    const r = await startTaskRun(owner, t.id);
    const first = await snapshotOf(owner, r.data.id);
    await policyMode(owner, 'builtin:balanced', 'standard');
    expect(await snapshotOf(owner, r.data.id)).toEqual(first);
    expect(first.decisionModel).toEqual({ mode: 'decision_model', source: 'policy', live: ['d1', 'd2', 'd3', 'judge'] });
    await policyMode(owner, 'builtin:balanced', 'default');
  });

  it('a benchmark trial stays Standard and records nothing, whatever the user default', async () => {
    await userSwitch(owner, true, 'decision_model');
    const db = prisma.forUser({ userId: owner.userId });
    const run = await db.run.create({ data: { userId: owner.userId, goal: 'Solve the challenge', trigger: 'benchmark', context: benchmarkRunContext({ benchmarkId: 'b', trialId: 't', allowedDomains: ['bench.example.test'], confirmRiskyActions: false }) as never } });
    const snap = await snapshotOf(owner, run.id);
    expect('decisionModel' in snap).toBe(false);
    expect(await dmRun(owner, run.id)).toBeNull();
  });

  it('a mode widens nothing: the snapshots of the three modes differ only by decisionModel', async () => {
    await userSwitch(owner, true, 'standard');
    const t = await task(owner, 'Widen');
    const strip = (s: RunPolicySnapshot) => {
      const { decisionModel: _dm, takenAt: _t, ...rest } = s;
      return rest;
    };
    const columns = { policyRef: true, policySource: true, policyVersion: true, currentTier: true, recordVideo: true, profile: true, hostId: true, appLimits: true, context: true, trigger: true } as const;
    const taskBefore = await prisma.forUser({ userId: owner.userId }).task.findFirstOrThrow({ where: { id: t.id } });
    const runs: { snap: RunPolicySnapshot; row: unknown }[] = [];
    for (const agentMode of ['standard', 'decision_model', 'compare'] as const) {
      const r = await startTaskRun(owner, t.id, { agentMode });
      expect(r.statusCode).toBe(201);
      const snap = await snapshotOf(owner, r.data.id);
      const row = await prisma.forUser({ userId: owner.userId }).run.findFirstOrThrow({ where: { id: r.data.id }, select: columns });
      runs.push({ snap, row });
    }
    const [standard, dm, compare] = runs;
    expect(standard!.snap.decisionModel).toBeUndefined();
    expect(dm!.snap.decisionModel).toEqual({ mode: 'decision_model', source: 'run', live: ['d1', 'd2', 'd3', 'judge'] });
    // Compare is never a snapshot's mode (E62.12): the task's first alternate run is the Standard arm, with no decisionModel at all.
    expect(compare!.snap.decisionModel).toBeUndefined();
    // Sites, confirmation, budgets, tiers, connections, web search and files: identical.
    expect(strip(dm!.snap)).toEqual(strip(standard!.snap));
    expect(strip(compare!.snap)).toEqual(strip(standard!.snap));
    expect(dm!.snap.effectiveBudget).toEqual(standard!.snap.effectiveBudget);
    expect(dm!.snap.resolvedTiers).toEqual(standard!.snap.resolvedTiers);
    expect(dm!.row).toEqual(standard!.row);
    expect(compare!.row).toEqual(standard!.row);
    // The task's own sites and confirmation are untouched.
    const taskAfter = await prisma.forUser({ userId: owner.userId }).task.findFirstOrThrow({ where: { id: t.id } });
    expect({ allowedDomains: taskAfter.allowedDomains, confirmRiskyActions: taskAfter.confirmRiskyActions }).toEqual({ allowedDomains: ['bills.example.test'], confirmRiskyActions: true });
    expect(taskAfter).toEqual(taskBefore);
  });
});
