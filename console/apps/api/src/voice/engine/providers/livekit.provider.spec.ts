// LiveKit (E64.9, #1512): the call engine conformance kit against the REAL voice worker (apps/voice-worker, its HTTP service and call
// core) running in this process on a loopback port, with its telephony and voice model faked (the worker's FakeMedia), and the
// console's event route served over loopback by the same `VoiceWorkerLink.deliver` the internal controller calls. Then the in-call
// asks (a secret by label, a transfer request, a report), the refusals before any dial, diagnostics and the event line itself.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

import { PinnedOutboundHttp } from '../../../oauth-client/outbound-http';
import { SecretBytes } from '../../../secrets/secrets-provider.port';
import { FakeCallEngine } from '../../testing/fake-call-engine';
import { CONFORMANCE_BRIEF, CONFORMANCE_SECRET, conformanceAuth, runCallEngineConformance } from '../../testing/voice-conformance';
import { validCombinations } from '../../voice.capabilities';
import { isVoiceError } from '../../voice.errors';
import type { CallEvent } from '../../voice.events';
import { StaticVoiceSettings } from '../../voice-settings';
import { IN_CALL_TOOL_NAMES } from '../../voice-model/in-call-tools';
import type { CallBrief, CallEngineDeps, InCallHooks } from '../call-engine-provider';
import { VoiceWorkerEventsController } from '../voice-worker-events.controller';
import { VoiceWorkerLink, WorkerCallChannel, signWorkerRequest } from '../voice-worker-link';
import { LIVEKIT_SETTING_KEYS, LiveKitCallEngineProvider, sipLoginOf } from './livekit.provider';

// ---------------------------------------------------------------------------------------------------------------------------------
// The worker, loaded from its source (it is an app of this workspace, not a dependency of the API: the path is computed so the API's
// type check does not take the worker's files in; ts-jest compiles them when they are required).

interface FakeCallLike {
  request: { tools: readonly { name: string }[]; instructions: string };
  said: string[];
  recordingStarted: boolean;
  audio(pcm: Buffer): void;
  dtmf: string[];
  transfers: string[];
  left: boolean;
  hungUp: boolean;
  listeners: { grant: { url: string; token: string; expiresAt: string }; canPublish: boolean; canSubscribe: boolean; hidden: boolean; dropped: boolean }[];
  callTool(name: string, args: unknown): Promise<string>;
  events: { answered(): void; turn(speaker: 'agent' | 'other', text: string): void; closed(how: string): void };
}
interface FakeMediaLike {
  configured: boolean;
  readonly dials: number;
  readonly lastCall: FakeCallLike;
  readonly modelMessages: string[];
  script(events: readonly CallEvent[], end: 'open' | 'drop'): unknown;
}
interface WorkerLike {
  server: Server;
  close(): Promise<void>;
}
interface WorkerTesting {
  FakeMedia: new () => FakeMediaLike;
  MemoryLogger: new () => { lines: string[] };
  createVoiceWorker(opts: { media: FakeMediaLike; key: Buffer; logger: { lines: string[] }; timings?: Record<string, unknown> }): WorkerLike;
  verifySignature(key: Buffer, headers: Record<string, string>, method: string, path: string, body: string): boolean;
  IN_CALL_TOOL_NAMES: readonly string[];
  CALL_OUTCOMES: readonly string[];
  FIXED_LINES: Readonly<Record<string, { recording: string }>>;
  RECORDING_PART_BYTES: number;
}
const WORKER_TESTING = join(__dirname, '../../../../../voice-worker/src/testing');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const worker = require(WORKER_TESTING) as WorkerTesting;

const listen = (server: Server) => new Promise<string>((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));

interface Rig {
  media: FakeMediaLike;
  /** What reached the console's call audio route (E64.19): the path, the bearer, the type and the size. */
  recordingRequests: { url: string; authorization: string; contentType: string; bytes: number }[];
  /** Every body that reached the event route. */
  eventBodies: string[];
  logger: { lines: string[] };
  link: VoiceWorkerLink;
  provider: () => LiveKitCallEngineProvider;
  workerUrl: string;
  close(): Promise<void>;
}

