// A benchmark trial runs isolated (E56.1, #1122): one owner with a connected Google account, a memory, a skill for the challenge site and
// the Knowledge Graph's everyday switch on. Their one-off run gets all of it; their benchmark trial (`trigger: benchmark`, the context the
// run starter writes) gets none: no connection tools and no connection on its snapshot, no memory block, no skill, no procedures or site
// notes, no memory proposals, and nothing captured for the Knowledge Graph. The benchmark of 2026-11-29 lost a third of its failures to it.
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { Readable } from 'node:stream';

import { AgentFilesRetentionHandler } from '../src/agent-files/agent-files-retention.jobs';
import { AgentFilesService } from '../src/agent-files/agent-files.service';
import { BenchmarkGrader } from '../src/benchmark/benchmark-grader';
import { SUITE } from '../src/benchmark/suite/registry';
import { createApp } from '../src/main';
import { fileOwnerOf } from '../src/runner/host/files-availability';
import { FabricUploads } from '../src/runner/host/files/upload-port';
import { FILE_ERROR_SENTENCES, isFileToolError } from '@marinoscar/hexactra-files-agent';
import { memoryObjects } from './support/fake-file-downloads';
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

describe('a benchmark trial sees only its own files and leaves none behind (#1159)', () => {
  type Internals = { objects?: unknown };
  let files: AgentFilesService;
  let saved: unknown;
  const objects = memoryObjects();
  let owner: { token: string; userId: string };
  let benchmarkId = '';
  beforeAll(async () => {
    files = app.get(AgentFilesService);
    saved = (files as unknown as Internals).objects;
    (files as unknown as Internals).objects = objects;
    owner = await session(`bi-files-${stamp}@example.test`, 'admin');
    benchmarkId = (await kit.prisma.benchmark.create({ data: { userId: owner.userId, name: 'Files isolation', suiteKey: SUITE.key, suiteVersion: SUITE.version, status: 'running', config: {}, appVersion: '0.0.0-test' } })).id;
  });
  afterAll(async () => {
    (files as unknown as Internals).objects = saved;
    if (benchmarkId) await kit.prisma.benchmark.delete({ where: { id: benchmarkId } }).catch(() => undefined);
  });

  const store = (o: { userId: string; trialId?: string }, name: string, text: string) => files.put(o, { source: o.trialId ? 'benchmark' : 'owner', name }, Readable.from([Buffer.from(text)]));
  async function newTrial(index: number) {
    return kit.prisma.benchmarkTrial.create({ data: { benchmarkId, challengeId: 'nav-lookup', policyRef: 'builtin:balanced', policyLabel: 'Balanced', trialIndex: index, seed: `${index}`.padStart(32, '0'), status: 'running' } });
  }
  async function run(data: Record<string, unknown>, calls: [string, Record<string, unknown>][]) {
    const row = await kit.prisma.forUser({ userId: owner.userId }).run.create({ data: { userId: owner.userId, goal: `Open https://${SITE}/ and look at the files.`, ...data } as never });
    const model = scriptedModel([[...calls, FINISH]]);
    const runner = kit.runner(model, fakeFabric());
    runner.agentFiles = files;
    await runner.advance(row.id, owner.userId, null);
    return { run: await kit.prisma.run.findFirstOrThrow({ where: { id: row.id } }), tools: model.offered[0] ?? [], outputs: model.outputs, input: model.inputs[0] ?? '' };
  }
  const trialContext = (trialId: string) => ({ trigger: 'benchmark', context: benchmarkRunContext({ benchmarkId, trialId, allowedDomains: [SITE], confirmRiskyActions: false }) });

  it('a trial cannot list, describe, read, upload or delete an owner\'s file; it sees only its own', async () => {
    const mine = await store({ userId: owner.userId }, 'owner-statement.csv', 'owner,secret,1204.50');
    const trial = await newTrial(0);
    const own = await store({ userId: owner.userId, trialId: trial.id }, 'trial-fixture.txt', 'fixture bytes');
    const r = await run(trialContext(trial.id), [
      ['files_list', { source: null, from_this_job: null }],
      ['file_info', { file: mine.handle }],
      ['file_read', { file: mine.handle, page_from: null, page_to: null, sheet: null, max_rows: null, offset: null }],
      ['file_delete', { file: mine.handle }],
      ['file_info', { file: own.handle }],
    ]);
    // The trial is offered the file tools, scoped to the trial (`fileOwnerOf`), and records them on its snapshot.
    expect(r.tools).toEqual(expect.arrayContaining(['files_list', 'file_info', 'file_read', 'file_delete']));
    expect((r.run.policySnapshot as { files?: unknown }).files).toEqual({ on: true });
    expect(fileOwnerOf({ userId: owner.userId, ...trialContext(trial.id) })).toEqual({ userId: owner.userId, trialId: trial.id });
    const [list, info, read, del, ownInfo] = r.outputs;
    expect(list).toContain(own.handle);
    expect(list).not.toContain(mine.handle);
    expect(list).not.toContain('owner-statement.csv');
    for (const out of [info, read, del]) expect(out).toContain(FILE_ERROR_SENTENCES.FILE_NOT_FOUND);
    expect(ownInfo).toContain('trial-fixture.txt');
    expect(r.input).not.toContain('owner-statement.csv');
    // The owner's file is untouched.
    expect((await files.get({ userId: owner.userId }, mine.handle)).state).toBe('ready');
    // Upload: the trial's upload port reaches only the trial's scope, so an owner's handle is refused before anything is sent.
    const uploads = new FabricUploads({ session: { hasSession: () => true, id: async () => 'session-1', actFabric: async () => ({}) } as never, fabric: { request: jest.fn() } as never, files, owner: fileOwnerOf({ userId: owner.userId, ...trialContext(trial.id) }), runId: r.run.id, chatId: null, log: { warn: () => undefined } as never });
    const refused = await uploads.stage({ files: [mine.handle] }).then(() => 'staged', (e: unknown) => (isFileToolError(e) ? e.code : String(e)));
    expect(refused).toBe('FILE_NOT_FOUND');
  });

  it('an owner\'s run, and the Files page, never see a trial\'s file', async () => {
    const trial = await newTrial(1);
    const theirs = await store({ userId: owner.userId, trialId: trial.id }, 'trial-only.txt', 'trial bytes');
    const r = await run({ trigger: 'manual' }, [
      ['files_list', { source: null, from_this_job: null }],
      ['file_info', { file: theirs.handle }],
    ]);
    expect(r.outputs[0]).not.toContain(theirs.handle);
    expect(r.outputs[1]).toContain(FILE_ERROR_SENTENCES.FILE_NOT_FOUND);
    const page = await app.inject({ method: 'GET', url: '/api/files', headers: { authorization: `Bearer ${owner.token}` } });
    expect(page.statusCode).toBe(200);
    expect(page.body).not.toContain(theirs.handle);
    expect((await app.inject({ method: 'GET', url: `/api/files/${theirs.id}`, headers: { authorization: `Bearer ${owner.token}` } })).statusCode).toBe(404);
  });

  it('after the trial ends its files are gone: rows deleted and objects removed; the retention job sweeps a finished trial a process left behind', async () => {
    const trial = await newTrial(2);
    const r = await run(trialContext(trial.id), []);
    await kit.prisma.benchmarkTrial.update({ where: { id: trial.id }, data: { runId: r.run.id } });
    const a = await store({ userId: owner.userId, trialId: trial.id }, 'a.txt', 'a');
    const b = await store({ userId: owner.userId, trialId: trial.id }, 'b.txt', 'b');
    const kept = await store({ userId: owner.userId }, 'kept.txt', 'kept');
    expect(await app.get(BenchmarkGrader).gradeTrial(trial.id)).toBe(true);
    const rows = await kit.prisma.agentFile.findMany({ where: { trialId: trial.id }, select: { state: true, storageKey: true } });
    expect(rows).toEqual([{ state: 'deleted', storageKey: null }, { state: 'deleted', storageKey: null }]);
    for (const f of [a, b]) expect([...objects.objects.keys()].some((k) => k.endsWith(f.id))).toBe(false);
    expect((await files.get({ userId: owner.userId }, kept.handle)).state).toBe('ready');

    // A trial that ended while its files could not be removed (the process died): the hourly pass deletes them.
    const crashed = await newTrial(3);
    const left = await store({ userId: owner.userId, trialId: crashed.id }, 'left.txt', 'left');
    const live = await newTrial(4);
    const running = await store({ userId: owner.userId, trialId: live.id }, 'running.txt', 'running');
    await kit.prisma.benchmarkTrial.update({ where: { id: crashed.id }, data: { status: 'graded', verdict: 'error' } });
    // The application's own job worker may run the same pass at the same time, so the rows are checked, not this call's totals.
    await app.get(AgentFilesRetentionHandler).purge('job-bi');
    expect((await kit.prisma.agentFile.findUniqueOrThrow({ where: { id: left.id } })).state).toBe('deleted');
    expect((await kit.prisma.agentFile.findUniqueOrThrow({ where: { id: running.id } })).state).toBe('ready');
    expect((await files.get({ userId: owner.userId }, kept.handle)).state).toBe('ready');
  });

  it('the opt-in "Use what this account learned" never includes files', async () => {
    const mine = await store({ userId: owner.userId }, 'learned-owner.csv', 'x');
    const trial = await newTrial(5);
    const r = await run({ trigger: 'benchmark', context: benchmarkRunContext({ benchmarkId, trialId: trial.id, allowedDomains: [SITE], confirmRiskyActions: false, useLearned: true }) }, [['files_list', { source: null, from_this_job: null }]]);
    expect(r.outputs[0]).not.toContain(mine.handle);
    expect(fileOwnerOf({ userId: owner.userId, trigger: 'benchmark', context: r.run.context })).toEqual({ userId: owner.userId, trialId: trial.id });
  });
});
