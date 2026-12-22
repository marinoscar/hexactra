// The runner places a call (E64.10, #1513) against a real database, with the fake telephony, voice model and call engine: a run whose goal
// names a number places one call through `executeTool`, intent-recorded, and its row and turns are what `/api/runs/{id}/calls` shows; a
// number the owner did not give is refused and nothing is dialled; the owner's Stop hangs the call up; a step left in `intent` by a job that
// died is `unknown`, the run does not redial, and the next call to that number asks the owner. The owner's phone instructions reach no step,
// no run row and no trace export.
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { createApp } from '../src/main';
import { RunStopSignal } from '../src/runner/stop-signal';
import { callNumberHash } from '../src/voice/calls/call-number';
import type { CallEvent } from '../src/voice/voice.events';
import { connectionKit, fakeFabric, scriptedModel, type Call, type Kit } from './support/connection-run-kit';
import { fakeVoiceDeps, OWNER_PHONE_INSTRUCTIONS, type FakeVoice } from './support/fake-voice-deps';

let app: NestFastifyApplication;
let kit: Kit;
const stamp = `${Date.now()}`;
const stopSignals: RunStopSignal[] = [];
const FINISH: Call = ['finish', { success: true, result: 'Done.' }];
const NUMBER = '+15555550142';
const MASKED = '(•••) •••-0142';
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
});

async function session(name: string) {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `rv-${name}-${stamp}@example.test`, role: 'contributor' } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { token, userId: me.json<{ data: { id: string } }>().data.id };
}

const callArgs = (to: string) => ({ to, goal: 'Ask whether the order is ready for pickup today.', facts: ['Order for Pat Doe'], language: null });

async function advance(owner: { userId: string }, voice: FakeVoice, goal: string, calls: Call[][], before?: (runId: string) => Promise<void>, fabric = fakeFabric()) {
  const run = await kit.prisma.forUser({ userId: owner.userId }).run.create({ data: { userId: owner.userId, goal, trigger: 'manual' } });
  if (before) await before(run.id);
  const model = scriptedModel(calls);
  const runner = kit.runner(model, fabric);
  runner.voice = voice.deps;
  const outcome = await runner.advance(run.id, owner.userId, null);
  const row = await kit.prisma.run.findFirstOrThrow({ where: { id: run.id } });
  const steps = await kit.prisma.runStep.findMany({ where: { runId: run.id }, orderBy: { seq: 'asc' } });
  return { run: row, outcome, model, steps };
}