/** The deployment's worker signing key (`HEXACTRA_VOICE_WORKER_KEY`): the console reads it, the owner never pastes it (#1591). */
const SIGNING_KEY = 'worker-signing-key-invented-0123456789';
/** The LiveKit project set on the Voice page; its secret is the card's credential (`conformanceAuth('api_key')`). */
const PROJECT = { url: 'wss://example-project.livekit.cloud', apiKey: 'APIinvented0123' };

async function rig(opts: { workerKey?: string; workerUrl?: string | null; livekit?: boolean } = {}): Promise<Rig> {
  const media = new worker.FakeMedia();
  const logger = new worker.MemoryLogger();
  const w = worker.createVoiceWorker({ media, key: Buffer.from(opts.workerKey ?? SIGNING_KEY), logger });
  const workerUrl = await listen(w.server);
  const link = new VoiceWorkerLink();
  // The console's event route, as the internal controller serves it.
  const controller = new VoiceWorkerEventsController(link);
  const recordingRequests: Rig['recordingRequests'] = [];
  const eventBodies: string[] = [];
  const consoleServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if ((req.url ?? '').startsWith('/api/internal/voice-calls/v1/recording/')) {
        recordingRequests.push({ url: req.url!, authorization: String(req.headers.authorization), contentType: String(req.headers['content-type']), bytes: Buffer.concat(chunks).length });
        res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
        return;
      }
      eventBodies.push(Buffer.concat(chunks).toString('utf8'));
      const m = /^\/api\/internal\/voice-calls\/v1\/([^/]+)\/events$/.exec(req.url ?? '');
      if (!m || req.method !== 'POST') {
        res.writeHead(404).end();
        return;
      }
      const reply = {
        code: 200,
        status(c: number) {
          this.code = c;
          return this;
        },
        header() {
          return this;
        },
        send(body: unknown) {
          res.writeHead(this.code, { 'content-type': 'application/json' }).end(JSON.stringify(body));
          return this;
        },
      };
      controller.events(decodeURIComponent(m[1]!), req.headers.authorization, JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'), reply as never);
    });
  });
  const consoleUrl = await listen(consoleServer);
  const http = new PinnedOutboundHttp();
  const settings = new StaticVoiceSettings({
    ...(opts.livekit === false ? {} : { [LIVEKIT_SETTING_KEYS.livekitUrl]: PROJECT.url, [LIVEKIT_SETTING_KEYS.livekitApiKey]: PROJECT.apiKey }),
    [LIVEKIT_SETTING_KEYS.workerUrl]: opts.workerUrl === null ? null : (opts.workerUrl ?? workerUrl),
    [LIVEKIT_SETTING_KEYS.callbackUrl]: consoleUrl,
  });
  let first: LiveKitCallEngineProvider | null = null;
  return {
    media,
    recordingRequests,
    eventBodies,
    logger,
    link,
    workerUrl,
    provider: () => {
      const p = new LiveKitCallEngineProvider(http, settings, link);
      p.workerKeySource = () => SIGNING_KEY;
      first ??= p;
      return p;
    },
    async close() {
      await w.close();
      await new Promise<void>((resolve) => {
        consoleServer.close(() => resolve());
        consoleServer.closeAllConnections();
      });
    },
  };
}

function deps(over: Partial<CallEngineDeps> = {}): CallEngineDeps {
  return {
    telephony: { provider: 'telnyx', config: { trunkAddress: 'sip.example.test', loginRef: 'voice.telephony_telnyx', callerNumber: '+15555550100', region: null, sipUsername: null }, auth: conformanceAuth('api_key') },
    voiceModel: { provider: 'openai', config: { provider: 'openai', kind: 'speech_to_speech', model: 'invented-live-model', voice: null, language: 'en' }, auth: conformanceAuth('api_key') },
    auth: conformanceAuth('api_key'),
    signal: new AbortController().signal,
    ...over,
  };
}

const brief = (over: Partial<CallBrief> = {}): CallBrief => ({ ...CONFORMANCE_BRIEF, secretLabels: ['Account PIN'], ...over });

async function closedCode(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'resolved';
  } catch (e) {
    return isVoiceError(e) ? `${e.code}${e.reason ? `:${e.reason}` : ''}` : 'not a VoiceError';
  }
}

async function readAll(events: AsyncIterable<CallEvent>): Promise<CallEvent[]> {
  const out: CallEvent[] = [];
  for await (const e of events) out.push(e);
  return out;
}

const until = async (cond: () => boolean, ms = 3_000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('condition not met');
    await new Promise((r) => setTimeout(r, 5));
  }
};

