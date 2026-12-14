// Saved values on a run's phone call (E64.11, #1514) against a real database, with the fake telephony, voice model and call engine and a fake
// source of saved values: the run lists the labels its opt-ins allow, the in-call model's `send_dtmf_secret` gets the value through the
// console's hook (bound to the number called) and the engine "sends the tones"; the other party reads it back, the model reports it. The
// test then greps EVERYTHING it captured: the call's events as the engine sent them, the stored turns, the reported facts, the steps, the
// run row, the secrets activity rows, the trace export, every finished span, every log line and every message to and from the agent's
// model. The value is in none of them; the activity log shows the release. A value that is not digits is refused for keypad entry.
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { createApp } from '../src/main';
import { RunStopSignal } from '../src/runner/stop-signal';
import { FakeCallSecrets } from '../src/voice/testing/fake-call-secrets';
import type { CallEvent } from '../src/voice/voice.events';
import { installMemoryTracing, spanText } from './helpers/otel-memory';
import { connectionKit, fakeFabric, scriptedModel, type Call, type Kit } from './support/connection-run-kit';
import { fakeVoiceDeps } from './support/fake-voice-deps';

let app: NestFastifyApplication;
let kit: Kit;
let otel: ReturnType<typeof installMemoryTracing>;
const stamp = `${Date.now()}`;
const stopSignals: RunStopSignal[] = [];
const written: string[] = [];
const spies: jest.SpyInstance[] = [];
const FINISH: Call = ['finish', { success: true, result: 'Done.' }];
const NUMBER = '+15555550142';
/** The saved value: distinctive, so a grep finds any copy. */
const PIN = '73915508';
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
  otel = installMemoryTracing();
  // Every line anything writes: the Nest logger, the console and the process streams.
  const capture = (chunk: unknown) => {
    written.push(String(chunk));
    return true;
  };
  spies.push(jest.spyOn(process.stdout, 'write').mockImplementation(capture as never), jest.spyOn(process.stderr, 'write').mockImplementation(capture as never));
  for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) spies.push(jest.spyOn(console, m).mockImplementation((...a: unknown[]) => void written.push(a.map(String).join(' '))));
});
afterAll(async () => {
  for (const s of spies) s.mockRestore();
  await otel?.uninstall();
  await kit?.cleanup();
  await Promise.all(stopSignals.map((x) => x.dispose()));
  await app?.close();
});

async function session(name: string) {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `rvs-${name}-${stamp}@example.test`, role: 'contributor' } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { token, userId: me.json<{ data: { id: string } }>().data.id };
}

/** The owner's secrets provider as the runner sees it: ready, with identity details (the run's saved logins and identity are on). */
const readySecrets = new Proxy(
  { prepare: async () => 'registered', identitySupported: async () => true, cardsSupported: async () => false, passkeysSupported: async () => false, saveLoginSupported: async () => false, hasProvider: async () => true },
  { get: (target, key) => (key in target ? target[key as keyof typeof target] : async () => null) },
);

const callArgs = { to: '(555) 555-0142', goal: 'Check the balance of the account.', facts: ['Account holder: Pat Doe'], language: null };

async function advance(owner: { userId: string }, steps: Parameters<ReturnType<typeof fakeVoiceDeps>['engine']['script']>[0], source: FakeCallSecrets) {
  const voice = fakeVoiceDeps(app);
  voice.deps.secrets = source;
  // The engine's own view of the call: every event as it sent it, the in-call asks played through the console's hooks.
  voice.engine.script(steps, 'drop');
  const run = await kit.prisma.forUser({ userId: owner.userId }).run.create({ data: { userId: owner.userId, goal: 'Call the bank at (555) 555-0142 and check my balance.', trigger: 'manual' } });
  const model = scriptedModel([[['phone_call', callArgs]], [FINISH]]);
  const runner = kit.runner(model, fakeFabric());
  runner.voice = voice.deps;
  runner.secrets = readySecrets as never;
  const outcome = await runner.advance(run.id, owner.userId, null);
  return { run: await kit.prisma.run.findFirstOrThrow({ where: { id: run.id } }), outcome, model, voice };
}

