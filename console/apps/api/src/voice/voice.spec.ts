// The voice provider layer (E64.4, #1507): the fakes pass their conformance kits, the kits fire on broken providers, and the registry,
// the capability table, the event guard, the errors and the key resolution behave as `voice.registry.ts` and friends say.
import { Test } from '@nestjs/testing';

import { SecretBytes } from '../secrets/secrets-provider.port';
import type { ServiceCredentialPort } from '../service-credentials/service-credential.port';
import { ServiceCredentialRegistry } from '../service-credentials/service-credential.registry';
import type { CallEngineProvider, CallHandle } from './engine/call-engine-provider';
import type { TelephonyProvider } from './telephony/telephony-provider';
import { FakeCallEngine } from './testing/fake-call-engine';
import { FakeTelephony } from './testing/fake-telephony';
import { FakeVoiceModel } from './testing/fake-voice-model';
import { CONFORMANCE_SECRET, runCallEngineConformance, runTelephonyConformance, runVoiceModelConformance, type CallEngineConformanceHarness } from './testing/voice-conformance';
import { VoiceCredentials, voiceCredentialRef, wipeVoiceAuth } from './voice.auth';
import { isValidCombination, validCombinations } from './voice.capabilities';
import { guardCallEvents, type CallEvent } from './voice.events';
import { isVoiceError, toVoiceError, VOICE_ERROR_CODES, VoiceError } from './voice.errors';
import { CALL_ENGINE_PROVIDERS, TELEPHONY_PROVIDERS, VOICE_MODEL_PROVIDERS, VoiceProviderRegistry } from './voice.registry';

const engineHarness = (make: () => FakeCallEngine): CallEngineConformanceHarness => ({ make, script: (p, events, end) => void (p as FakeCallEngine).script(events, end) });