let r: Rig;
afterEach(async () => {
  await r?.close();
});

describe('LiveKitCallEngineProvider: the conformance kit against the voice worker (telephony and model faked)', () => {
  it('passes runCallEngineConformance, alone and next to another engine', async () => {
    r = await rig();
    const problems = await runCallEngineConformance({ make: r.provider, script: (_p, events, end) => void r.media.script(events, end) });
    expect(problems).toEqual([]);
    expect(await runCallEngineConformance({ make: r.provider, others: [new FakeCallEngine()], script: (_p, events, end) => void r.media.script(events, end) })).toEqual([]);
    // The worker placed one dial per placeCall, and never again.
    expect(r.media.dials).toBe(8);
    // The canary (the shared key, the trunk's and the model's keys) is in no log line of the worker.
    expect(r.logger.lines.join('\n')).not.toContain(CONFORMANCE_SECRET);
  });

  it('declares its id, credential, hosts, provisional capabilities and settings, and makes a valid combination with Telnyx and OpenAI', () => {
    const p = new LiveKitCallEngineProvider();
    expect({ id: p.id, label: p.label, credential: p.credential, hosts: [...p.hosts] }).toEqual({ id: 'livekit', label: 'LiveKit', credential: 'api_key', hosts: ['livekit.cloud'] });
    expect(p.capabilities).toEqual({ telephony: ['telnyx'], voiceModels: ['openai'], transfer: true, dtmf: true, voicemailDetection: true, listen: true });
    expect(p.settingFields.map((f) => [f.name, f.required])).toEqual([
      ['livekitUrl', true],
      ['livekitApiKey', true],
      ['workerUrl', false],
      ['callbackUrl', false],
    ]);
    expect(p.keyLabel).toBe('LiveKit API secret');
    // The LiveKit address is accepted as LiveKit shows it; the worker address is never a wss:// one.
    expect(p.settingFields.find((f) => f.name === 'livekitUrl')!.pattern.test('wss://example.livekit.cloud')).toBe(true);
    expect(p.settingFields.find((f) => f.name === 'workerUrl')!.pattern.test('wss://example.livekit.cloud')).toBe(false);
    const lists = { telephony: () => [{ id: 'telnyx' }], voiceModels: () => [{ id: 'openai', languages: ['en', 'es'] }], engines: () => [p] } as never;
    expect(validCombinations(lists)).toEqual([{ telephony: 'telnyx', voiceModel: 'openai', engine: 'livekit', languages: ['en', 'es'], transfer: true, dtmf: true, voicemailDetection: true, listen: true }]);
  });

  it('the worker\'s tool list and outcomes are the console\'s', () => {
    expect([...worker.IN_CALL_TOOL_NAMES]).toEqual([...IN_CALL_TOOL_NAMES]);
    expect(worker.CALL_OUTCOMES).toEqual(['completed', 'no_answer', 'busy', 'voicemail', 'failed', 'transferred', 'stopped', 'unknown']);
  });

  it('signs a request the way the worker checks it', () => {
    const key = Buffer.from('shared-key-invented-0123456789');
    const headers = signWorkerRequest(key, 'POST', '/calls', '{"a":1}');
    expect(worker.verifySignature(key, headers, 'POST', '/calls', '{"a":1}')).toBe(true);
    expect(worker.verifySignature(key, headers, 'POST', '/calls', '{"a":2}')).toBe(false);
    expect(worker.verifySignature(Buffer.from('another-key-0123456789'), headers, 'POST', '/calls', '{"a":1}')).toBe(false);
  });
});