describe('saved values on a call (E64.11)', () => {
  let owner: { token: string; userId: string };
  beforeAll(async () => {
    owner = await session('owner');
  });

  it('enters the value on the keypad through the console only; it is in no event, turn, step, log line, span, model message or database row; the activity shows the release', async () => {
    const source = new FakeCallSecrets([{ label: 'Account PIN', value: PIN, numbers: [NUMBER] }]);
    otel.reset();
    const from = written.length;
    const events: (CallEvent | { type: 'fake_secret'; label: string } | { type: 'fake_report'; key: string; value: string })[] = [
      { type: 'status', status: 'dialing', at: at() },
      { type: 'status', status: 'answered', at: at() },
      { type: 'turn', speaker: 'other', text: 'Bank, please enter your account PIN.', at: at() },
      { type: 'fake_secret', label: 'Account PIN' },
      { type: 'turn', speaker: 'other', text: `Thank you. I have ${PIN} on file.`, at: at() },
      { type: 'turn', speaker: 'other', text: 'That was seven three nine one five five zero eight, correct?', at: at() },
      { type: 'turn', speaker: 'other', text: 'Your balance is 120 dollars.', at: at() },
      { type: 'fake_report', key: 'pin_confirmed', value: '7 3 9 1 5 5 0 8' },
      { type: 'cost', usd: 0.02, seconds: 30 },
      { type: 'ended', outcome: 'completed', at: at() },
    ];
    const r = await advance(owner, events, source);
    expect(r.outcome).toBe('succeeded');

    // The labels the run allows reached the brief; the value reached the engine only, for the number called.
    const placed = r.voice.engine.calls[0]!;
    expect(placed.brief.secretLabels).toEqual(['Account PIN']);
    expect(placed.secrets).toEqual([{ label: 'Account PIN', outcome: 'entered', digits: PIN.length }]);
    expect(source.asked).toEqual([{ label: 'Account PIN', number: NUMBER, callId: expect.any(String) }]);
    // The release is bound to the real E.164 the engine dialled, not the masked number steps show (#1577).
    expect(placed.brief.to).toBe(NUMBER);
    expect(source.asked[0]!.number).toBe(placed.brief.to);

    // The read-backs are stored masked.
    const call = await kit.prisma.runCall.findFirstOrThrow({ where: { runId: r.run.id }, include: { turns: { orderBy: { seq: 'asc' } } } });
    expect(call.turns.map((t) => t.text)).toEqual(['Bank, please enter your account PIN.', 'Thank you. I have ••• on file.', 'That was •••, correct?', 'Your balance is 120 dollars.']);

    // The activity log shows the release: the item, the field kind, the run; never the value.
    const res = await app.inject({ method: 'GET', url: '/api/secrets/activity', headers: { authorization: `Bearer ${owner.token}` } });
    expect(res.statusCode).toBe(200);
    const items = res.json<{ data: { items: { event: string; purpose: string; outcome: string; runId: string; field: string; refused: boolean }[] } }>().data.items;
    expect(items.filter((i) => i.runId === r.run.id)).toEqual([expect.objectContaining({ event: 'release', purpose: 'phone_call', outcome: 'ok', field: 'password', refused: false })]);

    // Everything captured, grepped.
    const steps = await kit.prisma.runStep.findMany({ where: { runId: r.run.id } });
    const activity = await kit.prisma.secretsActivity.findMany({ where: { runId: r.run.id } });
    const trace = await app.inject({ method: 'GET', url: `/api/runs/${r.run.id}/export?format=json&screenshots=none`, headers: { authorization: `Bearer ${owner.token}` } });
    const calls = await app.inject({ method: 'GET', url: `/api/runs/${r.run.id}/calls`, headers: { authorization: `Bearer ${owner.token}` } });
    const everything = [
      JSON.stringify(call),
      JSON.stringify(steps),
      JSON.stringify(r.run),
      JSON.stringify(activity),
      JSON.stringify(placed.brief),
      trace.body,
      calls.body,
      otel.spans().map(spanText).join('\n'),
      written.slice(from).join('\n'),
      JSON.stringify(r.model.requests),
      r.model.inputs.join('\n'),
      r.model.outputs.join('\n'),
    ].join('\n');
    expect(trace.statusCode).toBe(200);
    expect(everything).toContain('Your balance is 120 dollars.');
    expect(everything).not.toContain(PIN);
    expect(everything).not.toContain('7 3 9 1 5 5 0 8');
    expect(everything).not.toContain('seven three nine one');
    expect(call.reported).toEqual({ pin_confirmed: '•••' });
  });

  it('a value that is not only digits is refused for keypad entry; the activity says why', async () => {
    const source = new FakeCallSecrets([{ label: 'Account PIN', value: 'pin-1234x', numbers: [NUMBER] }]);
    const r = await advance(owner, [{ type: 'status', status: 'answered', at: at() }, { type: 'fake_secret', label: 'Account PIN' }, { type: 'ended', outcome: 'completed', at: at() }], source);
    expect(r.voice.engine.calls[0]!.secrets).toEqual([{ label: 'Account PIN', outcome: 'not_keypad', digits: 0 }]);
    expect(await kit.prisma.secretsActivity.findMany({ where: { runId: r.run.id }, select: { purpose: true, outcome: true, released: true } })).toEqual([{ purpose: 'phone_call', outcome: 'not_keypad', released: false }]);
  });

  it('an unreachable provider: no label is listed, the call goes on, the run does not fail', async () => {
    const source = new FakeCallSecrets([{ label: 'Account PIN', value: PIN, numbers: [NUMBER] }]);
    source.fail = 'unavailable';
    const r = await advance(owner, [{ type: 'status', status: 'answered', at: at() }, { type: 'fake_secret', label: 'Account PIN' }, { type: 'ended', outcome: 'completed', at: at() }], source);
    expect(r.outcome).toBe('succeeded');
    expect(r.voice.engine.calls[0]!.brief.secretLabels).toEqual([]);
    expect(r.voice.engine.calls[0]!.secrets).toEqual([{ label: 'Account PIN', outcome: 'refused', digits: 0 }]);
  });
});
