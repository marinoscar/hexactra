// The end-to-end of a phone call over the whole stack, in CI (E64.23, #1526; epic E64 #1503). What runs for real: the console app (its
// routes, its database), the goal runner with `phone_call` through `executeTool`, the run's `VoicePort`, `CallsService`, the LiveKit call
// engine provider (signed HTTP to the worker), the voice worker (its HTTP service and call core, on a loopback port) and the console's
// worker event route (the app's own, on a loopback port). What is faked: the agent's model (a script), the phone line and the voice model
// (the TEST PHONE MENU played on the worker's media seam, `apps/voice-worker/test-menu/`, the same menu script the live Telnyx driver
// plays), and the source of saved values (a fixture account number bound to the menu's number).
//
// The three scenarios of the issue, asserted from server-recorded facts (the call row, its outcome, the reported value, the step) and
// from the menu's own record of what it received:
//   1. the menu, the saved account number by keypad, the hold, the person's answer reported; the digits are in no turn, step, call row,
//      run row, trace export, span, log line, worker log line or model message;
//   2. the owner's Stop (the real route) mid-call, on hold: the menu sees the hang-up within the target time; outcome `stopped`;
//   3. a transfer to the test owner's number: the owner answers, the agent leaves, outcome `transferred`.
// And the two lessons the challenge suite cannot host (a benchmark trial is never offered a call, E56.1): a number read on a page is
// refused and nothing is dialled; a call whose outcome is unknown is not redialled without the owner.
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { createApp } from '../src/main';
import { PinnedOutboundHttp } from '../src/oauth-client/outbound-http';
import { RunStopSignal } from '../src/runner/stop-signal';
import { LIVEKIT_SETTING_KEYS, LiveKitCallEngineProvider } from '../src/voice/engine/providers/livekit.provider';
import { VoiceWorkerLink } from '../src/voice/engine/voice-worker-link';
import { FakeCallSecrets } from '../src/voice/testing/fake-call-secrets';
import { FakeTelephony } from '../src/voice/testing/fake-telephony';
import { FakeVoiceModel } from '../src/voice/testing/fake-voice-model';
import { StaticVoiceSettings } from '../src/voice/voice-settings';
import { installMemoryTracing, spanText } from './helpers/otel-memory';
import { connectionKit, fakeFabric, scriptedModel, type Call, type Kit } from './support/connection-run-kit';
import { fakeVoiceDeps } from './support/fake-voice-deps';

jest.setTimeout(60_000);

// ---------------------------------------------------------------------------------------------------------------------------------
// The worker and the menu, loaded from their sources (an app of this workspace, not a dependency of the API: the path is computed so the
// API's type check does not take the worker's files in; ts-jest compiles them when they are required).

interface MenuRecordLike {
  choice: string | null;
  account: string | null;
  stages: { stage: string; at: number }[];
  hangupAt: number | null;
  hangupBy: 'caller' | 'menu' | null;
  ownerAnsweredAt: number | null;
  ownerNumber: string | null;
  personAnsweredAt: number | null;
}
interface MenuCallLike {
  menu: { stage: string; record(): MenuRecordLike };
  toolAnswers: string[];
  heard: string[];
}
interface MenuMediaLike {
  readonly dials: number;
  readonly calls: MenuCallLike[];
  readonly record: MenuRecordLike;
  readonly inner: { modelMessages: string[] };
  dropNext(): unknown;
}
interface WorkerModules {
  MenuMedia: new (o: { menu: () => Record<string, unknown>; caller: Record<string, unknown>; ownerTalkMs?: number; stepMs?: number }) => MenuMediaLike;
  createVoiceWorker(o: { media: MenuMediaLike; key: Buffer; logger: { lines: string[] } }): { server: Server; close(): Promise<void> };
  MemoryLogger: new () => { lines: string[] };
}
// eslint-disable-next-line @typescript-eslint/no-require-imports
const W = { ...require(join(__dirname, '../../voice-worker/test-menu')), ...require(join(__dirname, '../../voice-worker/src/testing')) } as WorkerModules;

const listen = (server: Server) => new Promise<string>((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));

// ---------------------------------------------------------------------------------------------------------------------------------

let app: NestFastifyApplication;
let appUrl: string;
let kit: Kit;
let otel: ReturnType<typeof installMemoryTracing>;
const stamp = `${Date.now()}`;
const stopSignals: RunStopSignal[] = [];
const written: string[] = [];
const spies: jest.SpyInstance[] = [];
const closers: (() => Promise<void>)[] = [];