describe('LiveKitCallEngineProvider: a call through the worker', () => {
  it('sends the brief, the fixed tools and the model session; the in-call asks reach the console\'s hooks; the secret appears in no event', async () => {
    r = await rig();
    const SECRET = '5748#';
    const asked: string[] = [];
    const transfers: string[] = [];
    const facts: [string, string][] = [];
    const inCall: InCallHooks = {
      releaseSecret: async (label) => {
        asked.push(label);
        return SecretBytes.from(SECRET);
      },
      transferRequested: (reason) => transfers.push(reason),
      reported: (k, v) => facts.push([k, v]),
    };
    const p = r.provider();
    const handle = await p.placeCall(brief(), deps({ inCall }));
    const all = readAll(handle.events);
    await until(() => r.media.dials === 1);
    const call = r.media.lastCall;
    expect(call.request.tools.map((t) => t.name)).toEqual([...IN_CALL_TOOL_NAMES]);
    call.events.answered();
    expect(await call.callTool('send_dtmf_secret', { label: 'Account PIN' })).toBe('Entered on the keypad.');
    expect(call.dtmf).toEqual([SECRET]);
    expect(asked).toEqual(['Account PIN']);
    await call.callTool('report', { key: 'confirmation_number', value: 'AB123' });
    await call.callTool('transfer_to_owner', { reason: 'A date is asked.' });
    call.events.turn('other', `I see ${SECRET} on the account.`);
    await until(() => transfers.length === 1 && facts.length === 1);
    expect(handle.reported?.()).toEqual({ confirmation_number: 'AB123' });
    expect(transfers).toEqual(['A date is asked.']);
    await handle.hangUp('owner');
    const events = await all;
    expect(events[events.length - 1]).toMatchObject({ type: 'ended', outcome: 'completed' });
    const seen = JSON.stringify(events) + r.logger.lines.join('\n') + r.media.modelMessages.join('\n');
    expect(seen).not.toContain(SECRET);
    expect(seen).not.toContain('5748');
  });

  it('a refused secret (no hook, or the hook says no) sends nothing', async () => {
    r = await rig();
    const handle = await r.provider().placeCall(brief(), deps({ inCall: { releaseSecret: async () => null } }));
    void readAll(handle.events);
    await until(() => r.media.dials === 1);
    r.media.lastCall.events.answered();
    expect(await r.media.lastCall.callTool('send_dtmf_secret', { label: 'Account PIN' })).toMatch(/not available/);
    expect(r.media.lastCall.dtmf).toEqual([]);
    await handle.hangUp('stopped');
  });

  it('a value that is not only digits is refused with its reason: the model hears it cannot be entered by keypad (E64.11)', async () => {
    for (const answer of ['not_keypad', 'hunter2'] as const) {
      r = await rig();
      const handle = await r.provider().placeCall(brief(), deps({ inCall: { releaseSecret: async () => (answer === 'not_keypad' ? 'not_keypad' : SecretBytes.from(answer)) } }));
      const all = readAll(handle.events);
      await until(() => r.media.dials === 1);
      r.media.lastCall.events.answered();
      expect(await r.media.lastCall.callTool('send_dtmf_secret', { label: 'Account PIN' })).toMatch(/cannot be entered by keypad/);
      expect(r.media.lastCall.dtmf).toEqual([]);
      await handle.hangUp('stopped');
      const seen = JSON.stringify(await all) + r.logger.lines.join('\n') + r.media.modelMessages.join('\n');
      expect(seen).not.toContain('hunter2');
      if (answer === 'not_keypad') await r.close();
    }
  });

  it('Join goes to the worker; another number is refused by the worker', async () => {
    r = await rig();
    const handle = await r.provider().placeCall(brief(), deps());
    void readAll(handle.events);
    await until(() => r.media.dials === 1);
    r.media.lastCall.events.answered();
    await handle.join('+15555550199');
    await until(() => r.media.lastCall.transfers.length === 1);
    expect(await closedCode(handle.join('+15555550777'))).toBe('CALL_FAILED:transfer_refused');
    expect(await closedCode(handle.join('911'))).toBe('NUMBER_REFUSED');
    await handle.hangUp('stopped');
  });

  it('Join (E64.12): the owner answers, `ownerJoined` reaches the console\'s hook in order, nothing after it is sent, the end is `transferred`', async () => {
    r = await rig();
    const order: string[] = [];
    const handle = await r.provider().placeCall(brief({ ownerName: 'Pat' }), deps({ inCall: { ownerJoined: () => order.push('owner_joined') } }));
    const events: CallEvent[] = [];
    const all = (async () => {
      for await (const e of handle.events) {
        events.push(e);
        if (e.type === 'status') order.push(e.status);
      }
    })();
    await until(() => r.media.dials === 1);
    const call = r.media.lastCall;
    call.events.answered();
    await handle.join('+15555550199');
    await until(() => order.includes('owner_joined'));
    expect(call.said).toEqual(['One moment, please. I am connecting you with Pat.']);
    expect(call.left).toBe(true);
    expect(order.indexOf('transferring')).toBeLessThan(order.indexOf('owner_joined'));
    call.events.turn('other', 'The owner talks now: marker lilac-otter.');
    call.events.closed('remote_hangup');
    await all;
    expect(events[events.length - 1]).toMatchObject({ type: 'ended', outcome: 'transferred' });
    expect(JSON.stringify(events)).not.toContain('lilac-otter');
  });

  it('Listen in (E64.13): the worker mints a listen-only access; none after the owner joined; none after the end; nothing in a log or an event', async () => {
    r = await rig();
    const handle = await r.provider().placeCall(brief(), deps());
    const events: CallEvent[] = [];
    const all = (async () => {
      for await (const e of handle.events) events.push(e);
    })();
    await until(() => r.media.dials === 1);
    const call = r.media.lastCall;
    call.events.answered();
    const a = await handle.listenLink();
    expect(a).toEqual(call.listeners[0]!.grant);
    expect(call.listeners[0]).toMatchObject({ canSubscribe: true, canPublish: false, hidden: true, dropped: false });
    await handle.join('+15555550199');
    await until(() => call.left);
    expect(call.listeners[0]!.dropped).toBe(true);
    expect(await handle.listenLink()).toBeNull();
    await handle.hangUp('owner');
    await all;
    expect(await handle.listenLink()).toBeNull();
    expect(call.listeners).toHaveLength(1);
    expect(r.logger.lines.join('\n') + JSON.stringify(events)).not.toContain(a!.token);
  });

  it('the run\'s Stop hangs the worker\'s call up', async () => {
    r = await rig();
    const stop = new AbortController();
    const handle = await r.provider().placeCall(brief(), deps({ signal: stop.signal }));
    const all = readAll(handle.events);
    await until(() => r.media.dials === 1);
    r.media.lastCall.events.answered();
    stop.abort();
    const events = await all;
    expect(events[events.length - 1]).toMatchObject({ type: 'ended', outcome: 'stopped' });
    expect(r.media.lastCall.hungUp).toBe(true);
  });
});

