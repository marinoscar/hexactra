// A call's cost is computed by the console and counts against the run's budget (E64.25, #1581; epic E64 #1503), against a real database
// with the fake call engine reporting usage WITH NO PRICE, as the LiveKit worker does:
//   - the console prices the seconds from the providers' per-minute prices, on the call, the run and the run's budget;
//   - with no price configured the call's and the run's cost are unknown (`costKnown: false`), never $0 known;
//   - a run's cost budget smaller than the call's cost ends the call (`limit_reached`: the worker closes politely) and stops the run.
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { createApp } from '../src/main';
import { balancedSpec } from '../src/policies/builtin-policies';
import type { AgentPolicySpec } from '../src/policies/agent-policy.schema';
import type { RunPolicySnapshot } from '../src/policies/policy-snapshot';
import type { CallEvent } from '../src/voice/voice.events';
import { connectionKit, fakeFabric, scriptedModel, type Call, type Kit } from './support/connection-run-kit';
import { fakeVoiceDeps, type FakeVoice } from './support/fake-voice-deps';

let app: NestFastifyApplication;
let kit: Kit;
const stamp = `${Date.now()}`;
const FINISH: Call = ['finish', { success: true, result: 'Done.' }];
const at = () => new Date().toISOString();
const GOAL = 'Call the store at (555) 555-0142 and ask whether my order is ready.';
const CALL: Call = ['phone_call', { to: '(555) 555-0142', goal: 'Ask whether the order is ready for pickup today.', facts: [], language: null }];

beforeAll(async () => {
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  kit = connectionKit(app);
});
afterAll(async () => {
  await kit?.cleanup();
  await app?.close();
});

async function owner(name: string) {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `rvc-${name}-${stamp}@example.test`, role: 'contributor' } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return me.json<{ data: { id: string } }>().data.id;
}

/** Balanced with these budget values (every other limit unlimited) and the phone on, as a first advance would store it. */
function snapshotWith(budget: Partial<AgentPolicySpec['budget']>): RunPolicySnapshot {
  const spec = balancedSpec();
  spec.budget = { ...spec.budget, maxActions: null, maxModelCalls: null, maxActiveMinutes: null, maxInputTokens: null, maxOutputTokens: null, maxCostUsd: null, ...budget };
  return { schemaVersion: 1, ref: 'builtin:balanced', name: 'Balanced', version: 1, builtin: true, source: 'system_default', spec, tiers: null, takenAt: new Date().toISOString(), voice: { on: true } } as RunPolicySnapshot;
}

async function advance(userId: string, voice: FakeVoice, calls: Call[][], budget?: Partial<AgentPolicySpec['budget']>) {
  const db = kit.prisma.forUser({ userId });
  const run = await db.run.create({
    data: { userId, goal: GOAL, trigger: 'manual', ...(budget ? { policyRef: 'builtin:balanced', policyVersion: 1, policySource: 'system_default', policySnapshot: snapshotWith(budget) as never } : {}) },
  });
  const runner = kit.runner(scriptedModel(calls), fakeFabric());
  runner.voice = voice.deps;
  const outcome = await runner.advance(run.id, userId, null);
  const row = await kit.prisma.run.findFirstOrThrow({ where: { id: run.id } });
  const call = await kit.prisma.runCall.findFirstOrThrow({ where: { runId: run.id } });
  return { run: row, call, outcome };
}

const answered: CallEvent[] = [
  { type: 'status', status: 'dialing', at: at() },
  { type: 'status', status: 'answered', at: at() },
  { type: 'turn', speaker: 'other', text: 'Store, how can I help you?', at: at() },
];

describe('the console prices a call (E64.25)', () => {
  it('usage reported with no price is priced from the providers\' per-minute prices, on the call and the run', async () => {
    const userId = await owner('priced');
    const voice = fakeVoiceDeps(app);
    // $0.01 + $0.05 + $0.04 a minute: $0.10 a minute.
    voice.setPrices({ telephony: 0.01, voice_model: 0.05, engine: 0.04 });
    voice.engine.script([...answered, { type: 'cost', usd: null, seconds: 60 }, { type: 'cost', usd: null, seconds: 120 }, { type: 'ended', outcome: 'completed', at: at() }], 'drop');
    const r = await advance(userId, voice, [[CALL], [FINISH]]);
    expect(r.outcome).toBe('succeeded');
    expect(Number(r.call.costUsd)).toBeCloseTo(0.2, 6);
    expect(r.call.costKnown).toBe(true);
    // The scripted model's calls are unpriced too, so only the call's part is pinned here.
    expect(Number(r.run.costUsd)).toBeGreaterThanOrEqual(0.2);
  });

  it('with no price configured the cost is unknown (costKnown false), never $0 known; the priced parts are a lower bound', async () => {
    const userId = await owner('unpriced');
    const voice = fakeVoiceDeps(app);
    voice.engine.script([...answered, { type: 'cost', usd: null, seconds: 90 }, { type: 'ended', outcome: 'completed', at: at() }], 'drop');
    const r = await advance(userId, voice, [[CALL], [FINISH]]);
    expect(Number(r.call.costUsd)).toBe(0);
    expect(r.call.costKnown).toBe(false);
    expect(r.run.costKnown).toBe(false);

    const partial = fakeVoiceDeps(app);
    partial.setPrices({ telephony: 0.01, voice_model: 0.05 });
    partial.engine.script([...answered, { type: 'cost', usd: null, seconds: 60 }, { type: 'ended', outcome: 'completed', at: at() }], 'drop');
    const p = await advance(await owner('partial'), partial, [[CALL], [FINISH]]);
    expect(Number(p.call.costUsd)).toBeCloseTo(0.06, 6);
    expect(p.call.costKnown).toBe(false);
    expect(p.run.costKnown).toBe(false);
  });

  it('a run cost budget smaller than the call\'s cost ends the call (limit_reached) and stops the run', async () => {
    const userId = await owner('budget');
    const voice = fakeVoiceDeps(app);
    voice.setPrices({ telephony: 0.01, voice_model: 0.05, engine: 0.04 });
    // $0.05 after 30 s, $0.15 after 90 s: over a $0.10 budget. The line stays open until the console hangs up.
    voice.engine.script([...answered, { type: 'cost', usd: null, seconds: 30 }, { type: 'cost', usd: null, seconds: 90 }, { type: 'turn', speaker: 'other', text: 'Anything else?', at: at() }], 'open');
    const r = await advance(userId, voice, [[CALL], [['finish', { success: false, result: 'The cost budget ended the call.' }]]], { maxCostUsd: 0.1 });
    expect(voice.engine.calls[0]!.hungUp).toBe('limit_reached');
    expect(r.call.status).toBe('ended');
    expect(Number(r.call.costUsd)).toBeCloseTo(0.15, 6);
    expect(r.run).toMatchObject({ status: 'failed', stopReason: 'budget_cost' });
  });
});
