// A benchmark trial runs isolated (E56.1, #1122): one owner with a connected Google account, a memory, a skill for the challenge site and
// the Knowledge Graph's everyday switch on. Their one-off run gets all of it; their benchmark trial (`trigger: benchmark`, the context the
// run starter writes) gets none: no connection tools and no connection on its snapshot, no memory block, no skill, no procedures or site
// notes, no memory proposals, and nothing captured for the Knowledge Graph. The benchmark of 2026-11-29 lost a third of its failures to it.
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { createApp } from '../src/main';
import { GoalRunnerService } from '../src/runner/goal-runner.service';
import { benchmarkReadsLearned, benchmarkRunContext } from '../src/runner/host/run-limits';
import { RunStopSignal } from '../src/runner/stop-signal';
import { connectionKit, fakeFabric, scriptedModel, type Call, type Kit } from './support/connection-run-kit';

let app: NestFastifyApplication;
let kit: Kit;
const stamp = `${Date.now()}`;
const stopSignals: RunStopSignal[] = [];
const SITE = 'bench-isolation.example.test';
const FINISH: Call = ['finish', { success: true, result: 'Done.' }];

async function session(email: string, role: 'contributor' | 'admin' = 'contributor') {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email, role } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { token, userId: me.json<{ data: { id: string } }>().data.id };
}
const patch = (token: string, url: string, payload: object) => app.inject({ method: 'PATCH', url: `/api${url}`, headers: { authorization: `Bearer ${token}` }, payload });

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
});
afterAll(async () => {
  await kit?.cleanup();
  await Promise.all(stopSignals.map((x) => x.dispose()));
  await app?.close();
});