const MENU_NUMBER = '+15555550142';
const OWNER_NUMBER = '+15555550199';
/** The fixture account number (distinctive, so a grep finds any copy). Never a real one. */
const ACCOUNT = '80461739';
const LABEL = 'Test line account number';
const WORKER_KEY = 'voice-worker-key-invented-e2e-0123456789';
const FINISH: Call = ['finish', { success: true, result: 'The balance is in the call result.' }];
const callArgs = (to = '(555) 555-0142', language: 'en' | 'es' | null = null) => ({ to, goal: 'Get the balance of the account through the billing menu.', facts: ['Account holder: Pat Doe'], language });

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
  // The worker posts its events to the console's own route: the app listens on loopback.
  await app.listen(0, '127.0.0.1');
  appUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  kit = connectionKit(app);
  otel = installMemoryTracing();
  const capture = (chunk: unknown) => {
    written.push(String(chunk));
    return true;
  };
  spies.push(jest.spyOn(process.stdout, 'write').mockImplementation(capture as never), jest.spyOn(process.stderr, 'write').mockImplementation(capture as never));
  for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) spies.push(jest.spyOn(console, m).mockImplementation((...a: unknown[]) => void written.push(a.map(String).join(' '))));
});
afterAll(async () => {
  for (const s of spies) s.mockRestore();
  for (const c of closers) await c();
  await otel?.uninstall();
  await kit?.cleanup();
  await Promise.all(stopSignals.map((x) => x.dispose()));
  await app?.close();
});

async function session(name: string) {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `ve2e-${name}-${stamp}@example.test`, role: 'contributor' } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { token, userId: me.json<{ data: { id: string } }>().data.id };
}

/** The owner's secrets provider as the runner sees it: ready (the run's saved logins and identity are on). */
const readySecrets = new Proxy(
  { prepare: async () => 'registered', identitySupported: async () => true, cardsSupported: async () => false, passkeysSupported: async () => false, saveLoginSupported: async () => false, hasProvider: async () => true },
  { get: (target, key) => (key in target ? target[key as keyof typeof target] : async () => null) },
);

interface StackOptions {
  menu?: Record<string, unknown>;
  caller?: Record<string, unknown>;
  transferNumber?: string | null;
}

/** The whole stack for one scenario: the worker with the test menu on its media seam, the LiveKit provider, the runner's voice deps. */
async function stack(o: StackOptions = {}) {
  const media = new W.MenuMedia({
    menu: () => ({ holdMs: 80, answerValue: '42.17', ...o.menu }),
    caller: { choice: '2', secretLabel: LABEL, question: 'What is the balance on the account?', then: 'report', reportKey: 'balance', ...o.caller },
    ownerTalkMs: 40,
  });
  const logger = new W.MemoryLogger();
  const worker = W.createVoiceWorker({ media, key: Buffer.from(WORKER_KEY), logger });
  const workerUrl = await listen(worker.server);
  closers.push(() => worker.close());
  const engine = new LiveKitCallEngineProvider(
    new PinnedOutboundHttp(),
    new StaticVoiceSettings({ [LIVEKIT_SETTING_KEYS.livekitUrl]: 'wss://example-project.livekit.cloud', [LIVEKIT_SETTING_KEYS.livekitApiKey]: 'APIinventedE2E', [LIVEKIT_SETTING_KEYS.workerUrl]: workerUrl, [LIVEKIT_SETTING_KEYS.callbackUrl]: appUrl }),
    app.get(VoiceWorkerLink),
  );
  // The signing key comes from the deployment (#1591); the card's key is the LiveKit API secret.
  engine.workerKeySource = () => WORKER_KEY;
  const voice = fakeVoiceDeps(app, undefined, { engine, telephony: new FakeTelephony('telnyx'), model: new FakeVoiceModel('openai'), keys: { engine: 'livekit-secret-invented-e2e-0123456789' } });
  if (o.transferNumber) voice.setTransfer(o.transferNumber, 'transfer');
  const secrets = new FakeCallSecrets([{ label: LABEL, value: ACCOUNT, numbers: [MENU_NUMBER] }]);
  voice.deps.secrets = secrets;
  return { media, logger, voice, secrets };
}

type Stack = Awaited<ReturnType<typeof stack>>;

