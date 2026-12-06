// Decision model usage (E62.5, #1400) against a real, migrated database: the OpenAI Decisions adapter (its `OutboundHttp` replaced by the
// recorded fake, its key resolver by a stub holding a planted key) counts each call in `dm_usage_daily` and, in a run, `dm_run_usage`;
// a run sums its calls, tokens and estimated cost; the rows go with the run and with the user; and the planted key is in no row.
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { CONFORMANCE_QUESTIONS } from '@marinoscar/hexactra-agent/testing';

import { DecisionUsage } from '../src/decision-model/decision-usage.service';
import { OpenAIDecisionsAdapter } from '../src/decision-model/openai-decisions.adapter';
import { createApp } from '../src/main';
import { PrismaService } from '../src/prisma/prisma.service';
import { errorBody, FakeOpenAIDecisions, RECORDED } from './helpers/fake-openai-decisions';

const KEY = 'sk-planted-usage-key-fedcba9876543210';
const stamp = `${Date.now()}`;

let app: NestFastifyApplication;
let prisma: PrismaService;
let usage: DecisionUsage;

const workerMode = process.env.JOBS_WORKER_MODE;
beforeAll(async () => {
  process.env.JOBS_WORKER_MODE = 'off';
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  if (workerMode === undefined) delete process.env.JOBS_WORKER_MODE;
  else process.env.JOBS_WORKER_MODE = workerMode;
  prisma = app.get(PrismaService);
  usage = new DecisionUsage(prisma);
});
afterAll(async () => {
  await app?.close();
});

let users = 0;
async function login(): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `dmu-${++users}-${stamp}@example.test`, role: 'contributor' } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return me.json<{ data: { id: string } }>().data.id;
}

function adapter(http: FakeOpenAIDecisions): OpenAIDecisionsAdapter {
  const a = new OpenAIDecisionsAdapter(http, usage);
  a.keys = { resolveForSystem: async () => ({ apiKey: KEY, keySource: 'org' as const, tier: 'org' as const }) };
  return a;
}

const signal = () => new AbortController().signal;
const TOKENS = (RECORDED.response.usage as { input_tokens: number }).input_tokens;

describe('decision model usage (E62.5, #1400)', () => {
  it('counts each call per day and per run; a run sums its calls, failures, tokens and estimated cost', async () => {
    const userId = await login();
    const run = await prisma.run.create({ data: { userId, goal: 'Open the billing page', trigger: 'api', status: 'running' } });
    const http = new FakeOpenAIDecisions(KEY);
    http.stub({ status: 200, body: RECORDED.response }).stub({ status: 200, body: RECORDED.response }).stub({ status: 429, body: errorBody('rate_limit_exceeded') });
    const a = adapter(http);
    for (let i = 0; i < 3; i++) await a.call({ userId, orgId: null, runId: run.id }, RECORDED.request.input, CONFORMANCE_QUESTIONS, signal());
    // A call outside a run counts in the day only.
    http.stub({ status: 200, body: RECORDED.response });
    await a.call({ userId, orgId: null }, RECORDED.request.input, CONFORMANCE_QUESTIONS, signal());

    const totals = await usage.runTotals(userId, run.id);
    expect(totals).toMatchObject({ calls: 3, failures: 1, inputTokens: 2 * TOKENS });
    expect(totals.estimatedCostUsd).toBeCloseTo((2 * TOKENS * 0.1) / 1e6, 10);

    const daily = await prisma.dmUsageDaily.findMany({ where: { userId } });
    expect(daily).toHaveLength(1);
    expect(daily[0]).toMatchObject({ backend: 'openai', modelVersion: 'gpt-6-luna', calls: 4, failures: 1, inputTokens: BigInt(3 * TOKENS) });
    expect(Number(daily[0]!.estimatedCostUsd)).toBeCloseTo((3 * TOKENS * 0.1) / 1e6, 10);

    const rows = JSON.stringify([daily, await prisma.dmRunUsage.findMany({ where: { userId } })], (_k, v) => (typeof v === 'bigint' ? String(v) : v));
    expect(rows).not.toContain(KEY);

    const report = await usage.totals(new Date(), 1);
    expect(report.find((r) => r.backend === 'openai' && r.modelVersion === 'gpt-6-luna')!.calls).toBeGreaterThanOrEqual(4);
    expect(JSON.stringify(report)).not.toContain(userId);
  });

  it('a run with no decision-model call sums to zero, and its rows go with the run; the daily rows go with the user', async () => {
    const userId = await login();
    const run = await prisma.run.create({ data: { userId, goal: 'g', trigger: 'api', status: 'running' } });
    expect(await usage.runTotals(userId, run.id)).toEqual({ calls: 0, failures: 0, inputTokens: 0, estimatedCostUsd: 0 });
    await usage.record({ userId, runId: run.id, backend: 'openai', modelVersion: 'gpt-6-luna', failed: false, inputTokens: 100, estimatedCostUsd: 0.00001 });
    expect(await prisma.dmRunUsage.count({ where: { runId: run.id } })).toBe(1);
    await prisma.run.delete({ where: { id: run.id } });
    expect(await prisma.dmRunUsage.count({ where: { runId: run.id } })).toBe(0);
    expect(await prisma.dmUsageDaily.count({ where: { userId } })).toBe(1);
    await prisma.user.delete({ where: { id: userId } });
    expect(await prisma.dmUsageDaily.count({ where: { userId } })).toBe(0);
  });

  it('a failure to count is swallowed: recording never throws into a run', async () => {
    await expect(usage.record({ userId: '00000000-0000-4000-8000-0000000000ff', runId: '00000000-0000-4000-8000-0000000000fe', backend: 'openai', modelVersion: 'gpt-6-luna', failed: false, inputTokens: 1, estimatedCostUsd: 0 })).resolves.toBeUndefined();
  });
});