describe('LiveKitCallEngineProvider: refusals before anything is dialled', () => {
  it('no key, Stop already pushed, a refused number, another combination, no worker address', async () => {
    r = await rig();
    const p = r.provider();
    expect(await closedCode(p.placeCall(brief(), deps({ auth: { kind: 'none' } })))).toBe('NOT_CONFIGURED:no_key');
    expect(await closedCode(p.placeCall(brief(), deps({ signal: AbortSignal.abort() })))).toBe('STOPPED');
    expect(await closedCode(p.placeCall(brief({ to: '911' }), deps()))).toBe('NUMBER_REFUSED');
    const d = deps();
    expect(await closedCode(p.placeCall(brief(), { ...d, telephony: { ...d.telephony, provider: 'twilio' } }))).toBe('NOT_CONFIGURED:combination');
    expect(await closedCode(p.placeCall(brief(), deps({ voiceModel: { ...d.voiceModel, auth: { kind: 'none' } } })))).toBe('NOT_CONFIGURED:model_key');
    await r.close();
    // No LiveKit URL or API key on the page; no signing key in the deployment.
    r = await rig({ livekit: false });
    expect(await closedCode(r.provider().placeCall(brief(), deps()))).toBe('NOT_CONFIGURED:livekit');
    await r.close();
    r = await rig();
    const noKey = r.provider();
    noKey.workerKeySource = () => undefined;
    expect(await closedCode(noKey.placeCall(brief(), deps()))).toBe('NOT_CONFIGURED:worker_key');
    expect(r.media.dials).toBe(0);
  });

  it('with no worker address set, it uses the bundled worker\'s (http://voice-worker:8080)', async () => {
    const p = new LiveKitCallEngineProvider(undefined, new StaticVoiceSettings({}));
    expect(await p.settings()).toEqual({ livekitUrl: null, livekitApiKey: null, workerUrl: 'http://voice-worker:8080', callbackUrl: 'http://api:3000' });
  });

  it('a worker that is down is PROVIDER_UNREACHABLE; a worker with another key is NOT_CONFIGURED; a worker without LiveKit of its own dials with the page\'s project', async () => {
    r = await rig({ workerUrl: 'http://127.0.0.1:9' });
    expect(await closedCode(r.provider().placeCall(brief(), deps()))).toBe('PROVIDER_UNREACHABLE:worker');
    await r.close();
    r = await rig({ workerKey: 'another-key-invented-0123456789' });
    expect(await closedCode(r.provider().placeCall(brief(), deps()))).toBe('NOT_CONFIGURED:key_refused');
    await r.close();
    r = await rig();
    r.media.configured = false;
    const h = await r.provider().placeCall(brief(), deps());
    void readAll(h.events);
    await until(() => r.media.dials === 1);
    expect((r.media.lastCall.request as unknown as { livekit: unknown }).livekit).toEqual({ ...PROJECT, apiSecret: CONFORMANCE_SECRET });
    await h.hangUp('stopped');
  });

  it('a second placeCall of the same call is a second, separate worker call (the redial rule is the runner\'s: E64.10)', async () => {
    r = await rig();
    const p = r.provider();
    const a = await p.placeCall(brief(), deps());
    const b = await p.placeCall(brief(), deps());
    void readAll(a.events);
    void readAll(b.events);
    await until(() => r.media.dials === 2);
    await a.hangUp('stopped');
    await b.hangUp('stopped');
  });
});