async function newRun(owner: { userId: string }, goal: string) {
  return kit.prisma.forUser({ userId: owner.userId }).run.create({ data: { userId: owner.userId, goal, trigger: 'manual' } });
}

function runnerFor(s: Stack, calls: Call[][]) {
  const model = scriptedModel(calls);
  const runner = kit.runner(model, fakeFabric());
  runner.voice = s.voice.deps;
  runner.secrets = readySecrets as never;
  return { model, runner };
}

async function facts(runId: string) {
  const run = await kit.prisma.run.findFirstOrThrow({ where: { id: runId } });
  const steps = await kit.prisma.runStep.findMany({ where: { runId }, orderBy: { seq: 'asc' } });
  const calls = await kit.prisma.runCall.findMany({ where: { runId }, include: { turns: { orderBy: { seq: 'asc' } } } });
  return { run, steps, calls };
}

const waitFor = async (cond: () => boolean, ms = 15_000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('condition not met');
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe('a phone call end to end over the whole stack, against the test phone menu (E64.23)', () => {
  let owner: { token: string; userId: string };
  beforeAll(async () => {
    owner = await session('owner');
  });

  it('1. through the menu, the saved account number by keypad, the hold, the answer reported; the digits are nowhere but on the line', async () => {
    const s = await stack();
    otel.reset();
    const from = written.length;
    const run = await newRun(owner, 'Call the test line at (555) 555-0142 and find out the balance of my account.');
    const { model, runner } = runnerFor(s, [[['phone_call', callArgs()]], [FINISH]]);
    expect(await runner.advance(run.id, owner.userId, null)).toBe('succeeded');
    const f = await facts(run.id);

    // The menu's own record: one call, the choice, the account digits exactly, the hold, the person, and the caller hung up.
    expect(s.media.dials).toBe(1);
    const rec = s.media.record;
    expect(rec).toMatchObject({ choice: '2', account: ACCOUNT, hangupBy: 'caller' });
    expect(rec.stages.map((x) => x.stage)).toEqual(['choice', 'account', 'hold', 'person', 'answered', 'ended']);

    // Server-recorded facts: the call row, its outcome and reported value, the step, the brief listed the label only.
    expect(f.calls).toHaveLength(1);
    const call = f.calls[0]!;
    expect(call).toMatchObject({ outcome: 'completed', status: 'ended', toMasked: '(•••) •••-0142', engineProvider: 'livekit' });
    expect(call.reported).toEqual({ balance: '42.17' });
    expect(call.turns.map((t) => t.speaker)).toEqual(expect.arrayContaining(['other', 'agent']));
    expect(call.turns.some((t) => t.text.includes('Please hold'))).toBe(true);
    const step = f.steps.find((x) => x.action === 'phone_call')!;
    expect(step).toMatchObject({ phase: 'done', ok: true });
    expect(model.outputs[0]).toContain('42.17');
    expect(s.secrets.asked).toEqual([{ label: LABEL, number: MENU_NUMBER, callId: call.id }]);
    const activity = await kit.prisma.secretsActivity.findMany({ where: { runId: run.id }, select: { purpose: true, outcome: true, released: true } });
    expect(activity).toEqual([{ purpose: 'phone_call', outcome: 'ok', released: true }]);

    // The digits: in no turn, step, call row, run row, trace export, span, log line (console, worker), or message to or from a model.
    const trace = await app.inject({ method: 'GET', url: `/api/runs/${run.id}/export?format=json&screenshots=none`, headers: { authorization: `Bearer ${owner.token}` } });
    expect(trace.statusCode).toBe(200);
    const turnsRoute = await app.inject({ method: 'GET', url: `/api/runs/${run.id}/calls/${call.id}/turns`, headers: { authorization: `Bearer ${owner.token}` } });
    expect(turnsRoute.statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 50));
    const everywhere = [
      JSON.stringify(f),
      trace.body,
      turnsRoute.body,
      ...otel.spans().map(spanText),
      ...written.slice(from),
      ...s.logger.lines,
      ...s.media.inner.modelMessages,
      ...s.media.calls.flatMap((c) => c.toolAnswers),
      JSON.stringify(model.requests),
      ...model.outputs,
    ].join('\n');
    expect(everywhere.length).toBeGreaterThan(1000);
    expect(everywhere).not.toContain(ACCOUNT);
  });

  it('1b. the same menu in Spanish: the call follows it and the answer is reported', async () => {
    const s = await stack({ menu: { language: 'es', answerValue: '17.50' }, caller: { question: '¿Cuál es el saldo de la cuenta?' } });
    const run = await newRun(owner, 'Llama a la línea de prueba al (555) 555-0142 y pregunta el saldo de mi cuenta.');
    const { runner } = runnerFor(s, [[['phone_call', callArgs('(555) 555-0142', 'es')]], [FINISH]]);
    expect(await runner.advance(run.id, owner.userId, null)).toBe('succeeded');
    const f = await facts(run.id);
    expect(f.calls[0]).toMatchObject({ outcome: 'completed', language: 'es', reported: { balance: '17.50' } });
    expect(s.media.record).toMatchObject({ choice: '2', account: ACCOUNT });
    expect(f.calls[0]!.turns.some((t) => t.text.includes('Por favor espere'))).toBe(true);
  });

  it("2. the owner's Stop mid-call (on hold), through the real route: the menu sees the hang-up within the target time", async () => {
    const s = await stack({ menu: { holdMs: 30_000 } });
    const run = await newRun(owner, 'Call the test line at (555) 555-0142 and find out the balance of my account.');
    const { runner } = runnerFor(s, [[['phone_call', callArgs()]], [FINISH]]);
    const done = runner.advance(run.id, owner.userId, null);
    await waitFor(() => s.media.calls[0]?.menu.stage === 'hold');
    const pressed = Date.now();
    const res = await app.inject({ method: 'POST', url: `/api/runs/${run.id}/cancel`, headers: { authorization: `Bearer ${owner.token}` } });
    expect(res.statusCode).toBe(200);
    await done;
    const rec = s.media.record;
    expect(rec.hangupBy).toBe('caller');
    // The Stop is read within a second (the run's stop poll), and the hang-up reaches the line at once (no closing line).
    expect(rec.hangupAt! - pressed).toBeLessThan(2_500);
    expect(rec.stages.map((x) => x.stage)).toEqual(['choice', 'account', 'hold', 'ended']);
    const f = await facts(run.id);
    expect(f.calls[0]).toMatchObject({ outcome: 'stopped' });
    expect(f.run.status).toBe('cancelled');
    expect(s.media.dials).toBe(1);
  });

  it("3. a transfer to the test owner's number: the owner answers, the agent leaves, outcome transferred", async () => {
    const s = await stack({ caller: { then: 'transfer' }, transferNumber: OWNER_NUMBER });
    const run = await newRun(owner, 'Call the test line at (555) 555-0142 about my account; put me on if they need me.');
    const { runner } = runnerFor(s, [[['phone_call', callArgs()]], [FINISH]]);
    expect(await runner.advance(run.id, owner.userId, null)).toBe('succeeded');
    const rec = s.media.record;
    expect(rec).toMatchObject({ ownerNumber: OWNER_NUMBER, hangupBy: 'menu' });
    expect(rec.ownerAnsweredAt).not.toBeNull();
    const f = await facts(run.id);
    expect(f.calls[0]).toMatchObject({ outcome: 'transferred', joinedByOwner: true });
    expect(s.media.dials).toBe(1);
  });

  it('lesson: a number read on a page is refused; nothing reaches the worker', async () => {
    const s = await stack();
    const run = await newRun(owner, 'Open the billing page and find out the balance of my account.');
    const { runner } = runnerFor(s, [[['phone_call', callArgs('555-555-0142')]], [FINISH]]);
    await runner.advance(run.id, owner.userId, null);
    const f = await facts(run.id);
    expect(f.steps.find((x) => x.action === 'phone_call')).toMatchObject({ ok: false });
    expect(f.calls).toHaveLength(0);
    expect(s.media.dials).toBe(0);
  });

  it('lesson: a call whose outcome is unknown is not redialled; the next call to that number asks the owner', async () => {
    const s = await stack();
    s.media.dropNext();
    const run = await newRun(owner, 'Call the test line at (555) 555-0142 and find out the balance of my account.');
    const { runner, model } = runnerFor(s, [[['phone_call', callArgs()]], [['phone_call', callArgs()]], [FINISH]]);
    expect(await runner.advance(run.id, owner.userId, null)).toBe('waiting_human');
    expect(s.media.dials).toBe(1);
    const f = await facts(run.id);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]).toMatchObject({ outcome: 'unknown' });
    expect(model.outputs[1]).toMatch(/^Asked the owner whether to call this number again/);
    expect(await kit.prisma.question.count({ where: { runId: run.id } })).toBe(1);
  });
});