async function collect(it: AsyncIterable<CallEvent>): Promise<CallEvent[]> {
  const out: CallEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

async function* from(events: unknown[], fail = false): AsyncGenerator<unknown> {
  for (const e of events) yield e;
  if (fail) throw new Error('worker said: secret stuff at +15555550123');
}

const at = '2026-12-14T10:00:00.000Z';

describe('the voice fakes pass their conformance kits', () => {
  it('telephony: api_key and sip_login', async () => {
    expect(await runTelephonyConformance({ make: () => new FakeTelephony() })).toEqual([]);
    expect(await runTelephonyConformance({ make: () => new FakeTelephony('fake_sip', undefined, 'sip_login') })).toEqual([]);
  });

  it('voice model: both languages, English only, the AI service credential, chained', async () => {
    expect(await runVoiceModelConformance({ make: () => new FakeVoiceModel() })).toEqual([]);
    expect(await runVoiceModelConformance({ make: () => new FakeVoiceModel('fake_en', ['en']) })).toEqual([]);
    expect(await runVoiceModelConformance({ make: () => new FakeVoiceModel('fake_ai', ['es', 'en'], 'chained', 'ai_service') })).toEqual([]);
  });

  it('call engine: every capability, none, and no credential', async () => {
    expect(await runCallEngineConformance(engineHarness(() => new FakeCallEngine()))).toEqual([]);
    expect(await runCallEngineConformance(engineHarness(() => new FakeCallEngine('fake_bare', { transfer: false, dtmf: false, voicemailDetection: false, listen: false })))).toEqual([]);
    expect(await runCallEngineConformance(engineHarness(() => new FakeCallEngine('fake_open', {}, 'none')))).toEqual([]);
  });
});

describe('the conformance kits fire on a broken provider', () => {
  it('telephony: a bad id, no host, a leaked key, a provider message, a returned config without a key, a stage with text', async () => {
    class Broken extends FakeTelephony {
      override async dialConfig(auth: Parameters<TelephonyProvider['dialConfig']>[0]) {
        if (auth.kind === 'none') return { trunkAddress: 'sip.example.test', loginRef: null, callerNumber: '5550100', region: null, sipUsername: null };
        const key = auth.kind === 'api_key' ? auth.key.expose((b) => b.toString('utf8')) : '';
        return { trunkAddress: 'sip.example.test', loginRef: key, callerNumber: '+15555550100', region: null, sipUsername: null };
      }
      override async diagnose() {
        return [{ id: 'network', status: 'fail' as const, code: 'Connection refused by 10.0.0.1', remedy: null, ms: 3 }];
      }
    }
    const broken = new Broken('Bad-Id');
    (broken as { hosts: readonly string[] }).hosts = [];
    const problems = await runTelephonyConformance({ make: () => broken });
    expect(problems.join('\n')).toMatch(/does not match/);
    expect(problems.join('\n')).toMatch(/hosts is empty/);
    expect(problems.join('\n')).toMatch(/dialConfig: carries the secret/);
    expect(problems.join('\n')).toMatch(/without a key: returned instead of throwing/);
    expect(problems.join('\n')).toMatch(/not codes, counts and timings only/);

    class Throws extends FakeTelephony {
      override async dialConfig(): Promise<never> {
        throw new Error('401 Unauthorized: key conformance-canary');
      }
    }
    const thrown = await runTelephonyConformance({ make: () => new Throws() });
    expect(thrown.join('\n')).toMatch(/not a closed VoiceError/);
  });

  it('telephony and voice model: an id used twice in a kind, an unstable id', async () => {
    expect(await runTelephonyConformance({ make: () => new FakeTelephony(), others: [new FakeTelephony()] })).toContain('telephony: id "fake_telephony" is already used by another provider of its kind');
    let n = 0;
    expect(await runVoiceModelConformance({ make: () => new FakeVoiceModel(`fake_${(n += 1)}`) })).toContain('voice model: id is not stable');
  });

  it('voice model: a session for an undeclared language, a secret in the session', async () => {
    class Lenient extends FakeVoiceModel {
      override sessionConfig(req: Parameters<FakeVoiceModel['sessionConfig']>[0]) {
        const key = req.auth.kind === 'api_key' ? req.auth.key.expose((b) => b.toString('utf8')) : 'x';
        return { provider: this.id, kind: this.kind, model: key, voice: null, language: req.language };
      }
    }
    const problems = (await runVoiceModelConformance({ make: () => new Lenient('fake_lenient', ['en']) })).join('\n');
    expect(problems).toMatch(/\(es\): returned a session for a language it does not declare/);
    expect(problems).toMatch(/\(en\): carries the secret/);
  });

  it('call engine: events not guarded (two answered, two ended), a placeCall that ignores a missing key', async () => {
    class Unguarded extends FakeCallEngine {
      override async placeCall(): Promise<CallHandle> {
        const events: CallEvent[] = [
          { type: 'status', status: 'answered', at },
          { type: 'status', status: 'answered', at },
          { type: 'ended', outcome: 'completed', at },
          { type: 'ended', outcome: 'failed', at },
        ];
        return { events: (async function* () { yield* events; })(), hangUp: async () => undefined, join: async () => undefined, listenLink: async () => null };
      }
    }
    const problems = (await runCallEngineConformance(engineHarness(() => new Unguarded('fake_unguarded')))).join('\n');
    expect(problems).toMatch(/answered 2 times/);
    expect(problems).toMatch(/2 ended events, not exactly one/);
    expect(problems).toMatch(/placeCall without a key: returned instead of throwing/);
  }, 20_000);
});

describe('guardCallEvents', () => {
  it('passes a well-formed call unchanged', async () => {
    const events: CallEvent[] = [
      { type: 'status', status: 'dialing', at },
      { type: 'turn', speaker: 'other', text: 'Hello', at },
      { type: 'cost', usd: 0.01, seconds: 12 },
      { type: 'ended', outcome: 'completed', at },
    ];
    expect(await collect(guardCallEvents(from(events)))).toEqual(events);
  });

  it('drops a second answered, malformed events and everything after ended; caps a long turn', async () => {
    const out = await collect(
      guardCallEvents(
        from([
          { type: 'status', status: 'answered', at },
          { type: 'status', status: 'answered', at },
          { type: 'status', status: 'flying', at },
          { type: 'cost', usd: -1, seconds: 1 },
          { type: 'turn', speaker: 'other', text: 'a'.repeat(2500), at },
          { type: 'ended', outcome: 'busy', at },
          { type: 'turn', speaker: 'other', text: 'late', at },
        ]),
      ),
    );
    expect(out.map((e) => e.type)).toEqual(['status', 'turn', 'ended']);
    expect((out[1] as { text: string }).text).toHaveLength(2000);
  });

  it('a source that stops or throws without ended ends unknown, never with its error text; stopped when we hung up for Stop', async () => {
    const dropped = await collect(guardCallEvents(from([{ type: 'status', status: 'dialing', at }], true), { now: () => new Date(at) }));
    expect(dropped.at(-1)).toEqual({ type: 'ended', outcome: 'unknown', at, error: 'OUTCOME_UNKNOWN' });
    expect(JSON.stringify(dropped)).not.toMatch(/secret|5550123/);
    const stopped = await collect(guardCallEvents(from([]), { now: () => new Date(at), hungUp: () => 'stopped' }));
    expect(stopped).toEqual([{ type: 'ended', outcome: 'stopped', at }]);
    const limit = await collect(guardCallEvents(from([]), { now: () => new Date(at), hungUp: () => 'limit_reached' }));
    expect(limit).toEqual([{ type: 'ended', outcome: 'completed', at }]);
  });
});

describe('the fake call engine is scriptable', () => {
  const deps = (signal = new AbortController().signal) => ({
    telephony: { provider: 'fake_telephony', config: { trunkAddress: 'sip.example.test', loginRef: null, callerNumber: '+15555550100', region: null, sipUsername: null }, auth: { kind: 'none' as const } },
    voiceModel: { provider: 'fake_voice_model', config: { provider: 'fake_voice_model', kind: 'speech_to_speech' as const, model: 'm', voice: null, language: 'en' as const }, auth: { kind: 'none' as const } },
    auth: { kind: 'api_key' as const, key: SecretBytes.from('k-12345678') },
    signal,
  });
  const brief = { callId: 'c1', to: '+15555550123', language: 'en' as const, goal: 'g', facts: {}, instructions: '', limits: { maxMinutes: 30, maxHoldMinutes: 20 }, transferNumber: null, record: false };

  it('emits a scripted list of events and records the call', async () => {
    const engine = new FakeCallEngine().script([{ type: 'status', status: 'voicemail', at }, { type: 'ended', outcome: 'voicemail', at }]);
    const h = await engine.placeCall(brief, deps());
    expect(await collect(h.events)).toEqual([{ type: 'status', status: 'voicemail', at }, { type: 'ended', outcome: 'voicemail', at }]);
    expect(engine.calls).toHaveLength(1);
    expect(engine.calls[0]!.telephony).toBe('fake_telephony');
  });

  it('failNext throws a closed code and dials nothing; a number that is not E.164 is refused', async () => {
    const engine = new FakeCallEngine().failNext('PROVIDER_UNREACHABLE');
    await expect(engine.placeCall(brief, deps())).rejects.toMatchObject({ code: 'PROVIDER_UNREACHABLE' });
    await expect(engine.placeCall({ ...brief, to: '911' }, deps())).rejects.toMatchObject({ code: 'NUMBER_REFUSED' });
    expect(engine.calls).toHaveLength(0);
  });
});

describe('VoiceError', () => {
  it('has a closed code as its message and drops a reason that is not a closed one', () => {
    const e = new VoiceError('CALL_FAILED', { reason: 'Busy here, call +1 555', httpStatus: 486 });
    expect(e.message).toBe('CALL_FAILED');
    expect(e.reason).toBeUndefined();
    expect(e.httpStatus).toBe(486);
    expect(isVoiceError(e)).toBe(true);
    expect(new VoiceError('NOT_A_CODE' as never).code).toBe('PROVIDER_UNREACHABLE');
  });

  it('toVoiceError never reads a foreign message', () => {
    const e = toVoiceError(new Error('provider said: key sk-123 refused'));
    expect(e.code).toBe('PROVIDER_UNREACHABLE');
    expect(e.message).toBe('PROVIDER_UNREACHABLE');
    expect(toVoiceError('x', 'OUTCOME_UNKNOWN').code).toBe('OUTCOME_UNKNOWN');
    expect(VOICE_ERROR_CODES).toEqual(['VOICE_OFF', 'NOT_CONFIGURED', 'PROVIDER_UNREACHABLE', 'NUMBER_REFUSED', 'CALL_FAILED', 'OUTCOME_UNKNOWN', 'STOPPED', 'LIMIT_REACHED']);
  });
});

describe('VoiceProviderRegistry and the capability table', () => {
  it('ships with Telnyx, OpenAI and LiveKit, one line each (each real one is a one-line issue)', () => {
    expect(TELEPHONY_PROVIDERS.map((c) => c.name)).toEqual(['TelnyxTelephonyProvider']);
    expect(VOICE_MODEL_PROVIDERS.map((c) => c.name)).toEqual(['OpenAiVoiceModelProvider']);
    expect(CALL_ENGINE_PROVIDERS.map((c) => c.name)).toEqual(['LiveKitCallEngineProvider']);
    const empty = new VoiceProviderRegistry();
    expect(validCombinations(empty)).toEqual([]);
  });

  it('registers by kind, with the service credential voice.<kind>_<id> for a provider with a secret', () => {
    const credentials = new ServiceCredentialRegistry();
    const r = new VoiceProviderRegistry(credentials);
    r.registerTelephony(new FakeTelephony());
    r.registerVoiceModel(new FakeVoiceModel('fake_voice_model', ['en', 'es'], 'speech_to_speech', 'ai_service'));
    r.registerEngine(new FakeCallEngine());
    expect(r.ids('telephony')).toEqual(['fake_telephony']);
    expect(r.getVoiceModel('fake_voice_model')?.label).toBe('Fake voice model fake_voice_model');
    expect(r.getEngine('nope')).toBeNull();
    expect(credentials.list().map((c) => `${c.ref.service}.${c.ref.name}`)).toEqual(['voice.engine_fake_engine', 'voice.telephony_fake_telephony']);
    expect(credentials.get(voiceCredentialRef('telephony', 'fake_telephony'))?.label).toBe('Fake telephony fake_telephony key');
  });

  it('refuses a malformed id, an id twice in a kind and a provider without hosts; the same id in two kinds is fine', () => {
    const r = new VoiceProviderRegistry();
    expect(() => r.registerTelephony(new FakeTelephony('Telnyx'))).toThrow(/malformed/);
    r.registerTelephony(new FakeTelephony('shared'));
    expect(() => r.registerTelephony(new FakeTelephony('shared'))).toThrow(/already registered/);
    expect(() => r.registerEngine(new FakeCallEngine('shared'))).not.toThrow();
    const hostless = new FakeVoiceModel('hostless');
    (hostless as { hosts: readonly string[] }).hosts = [];
    expect(() => r.registerVoiceModel(hostless)).toThrow(/no host/);
  });

  it('registers the listed classes from the module at boot', async () => {
    const tel = new FakeTelephony();
    const mod = await Test.createTestingModule({ providers: [VoiceProviderRegistry, { provide: FakeTelephony, useValue: tel }] }).compile();
    const r = mod.get(VoiceProviderRegistry);
    r.registerListed({ telephony: [FakeTelephony], voiceModels: [], engines: [] });
    expect(r.getTelephony('fake_telephony')).toBe(tel);
  });

  it('validCombinations: only registered providers the engine names, with its capabilities and the model languages', () => {
    const r = new VoiceProviderRegistry();
    r.registerTelephony(new FakeTelephony());
    r.registerTelephony(new FakeTelephony('other_telephony'));
    r.registerVoiceModel(new FakeVoiceModel('fake_voice_model', ['es']));
    r.registerEngine(new FakeCallEngine('fake_engine', { telephony: ['fake_telephony', 'missing'], voiceModels: ['fake_voice_model'], listen: false }));
    expect(validCombinations(r)).toEqual([{ telephony: 'fake_telephony', voiceModel: 'fake_voice_model', engine: 'fake_engine', languages: ['es'], transfer: true, dtmf: true, voicemailDetection: true, listen: false }]);
    expect(isValidCombination(r, { telephony: 'other_telephony', voiceModel: 'fake_voice_model', engine: 'fake_engine' })).toBe(false);
    expect(isValidCombination(r, { telephony: 'fake_telephony', voiceModel: 'fake_voice_model', engine: 'fake_engine' })).toBe(true);
  });
});

describe('VoiceCredentials', () => {
  it('resolves voice.<kind>_<id> through the service credentials port, and nothing without it', async () => {
    const asked: unknown[] = [];
    const port = { resolve: async (ref: unknown, who: unknown) => (asked.push({ ref, who }), { tier: 'user' as const, value: SecretBytes.from(CONFORMANCE_SECRET) }) } as unknown as ServiceCredentialPort;
    const secret = await new VoiceCredentials(port).resolve('telephony', 'telnyx', { userId: 'u1', orgId: null });
    expect(secret?.expose((b) => b.toString('utf8'))).toBe(CONFORMANCE_SECRET);
    expect(asked).toEqual([{ ref: { service: 'voice', name: 'telephony_telnyx' }, who: { userId: 'u1', orgId: null } }]);
    expect(await new VoiceCredentials().resolve('engine', 'livekit', { userId: 'u1', orgId: null })).toBeNull();
    const auth = { kind: 'sip_login' as const, username: 'u', password: secret! };
    wipeVoiceAuth(auth);
    expect(secret!.wiped).toBe(true);
  });
});

// A type-level check: a fake is assignable to its interface.
const _engine: CallEngineProvider = new FakeCallEngine();
void _engine;