describe('sipLoginOf: the trunk login the worker gets (#1608)', () => {
  const config = { trunkAddress: 'sip.telnyx.com', loginRef: 'voice.telephony_telnyx', callerNumber: '+15555550100', region: null, sipUsername: 'hexactra-livekit' };
  it('sends the SIP login set beside the API key, and never the API key', () => {
    const out = sipLoginOf({ provider: 'telnyx', config, auth: conformanceAuth('api_key'), sipLogin: { kind: 'sip_login', username: 'hexactra-livekit', password: SecretBytes.from('sip-password-0123') } });
    expect(out).toEqual({ kind: 'sip_login', username: 'hexactra-livekit', password: 'sip-password-0123' });
    expect(JSON.stringify(out)).not.toContain(CONFORMANCE_SECRET);
  });
  it('sends none without a login, or with a wiped password', () => {
    expect(sipLoginOf({ provider: 'telnyx', config, auth: conformanceAuth('api_key') })).toEqual({ kind: 'none' });
    const password = SecretBytes.from('sip-password-0123');
    password.wipe();
    expect(sipLoginOf({ provider: 'telnyx', config, auth: conformanceAuth('api_key'), sipLogin: { kind: 'sip_login', username: 'u', password } })).toEqual({ kind: 'none' });
  });
  it("a provider whose own credential is a SIP login keeps it", () => {
    expect(sipLoginOf({ provider: 'x', config, auth: { kind: 'sip_login', username: 'own', password: SecretBytes.from('own-password-1') } })).toEqual({ kind: 'sip_login', username: 'own', password: 'own-password-1' });
  });
});