describe('the runner places a call (E64.10)', () => {
  let owner: { token: string; userId: string };
  beforeAll(async () => {
    owner = await session('owner');
  });

  it('a phone-only run opens no browser: no fabric session, no node, no fresh start (#1597)', async () => {
    const voice = fakeVoiceDeps(app);
    voice.engine.script([{ type: 'status', status: 'dialing', at: at() }, { type: 'ended', outcome: 'completed', at: at() }], 'drop');
    const fabric = fakeFabric();
    const r = await advance(owner, voice, 'Call the store at (555) 555-0142 and ask whether my order is ready.', [[['phone_call', callArgs('(555) 555-0142')]], [FINISH]], undefined, fabric);
    expect(r.outcome).toBe('succeeded');
    expect(voice.engine.calls).toHaveLength(1);
    expect(fabric.sessions()).toBe(0);
    expect(r.run.sessionId).toBeNull();
    expect(r.steps.map((s) => s.action)).not.toContain('fresh_start');
  });

  it('a goal that names a number: one call, intent-recorded, its row and turns on the run page data, the cost on the run', async () => {
    const voice = fakeVoiceDeps(app);
    const events: CallEvent[] = [
      { type: 'status', status: 'dialing', at: at() },
      { type: 'status', status: 'answered', at: at() },
      { type: 'turn', speaker: 'other', text: 'Store, how can I help you?', at: at() },
      { type: 'turn', speaker: 'agent', text: 'Is the order for Pat Doe ready?', at: at() },
      { type: 'turn', speaker: 'other', text: 'Yes, it is ready. Confirmation 4471.', at: at() },
      { type: 'cost', usd: 0.04, seconds: 45 },
      { type: 'ended', outcome: 'completed', at: at() },
    ];
    voice.engine.script(events, 'drop');
    const r = await advance(owner, voice, 'Call the store at (555) 555-0142 and ask whether my order is ready.', [[['phone_call', callArgs('(555) 555-0142')]], [FINISH]]);
    expect(r.model.offered[0]).toContain('phone_call');
    expect(r.outcome).toBe('succeeded');
    expect(voice.engine.calls).toHaveLength(1);
    expect(voice.engine.calls[0]!.brief).toMatchObject({ to: NUMBER, goal: 'Ask whether the order is ready for pickup today.', instructions: OWNER_PHONE_INSTRUCTIONS });
    const step = r.steps.find((s) => s.action === 'phone_call')!;
    expect(step).toMatchObject({ phase: 'done', ok: true });
    expect(step.summary).toContain('completed');
    expect((r.run.policySnapshot as { voice?: unknown }).voice).toEqual({ on: true });
    const res = await app.inject({ method: 'GET', url: `/api/runs/${r.run.id}/calls`, headers: { authorization: `Bearer ${owner.token}` } });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ data: { items?: unknown[] } | unknown[] }>().data;
    const items = (Array.isArray(body) ? body : (body.items ?? [])) as { id: string; outcome: string; stepSeq: number; toMasked: string; turnCount: number; costUsd: number }[];
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ outcome: 'completed', stepSeq: step.seq, toMasked: '(•••) •••-0142', turnCount: 3, costUsd: 0.04 });
    expect(Number(r.run.costUsd)).toBeGreaterThanOrEqual(0.04);
    // What the model read: the other party's words between the fixed lines.
    expect(r.model.outputs.join('\n')).toContain('Yes, it is ready.');
    // The owner's instructions reach no step, no run row and no trace export.
    expect(JSON.stringify(r.steps) + JSON.stringify(r.run)).not.toContain('marigold-lantern-41');
    const trace = await app.inject({ method: 'GET', url: `/api/runs/${r.run.id}/export?format=json&screenshots=none`, headers: { authorization: `Bearer ${owner.token}` } });
    expect(trace.body).not.toContain('marigold-lantern-41');
  });

  it('a number the owner did not give (read on a page or in an email) is refused; nothing is dialled', async () => {
    const voice = fakeVoiceDeps(app);
    const r = await advance(owner, voice, 'Open the store page and find out whether my order is ready.', [[['phone_call', callArgs('555-555-0177')]], [FINISH]]);
    expect(voice.engine.calls).toHaveLength(0);
    const step = r.steps.find((s) => s.action === 'phone_call')!;
    expect(step).toMatchObject({ ok: false });
    expect(step.summary).toContain('not_given');
    expect(await kit.prisma.runCall.count({ where: { runId: r.run.id } })).toBe(0);
  });

  describe('a number from the owner\'s contacts (E64.40)', () => {
    const OK_CALL = [{ type: 'status', status: 'answered', at: at() }, { type: 'ended', outcome: 'completed', at: at() }] as CallEvent[];
    const SEARCH: Call = ['contacts_search', { name: 'Ana', connection: null }];
    let person: { userId: string };
    let book: ReturnType<Kit['fake']['account']>;
    beforeAll(async () => {
      person = await session('contacts');
      const conn = await kit.connect(person.userId, 'Home', ['contacts_read']);
      book = kit.fake.account(conn.id);
      book.addContact('Ana Ruiz', ['+12125550101']);
      book.addContact('Ben Ortiz', ['+12125550103', { number: '+12125550104', label: 'work' }]);
    });

    it('the owner names a contact: found with the account tool, called with no question and no browser; no step holds the number', async () => {
      const voice = fakeVoiceDeps(app);
      voice.engine.script(OK_CALL, 'drop');
      const fabric = fakeFabric();
      const r = await advance(person, voice, 'Call Ana, she is in my contacts, and ask how she is.', [[SEARCH], [['phone_call', callArgs('+12125550101')]], [FINISH]], undefined, fabric);
      expect(r.outcome).toBe('succeeded');
      expect(r.model.outputs[0]).toContain('+12125550101');
      expect(voice.engine.calls).toHaveLength(1);
      expect(await kit.prisma.question.count({ where: { runId: r.run.id } })).toBe(0);
      expect(r.run.sessionId).toBeNull();
      expect(r.steps.map((s) => [s.action, s.ok])).toEqual(expect.arrayContaining([['contacts_search', true], ['phone_call', true]]));
      expect(JSON.stringify(r.steps)).not.toMatch(/2125550101|555-0101/);
    });

    it('a contact the owner did not name is refused, whatever the model or a page says', async () => {
      const voice = fakeVoiceDeps(app);
      const r = await advance(person, voice, 'Find out whether my order is ready.', [[SEARCH], [['phone_call', callArgs('+12125550101')]], [FINISH]]);
      expect(voice.engine.calls).toHaveLength(0);
      expect(r.steps.find((s) => s.action === 'phone_call')!.summary).toContain('contact_not_named');
    });

    it('two numbers: not dialled until the owner picks one, and then without a second question', async () => {
      const voice = fakeVoiceDeps(app);
      const choices = ['Ben Ortiz, mobile, ending 0103', 'Ben Ortiz, work, ending 0104'];
      const run = await kit.prisma.forUser({ userId: person.userId }).run.create({ data: { userId: person.userId, goal: 'Call Ben and ask about lunch.', trigger: 'manual' } });
      const call: Call = ['phone_call', callArgs('+12125550104')];
      const ask: Call = ['request_human', { kind: 'other', input: 'choice', prompt: 'Which number?', choices }];
      const model = scriptedModel([[call], [ask], [call], [FINISH]]);
      const runner = kit.runner(model, fakeFabric());
      runner.voice = voice.deps;
      expect(await runner.advance(run.id, person.userId, null)).toBe('waiting_human');
      expect(voice.engine.calls).toHaveLength(0);
      expect(model.outputs[0]).toContain(JSON.stringify(choices));
      const q = await kit.prisma.question.findFirstOrThrow({ where: { runId: run.id } });
      const option = (q.options as { id: string; label: string }[]).find((o) => o.label === choices[1])!;
      voice.engine.script(OK_CALL, 'drop');
      await kit.answer(person.userId, run.id, { outcome: 'completed', value: option.id });
      expect(await runner.advance(run.id, person.userId, null)).toBe('succeeded');
      expect(voice.engine.calls).toHaveLength(1);
      expect(await kit.prisma.question.count({ where: { runId: run.id } })).toBe(1);
    });

    it('a number the owner types in answer is one they gave; one in a choice the model wrote, or in an answer an AI app relayed, is not', async () => {
      for (const [input, value, dialled, channel] of [['text', 'Sure, it is 212-555-0188', 1, 'web'], ['choice', 'Shop, 212-555-0188', 0, 'web'], ['text', 'It is 212-555-0188', 0, 'mcp-oauth.chatgpt']] as const) {
        const voice = fakeVoiceDeps(app);
        voice.engine.script(OK_CALL, 'drop');
        const run = await kit.prisma.forUser({ userId: person.userId }).run.create({ data: { userId: person.userId, goal: 'Call the shop.', trigger: 'manual' } });
        const ask: Call = ['request_human', { kind: 'other', input, prompt: 'What number?', choices: input === 'choice' ? [value, 'Another'] : null }];
        const runner = kit.runner(scriptedModel([[ask], [['phone_call', callArgs('212-555-0188')]], [FINISH]]), fakeFabric());
        runner.voice = voice.deps;
        expect(await runner.advance(run.id, person.userId, null)).toBe('waiting_human');
        const q = await kit.prisma.question.findFirstOrThrow({ where: { runId: run.id } });
        await kit.answer(person.userId, run.id, { outcome: 'completed', value: input === 'choice' ? (q.options as { id: string }[])[0]!.id : value }, channel);
        await runner.advance(run.id, person.userId, null);
        expect([input, channel, voice.engine.calls.length]).toEqual([input, channel, dialled]);
      }
    });
  });

  it("the owner's Stop during a call: the engine is told to hang up before any later event is handled; outcome stopped", async () => {
    let stopped = false;
    const voice = fakeVoiceDeps(app, (calls) => ({
      ...calls,
      appendTurn: async (id, t) => {
        const out = await calls.appendTurn(id, t);
        // The owner presses Stop while the first turn is being written.
        if (!stopped) {
          stopped = true;
          stopSignals[stopSignals.length - 1]!.request();
        }
        return out;
      },
    }));
    const turns: CallEvent[] = Array.from({ length: 4 }, (_, i) => ({ type: 'turn', speaker: 'other', text: `Please hold, turn ${i}.`, at: at() }));
    voice.engine.script([{ type: 'status', status: 'answered', at: at() }, ...turns], 'open');
    const r = await advance(owner, voice, 'Call 555-555-0142 and ask about my order.', [[['phone_call', callArgs('555-555-0142')]], [FINISH]]);
    expect(voice.engine.calls[0]!.hungUp).toBe('stopped');
    const call = await kit.prisma.runCall.findFirstOrThrow({ where: { runId: r.run.id }, include: { turns: true } });
    expect(call.outcome).toBe('stopped');
    expect(call.turns).toHaveLength(1);
    expect(r.run.status).toBe('cancelled');
  });

  it('a job that died between the intent and the result: the step is unknown, the run does not redial, the next call to that number asks the owner, and their approval lets exactly that call through', async () => {
    const voice = fakeVoiceDeps(app);
    const run = await kit.prisma.forUser({ userId: owner.userId }).run.create({ data: { userId: owner.userId, goal: 'Call 555-555-0142 and ask about my order.', trigger: 'manual' } });
    await kit.prisma.runStep.create({
      // As the tool writes it (E64.24): the number masked, the gate target its keyed hash.
      data: { runId: run.id, seq: 1, kind: 'action', action: 'phone_call', phase: 'intent', ok: true, summary: `about to call ${MASKED}`, args: { to: MASKED, gate: { category: 'phone_call', label: 'phone_call', host: callNumberHash(NUMBER) }, what: `call ${MASKED}` } },
    });
    const call: Call = ['phone_call', callArgs('555-555-0142')];
    const model = scriptedModel([[call], [call, FINISH]]);
    const runner = kit.runner(model, fakeFabric());
    runner.voice = voice.deps;
    expect(await runner.advance(run.id, owner.userId, null)).toBe('waiting_human');
    expect(voice.engine.calls).toHaveLength(0);
    expect((await kit.prisma.runStep.findFirstOrThrow({ where: { runId: run.id, seq: 1 } })).phase).toBe('unknown');
    expect(model.outputs[0]).toMatch(/^Asked the owner whether to call this number again/);
    const q = await kit.prisma.question.findFirstOrThrow({ where: { runId: run.id } });
    expect(q.gate).toEqual({ category: 'phone_call', label: 'phone_call', host: callNumberHash(NUMBER) });
    expect(q.handoffId).toBeNull();
    expect(q.prompt).toContain('unknown outcome');
    // The owner approves: exactly the next call to that number goes ahead, once.
    voice.engine.script([{ type: 'status', status: 'answered', at: at() }, { type: 'ended', outcome: 'completed', at: at() }], 'drop');
    await kit.answer(owner.userId, run.id, { outcome: 'completed', value: 'approve' });
    expect(await runner.advance(run.id, owner.userId, null)).toBe('succeeded');
    expect(voice.engine.calls).toHaveLength(1);
    expect(await kit.prisma.runCall.count({ where: { runId: run.id } })).toBe(1);
  });
});