describe('a benchmark trial runs isolated from the owner account (E56.1)', () => {
  let owner: { token: string; userId: string };
  let admin: { token: string };
  const goal = `Open https://${SITE}/ and text my landlord that the rent is paid.`;

  beforeAll(async () => {
    admin = await session(`bi-admin-${stamp}@example.test`, 'admin');
    owner = await session(`bi-owner-${stamp}@example.test`);
    await kit.connect(owner.userId, 'Work', ['mail_read', 'mail_send']);
    await kit.prisma.memory.create({ data: { userId: owner.userId, kind: 'person', label: 'My landlord', attributes: { phone: '555-010-7788' }, source: 'owner' } });
    await kit.prisma.skill.create({ data: { userId: owner.userId, name: 'Bench site', description: 'How the bench site works', body: 'Sign in first.', sites: ['example.test'] } });
    expect((await patch(admin.token, '/system-settings', { kgraph: { enabled: true, pacing: 'fast' } })).statusCode).toBeLessThan(300);
    expect((await patch(owner.token, '/user-settings', { kgraph: { enabled: true, everyday: true } })).statusCode).toBeLessThan(300);
    // An active site note for the challenge host, as earlier runs left them (the contamination of 2026-11-29).
    for (const site of [SITE, 'example.test']) {
      await kit.prisma.kgSiteFact.create({ data: { id: `kgsf-bi-${site}-${stamp}`, userId: owner.userId, site, kind: 'sign_in', text: 'Ask the owner for the password before signing in', identity: `bi-${site}-${stamp}`, source: 'owner', status: 'active', evidence: {}, createdAt: new Date() } });
    }
  });
  afterAll(async () => {
    await patch(admin.token, '/system-settings', { kgraph: { enabled: false } });
  });

  async function advance(data: Record<string, unknown>) {
    const run = await kit.prisma.forUser({ userId: owner.userId }).run.create({ data: { userId: owner.userId, goal, ...data } as never });
    const model = scriptedModel([[FINISH]]);
    const runner = kit.runner(model, fakeFabric());
    // The application's own services for what the kit leaves out: memories, skills and the Knowledge Graph, as in a real run.
    const real = app.get(GoalRunnerService) as unknown as Record<string, unknown>;
    const target = runner as unknown as Record<string, unknown>;
    for (const k of ['memoryContext', 'proposals', 'kgraph', 'kgraphAfterRun', 'kgraphStore', 'kgraphSiteFacts', 'skills', 'webSearch', 'webFetch']) target[k] = real[k];
    await runner.advance(run.id, owner.userId, null);
    const row = await kit.prisma.run.findFirstOrThrow({ where: { id: run.id } });
    return { run: row, tools: model.offered[0] ?? [], request: JSON.stringify(model.requests[0] ?? {}), input: model.inputs[0] ?? '' };
  }

  it('a one-off run of the owner gets the account: connections, memories, skills and the everyday Knowledge Graph', async () => {
    const r = await advance({ trigger: 'manual' });
    expect(r.tools).toEqual(expect.arrayContaining(['mail_search', 'mail_send', 'skill_read', 'procedures_list']));
    expect(JSON.stringify(r.run.policySnapshot)).toContain('"Work"');
    expect(r.input + r.request).toContain('My landlord');
  });

  it('a benchmark trial of the same owner gets none of it, and nothing is captured from it', async () => {
    const trial = { trigger: 'benchmark', context: benchmarkRunContext({ benchmarkId: '00000000-0000-4000-8000-000000000001', trialId: '00000000-0000-4000-8000-000000000002', allowedDomains: [SITE], confirmRiskyActions: false }) };
    const r = await advance(trial);
    expect(r.tools.length).toBeGreaterThan(0);
    for (const n of ['mail_search', 'mail_read', 'mail_send', 'skill_read', 'procedures_list', 'run_procedure', 'site_facts', 'site_fact_propose', 'propose_memory']) expect([n, r.tools.includes(n)]).toEqual([n, false]);
    const snapshot = (r.run.policySnapshot ?? {}) as { connections?: unknown; web?: unknown };
    expect(snapshot.connections).toBeUndefined();
    expect(snapshot.web).toBeUndefined();
    expect(r.input + r.request).not.toContain('My landlord');
    expect(r.input + r.request).not.toContain('Sign in first.');
    expect(r.input + r.request).not.toContain('Ask the owner for the password');
    expect(r.run.memoryIds ?? []).toEqual([]);
    expect(await kit.prisma.kgRun.count({ where: { runId: r.run.id } })).toBe(0);
  });

  it('a trial of a benchmark that reads what the account learned gets its site notes and procedures, read only, and nothing else (E56.2)', async () => {
    const trial = { trigger: 'benchmark', context: benchmarkRunContext({ benchmarkId: '00000000-0000-4000-8000-000000000003', trialId: '00000000-0000-4000-8000-000000000004', allowedDomains: [SITE], confirmRiskyActions: false, useLearned: true }) };
    expect((trial.context.benchmark as { useLearned?: boolean }).useLearned).toBe(true);
    const r = await advance(trial);
    // Read: the notes as the block and the read tool, the procedures through the everyday tools.
    expect(r.input + r.request).toContain('Ask the owner for the password');
    for (const n of ['site_facts', 'procedures_list']) expect([n, r.tools.includes(n)]).toEqual([n, true]);
    // Never the account's tools, memories or skills, and never a write.
    for (const n of ['mail_search', 'mail_send', 'skill_read', 'propose_site_fact', 'site_fact_propose', 'propose_memory']) expect([n, r.tools.includes(n)]).toEqual([n, false]);
    const snapshot = (r.run.policySnapshot ?? {}) as { connections?: unknown; web?: unknown };
    expect(snapshot.connections).toBeUndefined();
    expect(snapshot.web).toBeUndefined();
    expect(r.input + r.request).not.toContain('My landlord');
    expect(await kit.prisma.kgRun.count({ where: { runId: r.run.id } })).toBe(0);
    const facts = await kit.prisma.kgSiteFact.findMany({ where: { userId: owner.userId }, select: { lastUsedAt: true } });
    expect(facts.every((f) => f.lastUsedAt === null)).toBe(true);
  });

  it('writes no useLearned into a trial that did not ask, so an isolated benchmark carries the same context as before', () => {
    const ctx = benchmarkRunContext({ benchmarkId: 'b', trialId: 't', allowedDomains: [SITE], confirmRiskyActions: false });
    expect(ctx).toEqual({ benchmark: { benchmarkId: 'b', trialId: 't', allowedDomains: [SITE], confirmRiskyActions: false } });
    expect(benchmarkReadsLearned({ trigger: 'benchmark', context: ctx })).toBe(false);
    expect(benchmarkReadsLearned({ trigger: 'manual', context: { benchmark: { useLearned: true } } })).toBe(false);
  });
});