describe('LiveKitCallEngineProvider.diagnose', () => {
  const summary = (s: { id: string; status: string; code: string | null }[]) => s.map((x) => `${x.id}:${x.status}:${x.code ?? '-'}`);

  it('passes every stage with the worker up and the page\'s LiveKit project answering', async () => {
    r = await rig();
    expect(summary(await r.provider().diagnose(conformanceAuth('api_key'), new AbortController().signal))).toEqual(['credential:pass:-', 'settings:pass:-', 'worker_key:pass:-', 'worker:pass:-', 'livekit:pass:-', 'livekit_join:pass:-']);
    // The worker was asked about exactly the page's project, and logged no secret.
    expect((r.media as unknown as { checked: unknown[] }).checked).toEqual([{ ...PROJECT, apiSecret: CONFORMANCE_SECRET }]);
    expect(r.logger.lines.join('\n')).not.toContain(CONFORMANCE_SECRET);
    expect(r.media.dials).toBe(0);
  });

  it('names what is missing or failing, stage by stage', async () => {
    const live = new AbortController().signal;
    r = await rig();
    (r.media as unknown as { checkResult: string }).checkResult = 'auth_refused';
    expect(summary(await r.provider().diagnose(conformanceAuth('api_key'), live))).toEqual(['credential:pass:-', 'settings:pass:-', 'worker_key:pass:-', 'worker:pass:-', 'livekit:fail:LIVEKIT_KEY_REFUSED', 'livekit_join:skipped:-']);
    (r.media as unknown as { checkResult: string }).checkResult = 'unreachable';
    expect(summary(await r.provider().diagnose(conformanceAuth('api_key'), live)).at(-2)).toBe('livekit:fail:LIVEKIT_UNREACHABLE');
    // LiveKit's API answered but joining a test room failed (#1600): the join stage names it.
    (r.media as unknown as { checkResult: string }).checkResult = 'join_failed';
    expect(summary(await r.provider().diagnose(conformanceAuth('api_key'), live)).slice(-2)).toEqual(['livekit:pass:-', 'livekit_join:fail:LIVEKIT_JOIN_FAILED']);
    (r.media as unknown as { checkResult: string }).checkResult = 'no_certificates';
    expect(summary(await r.provider().diagnose(conformanceAuth('api_key'), live)).slice(-2)).toEqual(['livekit:pass:-', 'livekit_join:fail:WORKER_NO_CERTIFICATES']);
    // No secret saved: the worker is still checked, LiveKit is not.
    expect(summary(await r.provider().diagnose({ kind: 'none' }, live))).toEqual(['credential:fail:NOT_CONFIGURED', 'settings:pass:-', 'worker_key:pass:-', 'worker:pass:-', 'livekit:skipped:-', 'livekit_join:skipped:-']);
    const noKey = r.provider();
    noKey.workerKeySource = () => '';
    // Without a key the worker is still probed (its unsigned /health), so the report says it runs (#1593).
    expect(summary(await noKey.diagnose(conformanceAuth('api_key'), live))).toEqual(['credential:pass:-', 'settings:pass:-', 'worker_key:fail:WORKER_KEY_MISSING', 'worker:pass:-', 'livekit:skipped:-', 'livekit_join:skipped:-']);
    await r.close();
    r = await rig({ livekit: false });
    expect(summary(await r.provider().diagnose(conformanceAuth('api_key'), live))).toEqual(['credential:pass:-', 'settings:fail:LIVEKIT_NOT_CONFIGURED', 'worker_key:pass:-', 'worker:pass:-', 'livekit:skipped:-', 'livekit_join:skipped:-']);
    await r.close();
    r = await rig({ workerKey: 'another-key-invented-0123456789' });
    expect(summary(await r.provider().diagnose(conformanceAuth('api_key'), live))).toEqual(['credential:pass:-', 'settings:pass:-', 'worker_key:pass:-', 'worker:fail:WORKER_KEY_REFUSED', 'livekit:skipped:-', 'livekit_join:skipped:-']);
    await r.close();
    r = await rig({ workerUrl: 'http://127.0.0.1:9' });
    expect(summary(await r.provider().diagnose(conformanceAuth('api_key'), live))).toEqual(['credential:pass:-', 'settings:pass:-', 'worker_key:pass:-', 'worker:fail:WORKER_UNREACHABLE', 'livekit:skipped:-', 'livekit_join:skipped:-']);
  });
});

describe('VoiceWorkerLink: the event line', () => {
  it('takes the per-call token only, and items in order', () => {
    const link = new VoiceWorkerLink();
    const ch = link.open('call-1')!;
    expect(link.open('call-1')).toBeNull();
    const ev = (seq: number) => ({ callId: 'call-1', seq, item: { kind: 'event', event: { type: 'status', status: 'dialing', at: new Date().toISOString() } } });
    expect(link.deliver('nope', `Bearer ${ch.token}`, ev(1)).status).toBe(404);
    expect(link.deliver('call-1', 'Bearer wrong', ev(1)).status).toBe(401);
    expect(link.deliver('call-1', undefined, ev(1)).status).toBe(401);
    expect(link.deliver('call-1', `Bearer ${ch.token}`, ev(1))).toEqual({ status: 200, body: { ack: 1 } });
    expect(link.deliver('call-1', `Bearer ${ch.token}`, ev(1))).toEqual({ status: 200, body: { ack: 1 } });
    expect(link.deliver('call-1', `Bearer ${ch.token}`, ev(3))).toEqual({ status: 409, body: { ack: 1, expected: 2 } });
    expect(link.deliver('call-1', `Bearer ${ch.token}`, { callId: 'call-1', ping: true, lastSeq: 1 })).toEqual({ status: 200, body: { ack: 1 } });
    ch.requestHangup('stopped');
    expect(link.deliver('call-1', `Bearer ${ch.token}`, ev(2))).toEqual({ status: 200, body: { ack: 2, hangup: 'stopped' } });
  });

  it('ends its items when the worker is silent too long (an outcome the console does not know)', async () => {
    const ch = new WorkerCallChannel('c', () => undefined);
    const items: unknown[] = [];
    const t0 = Date.now();
    for await (const i of ch.items(100)) items.push(i);
    expect(items).toEqual([]);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(90);
  });

  it('the controller answers with no-store and the link\'s status', () => {
    const link = new VoiceWorkerLink();
    const sent: { status?: number; headers: Record<string, string>; body?: unknown } = { headers: {} };
    const reply = {
      status(c: number) {
        sent.status = c;
        return this;
      },
      header(k: string, v: string) {
        sent.headers[k] = v;
        return this;
      },
      send(b: unknown) {
        sent.body = b;
        return this;
      },
    };
    new VoiceWorkerEventsController(link).events('../etc', undefined, {}, reply as never);
    expect(sent).toEqual({ status: 404, headers: { 'cache-control': 'no-store' }, body: { code: 'not_found' } });
  });
});

