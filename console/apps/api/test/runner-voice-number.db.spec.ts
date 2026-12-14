// A phone_call step never stores the full number (E64.24, #1576), against a real database with the fake telephony, voice model and call
// engine. The number the owner gave is dialled (the engine gets it in E.164), and every place a step's text leaves the server holds it masked
// (`(•••) •••-0142`): the run_steps rows (args, summary, the intent's gate target and description), the run's memory, the redial question,
// the call row, the trace export, `run_export`'s fitted trace and the spans. The unknown-outcome rule compares numbers by the call row's keyed
// hash (`callNumberHash`), so the next call to the same number still asks the owner once.
//
// The owner's own goal names the number (that is how a number is given): it is the owner's text, not a step's, and is cut out before the grep.
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { fitRunTrace } from '../src/mcp/run-export';
import { createApp } from '../src/main';
import { RunStopSignal } from '../src/runner/stop-signal';
import type { RunTrace } from '../src/tasks/run-trace.schemas';
import { callNumberHash } from '../src/voice/calls/call-number';
import type { CallEvent } from '../src/voice/voice.events';
import { installMemoryTracing, spanText } from './helpers/otel-memory';
import { connectionKit, fakeFabric, scriptedModel, type Call, type Kit } from './support/connection-run-kit';
import { fakeVoiceDeps } from './support/fake-voice-deps';

let app: NestFastifyApplication;
let kit: Kit;
const stamp = `${Date.now()}`;
const stopSignals: RunStopSignal[] = [];
const tracing = installMemoryTracing();
const FINISH: Call = ['finish', { success: true, result: 'Done.' }];
const NUMBER = '+15555550142';
const MASKED = '(•••) •••-0142';
/** The full number in any written form: its ten digits, with or without separators. */
const FULL = /555\D{0,2}555\D{0,2}0142/;
const at = () => new Date().toISOString();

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
  await tracing.uninstall();
});

async function session(name: string) {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `rvn-${name}-${stamp}@example.test`, role: 'contributor' } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { token, userId: me.json<{ data: { id: string } }>().data.id };
}

const callArgs = (to: string) => ({ to, goal: 'Ask whether the order is ready for pickup today.', facts: ['Order for Pat Doe'], language: null });

/** Everything a step's text reaches for this run, with the owner's own goal cut out. */
async function storedText(owner: { token: string }, runId: string, goal: string): Promise<{ text: string; steps: { args: unknown; summary: string }[] }> {
  const run = await kit.prisma.run.findFirstOrThrow({ where: { id: runId } });
  const steps = await kit.prisma.runStep.findMany({ where: { runId }, orderBy: { seq: 'asc' } });
  const questions = await kit.prisma.question.findMany({ where: { runId } });
  const calls = await kit.prisma.runCall.findMany({ where: { runId }, include: { turns: true } });
  const exported = await app.inject({ method: 'GET', url: `/api/runs/${runId}/export?format=json&screenshots=none`, headers: { authorization: `Bearer ${owner.token}` } });
  expect(exported.statusCode).toBe(200);
  const trace = exported.json<RunTrace>();
  const fitted = fitRunTrace(trace, 200_000);
  const { goal: _goal, ...runRow } = run;
  const raw = [JSON.stringify(runRow), JSON.stringify(steps), JSON.stringify(questions), JSON.stringify(calls), exported.body, JSON.stringify(fitted), tracing.spans().map(spanText).join('\n')].join('\n');
  const text = [goal, JSON.stringify(goal).slice(1, -1)].reduce((t, g) => t.split(g).join(''), raw);
  return { text, steps: steps.map((s) => ({ args: s.args, summary: s.summary })) };
}

describe('a phone_call step never stores the full number (E64.24)', () => {
  let owner: { token: string; userId: string };
  beforeAll(async () => {
    owner = await session('owner');
  });
  beforeEach(() => tracing.reset());

  it('a completed call: the engine dials the full number; no step, summary, memory, call row, trace export, run_export or span holds it', async () => {
    const voice = fakeVoiceDeps(app);
    const events: CallEvent[] = [
      { type: 'status', status: 'answered', at: at() },
      { type: 'turn', speaker: 'other', text: 'Yes, it is ready.', at: at() },
      { type: 'ended', outcome: 'completed', at: at() },
    ];
    voice.engine.script(events, 'drop');
    const goal = 'Call the store at (555) 555-0142 and ask whether my order is ready.';
    const run = await kit.prisma.forUser({ userId: owner.userId }).run.create({ data: { userId: owner.userId, goal, trigger: 'manual' } });
    const model = scriptedModel([[['phone_call', callArgs('(555) 555-0142')]], [FINISH]]);
    const runner = kit.runner(model, fakeFabric());
    runner.voice = voice.deps;
    expect(await runner.advance(run.id, owner.userId, null)).toBe('succeeded');
    // The call itself used the number, in memory.
    expect(voice.engine.calls.map((c) => c.brief.to)).toEqual([NUMBER]);
    const { text, steps } = await storedText(owner, run.id, goal);
    const step = steps.find((s) => (s.args as { to?: unknown } | null)?.to !== undefined)!;
    expect(step.args).toMatchObject({ to: MASKED, outcome: 'completed' });
    expect(step.summary).toBe(`called ${MASKED}: completed (0 s)`);
    expect(text).not.toMatch(FULL);
    expect(text).toContain('0142');
    // What the model read names the number masked too.
    expect(model.outputs.join('\n')).not.toMatch(FULL);
  });

  it('after an unknown outcome the next call to the same number asks the owner once (by the keyed hash); nothing stored holds the number', async () => {
    const voice = fakeVoiceDeps(app);
    // The engine loses the call: no `ended` event, so the outcome is unknown.
    voice.engine.script([{ type: 'status', status: 'answered', at: at() }], 'drop');
    const goal = 'Call 555-555-0142 and ask about my order.';
    const run = await kit.prisma.forUser({ userId: owner.userId }).run.create({ data: { userId: owner.userId, goal, trigger: 'manual' } });
    const call: Call = ['phone_call', callArgs('555-555-0142')];
    const model = scriptedModel([[call], [call], [FINISH]]);
    const runner = kit.runner(model, fakeFabric());
    runner.voice = voice.deps;
    expect(await runner.advance(run.id, owner.userId, null)).toBe('waiting_human');
    expect(voice.engine.calls).toHaveLength(1);
    const q = await kit.prisma.question.findFirstOrThrow({ where: { runId: run.id } });
    expect(q.gate).toEqual({ category: 'phone_call', label: 'phone_call', host: callNumberHash(NUMBER) });
    expect(q.prompt).toContain(MASKED);
    const { text, steps } = await storedText(owner, run.id, goal);
    expect(steps[0]!.summary).toBe(`the outcome of the call to ${MASKED} is not known`);
    expect(text).not.toMatch(FULL);
    // The owner approves: exactly that call goes ahead, once.
    voice.engine.script([{ type: 'status', status: 'answered', at: at() }, { type: 'ended', outcome: 'completed', at: at() }], 'drop');
    await kit.answer(owner.userId, run.id, { outcome: 'completed', value: 'approve' });
    const after = scriptedModel([[call, FINISH]]);
    const again = kit.runner(after, fakeFabric());
    again.voice = voice.deps;
    expect(await again.advance(run.id, owner.userId, null)).toBe('succeeded');
    expect(voice.engine.calls.map((c) => c.brief.to)).toEqual([NUMBER, NUMBER]);
    expect(await kit.prisma.question.count({ where: { runId: run.id } })).toBe(1);
    expect((await storedText(owner, run.id, goal)).text).not.toMatch(FULL);
  });
});