describe('LiveKitCallEngineProvider: call audio (E64.19)', () => {
  const HANDLE_TOKEN = 'recording-handle-invented-0123456789abcdef';

  it('without a handle from the console the worker neither announces nor records, even when the brief says record', async () => {
    r = await rig();
    const p = r.provider();
    const asked: string[] = [];
    p.recordings = { handle: async (callId) => (asked.push(callId), null) };
    const handle = await p.placeCall(brief({ record: true }), deps());
    void readAll(handle.events);
    await until(() => r.media.dials === 1);
    r.media.lastCall.events.answered();
    await new Promise((res) => setTimeout(res, 30));
    expect(asked).toEqual([CONFORMANCE_BRIEF.callId]);
    expect(r.media.lastCall.said).toEqual([]);
    expect(r.media.lastCall.recordingStarted).toBe(false);
    await handle.hangUp('owner');
    expect(r.recordingRequests).toEqual([]);
  });

  it('a brief without record never asks for a handle', async () => {
    r = await rig();
    const p = r.provider();
    const asked: string[] = [];
    p.recordings = { handle: async (callId) => (asked.push(callId), { url: 'http://unused.example.test', token: HANDLE_TOKEN }) };
    const handle = await p.placeCall(brief({ record: false }), deps());
    void readAll(handle.events);
    await until(() => r.media.dials === 1);
    await handle.hangUp('owner');
    expect(asked).toEqual([]);
  });

  it('with a handle: the announcement first, then the audio goes to the console by that handle only, never on the event line', async () => {
    r = await rig();
    const p = r.provider();
    const settings = await p.settings();
    p.recordings = { handle: async () => ({ url: `${settings.callbackUrl}/api/internal/voice-calls/v1/recording`, token: HANDLE_TOKEN }) };
    const handle = await p.placeCall(brief({ record: true }), deps());
    const all = readAll(handle.events);
    await until(() => r.media.dials === 1);
    const call = r.media.lastCall;
    call.events.answered();
    await until(() => call.recordingStarted);
    expect(call.said[0]).toBe(worker.FIXED_LINES.en!.recording);
    call.audio(Buffer.alloc(worker.RECORDING_PART_BYTES + 640, 3));
    await handle.hangUp('owner');
    const events = await all;
    const firstAgent = events.find((e) => e.type === 'turn' && e.speaker === 'agent');
    expect(firstAgent).toMatchObject({ text: worker.FIXED_LINES.en!.recording });
    await until(() => r.recordingRequests.some((q) => q.url.endsWith('/complete')));
    expect(r.recordingRequests.map((q) => q.url)).toEqual([
      '/api/internal/voice-calls/v1/recording/parts/0',
      '/api/internal/voice-calls/v1/recording/parts/1',
      '/api/internal/voice-calls/v1/recording/complete',
    ]);
    expect(r.recordingRequests.every((q) => q.authorization === `Bearer ${HANDLE_TOKEN}`)).toBe(true);
    expect(r.recordingRequests[0]!.contentType).toMatch(/^multipart\/form-data/);
    expect(r.recordingRequests[0]!.bytes).toBeGreaterThan(worker.RECORDING_PART_BYTES);
    // The event line never carries the handle or the audio.
    expect(r.eventBodies.join('\n')).not.toContain(HANDLE_TOKEN);
    expect(Math.max(...r.eventBodies.map((b) => b.length))).toBeLessThan(5_000);
  });
});
