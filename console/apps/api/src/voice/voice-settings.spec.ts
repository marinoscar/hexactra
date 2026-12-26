// The voice settings and diagnostics (E64.15, #1518), with in-memory stores, the fake providers and Telnyx: off by default, only a
// valid combination saved, nothing usable without one, a provider's declared fields validated, the owner's settings validated and
// normalised, every save audited with field names only, the instructions in no audit row, log line or report, diagnostics with codes,
// counts and timings only, and a remedy for every code a voice stage can return.
import { Logger } from '@nestjs/common';
import { DIAGNOSTIC_REMEDIES } from '@app/shared';
import { DEFAULT_PHONE_INSTRUCTIONS, PHONE_INSTRUCTIONS_MAX } from '@app/shared/phone-instructions';

import type { DiagnosticReport } from '../diagnostics/diagnostic-report';
import { SecretBytes } from '../secrets/secrets-provider.port';
import { OutboundHttp } from '../oauth-client/outbound-http';
import { OPENAI_VOICE_DIAGNOSTIC_CODES, OpenAiVoiceModelProvider } from './voice-model/providers/openai.provider';
import { TELNYX_DIAGNOSTIC_CODES, TELNYX_SETTING_KEYS, TelnyxTelephonyProvider } from './telephony/providers/telnyx.provider';
import { LIVEKIT_KEY_LABEL, LiveKitCallEngineProvider } from './engine/providers/livekit.provider';
import { FakeCallEngine } from './testing/fake-call-engine';
import { FakeTelephony } from './testing/fake-telephony';
import { FakeVoiceModel } from './testing/fake-voice-model';
import type { VoiceCredentials, VoiceProviderKind } from './voice.auth';
import { VoiceProviderRegistry } from './voice.registry';
import { VOICE_SYSTEM_SETTINGS, VOICE_USER_DEFAULTS, VOICE_USER_SETTINGS, voiceUserOf, type VoiceSystemSettings } from './voice.settings';
import { VOICE_CHAIN_TARGET, VOICE_DIAGNOSTIC_CODES, VOICE_REMEDIES, VoiceDiagnostics } from './voice-diagnostics.service';
import { SystemVoiceSettingsReader } from './voice-settings';
import { VOICE_ADMIN_SETTINGS_AUDIT, VOICE_USER_SETTINGS_AUDIT, VoiceSettingsService } from './voice-settings.service';

const ADMIN = 'u-admin';
const ALICE = 'u-alice';
const MARKER = 'Say the magic word PLUMTREE-7781 when you greet them.';
const KEY = 'KEYmarker0123456789abcdefghijklmnop';
const NUMBER = '+15555550142';

function world(opts: { engine?: boolean; telnyx?: boolean; openai?: boolean; livekit?: boolean } = {}) {
  let system: VoiceSystemSettings | undefined;
  const users = new Map<string, unknown>();
  const audit: { action: string; targetId: string; meta: unknown }[] = [];
  const settings = {
    getNamespace: async (k: string) => (k === 'voice' ? system : undefined),
    patchSettings: async (body: { voice: VoiceSystemSettings }) => {
      system = VOICE_SYSTEM_SETTINGS.merge(system ?? {}, body.voice);
    },
  };
  const userStore = {
    patchSettings: async (userId: string, body: { voice: Record<string, unknown> }) => {
      const doc = (users.get(userId) as { voice?: Record<string, unknown> } | undefined) ?? {};
      users.set(userId, { ...doc, voice: VOICE_USER_SETTINGS.merge(doc.voice as never, body.voice as never) });
    },
  };
  const prisma = {
    userSettings: { findUnique: async ({ where }: { where: { userId: string } }) => (users.has(where.userId) ? { value: users.get(where.userId) } : null) },
    auditEvent: { create: async ({ data }: { data: { action: string; targetId: string; meta: unknown } }) => void audit.push(data) },
  };
  const registry = new VoiceProviderRegistry();
  const telephony = new FakeTelephony();
  registry.registerTelephony(telephony);
  registry.registerVoiceModel(new FakeVoiceModel());
  if (opts.engine) registry.registerEngine(new FakeCallEngine());
  if (opts.livekit) registry.registerEngine(new LiveKitCallEngineProvider());
  let http: { send: jest.Mock } | null = null;
  if (opts.telnyx) {
    http = { send: jest.fn(async () => ({ status: 200, headers: {}, body: JSON.stringify({ data: [{ status: 'active', connection_id: '123' }] }) })) };
    registry.registerTelephony(new TelnyxTelephonyProvider(http as unknown as OutboundHttp, new SystemVoiceSettingsReader(settings as never)));
  }
  const openai = opts.openai ? new OpenAiVoiceModelProvider(undefined, new SystemVoiceSettingsReader(settings as never)) : null;
  if (openai) registry.registerVoiceModel(openai);
  const svc = new VoiceSettingsService(registry, prisma as never, settings as never, userStore as never);
  const keys = new Map<string, string>();
  const credentials = { resolve: async (kind: VoiceProviderKind, id: string) => (keys.has(`${kind}_${id}`) ? SecretBytes.from(keys.get(`${kind}_${id}`)!) : null) } as unknown as VoiceCredentials;
  const reports: { report: DiagnosticReport; userId: string | null }[] = [];
  const history = { record: async (report: DiagnosticReport, userId: string | null) => (reports.push({ report, userId }), { id: 'r', ...report }) };
  const metrics = { run: jest.fn() };
  const diagnostics = new VoiceDiagnostics(svc, credentials, history as never, metrics as never);
  return { svc, diagnostics, audit, reports, keys, users, telephony, http, openai, getSystem: () => system };
}

const valid = { telephony: 'fake_telephony', voiceModel: 'fake_voice_model', engine: 'fake_engine' };

describe('the voice settings namespaces', () => {
  it('are off by default and nothing is usable', async () => {
    const w = world();
    expect(VOICE_SYSTEM_SETTINGS.defaults).toMatchObject({ enabled: false, combination: null });
    expect(VOICE_USER_DEFAULTS).toEqual({ enabled: false, instructions: null, transferNumber: null, language: 'en', maxCallMinutes: 30, maxHoldMinutes: 20, onOutOfBrief: 'transfer', recordCalls: false });
    expect(await w.svc.available()).toBe(false);
    expect(await w.svc.phoneOn(ALICE)).toBe(false);
    const view = await w.svc.userView(ALICE);
    expect(view).toMatchObject({ available: false, phoneOn: false, settings: VOICE_USER_DEFAULTS });
    expect(view.defaults.instructions).toEqual(DEFAULT_PHONE_INSTRUCTIONS);
  });

  it('reads each owner field on its own: a bad value written through the generic route never loses the others', () => {
    const v = voiceUserOf({ voice: { enabled: true, transferNumber: '911', language: 'fr', maxCallMinutes: 10, maxHoldMinutes: 25, instructions: 'x'.repeat(PHONE_INSTRUCTIONS_MAX + 1) } });
    expect(v).toEqual({ ...VOICE_USER_DEFAULTS, enabled: true, maxCallMinutes: 10, maxHoldMinutes: 10 });
    expect(voiceUserOf({ voice: { transferNumber: '(555) 555-0142' } }).transferNumber).toBe(NUMBER);
  });
});

describe('the administrator', () => {
  it('shows "no call engine": no valid combination, and voice cannot be switched on', async () => {
    const w = world();
    const view = await w.svc.adminView();
    expect(view.combinations).toEqual([]);
    expect(view.available).toBe(false);
    expect(view.providers.map((p) => `${p.kind}:${p.id}`)).toEqual(['telephony:fake_telephony', 'voice_model:fake_voice_model']);
    await expect(w.svc.saveAdmin(ADMIN, { enabled: true })).rejects.toMatchObject({ response: { code: 'VOICE_COMBINATION_INVALID' } });
    await expect(w.svc.saveAdmin(ADMIN, { combination: valid })).rejects.toMatchObject({ response: { code: 'VOICE_COMBINATION_INVALID' } });
    expect(w.getSystem()).toBeUndefined();
  });

  it('saves only a valid combination; with it voice is set up, and removing the combination is refused while on', async () => {
    const w = world({ engine: true });
    await expect(w.svc.saveAdmin(ADMIN, { combination: { ...valid, engine: 'nope' } })).rejects.toMatchObject({ response: { code: 'VOICE_COMBINATION_INVALID' } });
    const view = await w.svc.saveAdmin(ADMIN, { enabled: true, combination: valid });
    expect(view).toMatchObject({ enabled: true, available: true, combinationValid: true });
    expect(view.combinations).toHaveLength(1);
    expect(await w.svc.available()).toBe(true);
    await expect(w.svc.saveAdmin(ADMIN, { combination: null })).rejects.toMatchObject({ response: { code: 'VOICE_COMBINATION_INVALID' } });
    expect((await w.svc.saveAdmin(ADMIN, { enabled: false, combination: null })).available).toBe(false);
  });

  it("asks for the LiveKit project on the card: URL and API key as fields, the API secret as the key; nothing in .env (#1591)", async () => {
    const w = world({ livekit: true, telnyx: true });
    const view = await w.svc.adminView();
    const livekit = view.providers.find((p) => p.id === 'livekit')!;
    expect(livekit.keyLabel).toBe(LIVEKIT_KEY_LABEL);
    expect(livekit.keyLabel).toBe('LiveKit API secret');
    expect(livekit.keyHelp).not.toMatch(/\.env|HEXACTRA_VOICE_WORKER_KEY/);
    expect(livekit.fields.map((f) => [f.name, f.required])).toEqual([['livekitUrl', true], ['livekitApiKey', true], ['workerUrl', false], ['callbackUrl', false]]);
    for (const f of livekit.fields) expect(f.help ?? '').not.toMatch(/\.env/);
    expect(new RegExp(livekit.fields.find((f) => f.name === 'livekitUrl')!.pattern).test('wss://example.livekit.cloud')).toBe(true);
    expect(new RegExp(livekit.fields.find((f) => f.name === 'workerUrl')!.pattern).test('wss://example.livekit.cloud')).toBe(false);
    expect(view.providers.find((p) => p.id === 'telnyx')).toMatchObject({ keyLabel: null, keyHelp: null });
  });

  it("validates a provider's declared fields, stores them where the provider reads them, and audits names only", async () => {
    const w = world({ telnyx: true });
    await expect(w.svc.saveAdmin(ADMIN, { telephony: { nope: { x: 'y' } } })).rejects.toMatchObject({ response: { code: 'VOICE_PROVIDER_UNKNOWN' } });
    await expect(w.svc.saveAdmin(ADMIN, { telephony: { telnyx: { region: 'us-east' } } })).rejects.toMatchObject({ response: { code: 'VOICE_SETTING_INVALID', details: { field: 'telephony.telnyx.region' } } });
    await expect(w.svc.saveAdmin(ADMIN, { telephony: { telnyx: { callerNumber: '555-0142' } } })).rejects.toMatchObject({ response: { code: 'VOICE_SETTING_INVALID' } });
    await expect(w.svc.saveAdmin(ADMIN, { telephony: { telnyx: { costPerMinuteUsd: 99 } } })).rejects.toBeDefined();
    const view = await w.svc.saveAdmin(ADMIN, { telephony: { telnyx: { callerNumber: ` ${NUMBER} `, connectionId: '123', costPerMinuteUsd: 0.01 } } });
    const telnyx = view.providers.find((p) => p.id === 'telnyx')!;
    expect(telnyx.fields.map((f) => [f.name, f.value])).toEqual([
      ['callerNumber', NUMBER],
      ['connectionId', '123'],
      ['sipUsername', null],
    ]);
    expect(telnyx).toMatchObject({ costPerMinuteUsd: 0.01, keyRef: { service: 'voice', name: 'telephony_telnyx' } });
    expect(JSON.stringify(view)).not.toMatch(/key"?\s*:\s*"/i);
    expect(await new SystemVoiceSettingsReader({ getNamespace: async () => w.getSystem() } as never).get(TELNYX_SETTING_KEYS.callerNumber)).toBe(NUMBER);
    expect(await w.svc.costPerMinuteOf('telephony', 'telnyx')).toBe(0.01);
    // Cleared with an empty value.
    await w.svc.saveAdmin(ADMIN, { telephony: { telnyx: { connectionId: '' } } });
    expect((await w.svc.adminView()).providers.find((p) => p.id === 'telnyx')!.fields[1]!.value).toBeNull();
    const rows = w.audit.filter((a) => a.action === VOICE_ADMIN_SETTINGS_AUDIT);
    expect(rows[0]!.meta).toEqual({ fields: ['telephony.telnyx.callerNumber', 'telephony.telnyx.connectionId', 'telephony.telnyx.costPerMinuteUsd'] });
    expect(JSON.stringify(w.audit)).not.toContain('555');
  });

  it("shows OpenAI's own fields, and the provider reads what the page stored, the price included", async () => {
    const w = world({ openai: true });
    const fieldsOf = async () => (await w.svc.adminView()).providers.find((p) => p.id === 'openai')!.fields;
    expect((await fieldsOf()).map((f) => f.name)).toEqual(['model', 'voice', 'responsesModel', 'standbyCostPerMinuteUsd']);
    await expect(w.svc.saveAdmin(ADMIN, { voice_model: { openai: { voice: 'Not A Voice!' } } })).rejects.toMatchObject({ response: { code: 'VOICE_SETTING_INVALID' } });
    await w.svc.saveAdmin(ADMIN, { voice_model: { openai: { model: 'openai:gpt-live-2', voice: 'cedar', standbyCostPerMinuteUsd: '0.002', costPerMinuteUsd: 0.04 } } });
    expect(await w.openai!.settings()).toEqual({ model: 'gpt-live-2', voice: 'cedar', responsesModel: null, costPerMinuteUsd: 0.04, standbyCostPerMinuteUsd: 0.002 });
  });
});

describe('the owner', () => {
  it('cannot switch Phone on before voice is set up; can once it is', async () => {
    const w = world({ engine: true });
    await expect(w.svc.saveUser(ALICE, { enabled: true })).rejects.toMatchObject({ response: { code: 'VOICE_NOT_SET_UP' } });
    await w.svc.saveAdmin(ADMIN, { enabled: true, combination: valid });
    expect((await w.svc.saveUser(ALICE, { enabled: true })).phoneOn).toBe(true);
    expect(await w.svc.phoneOn(ALICE)).toBe(true);
    // The administrator switches voice off: the owner's switch is kept but honoured no more.
    await w.svc.saveAdmin(ADMIN, { enabled: false });
    expect(await w.svc.phoneOn(ALICE)).toBe(false);
    expect((await w.svc.forUser(ALICE)).phoneOn).toBe(false);
  });

  it('saves Record call audio (off by default): the default of new chats, tasks and runs, honoured only while voice is set up (#1599)', async () => {
    const w = world({ engine: true });
    expect(await w.svc.recordCallsDefault(ALICE)).toBe(false);
    await w.svc.saveAdmin(ADMIN, { enabled: true, combination: valid });
    expect((await w.svc.saveUser(ALICE, { recordCalls: true })).settings.recordCalls).toBe(true);
    expect(await w.svc.recordCallsDefault(ALICE)).toBe(true);
    expect((await w.svc.forUser(ALICE)).recordCalls).toBe(true);
    expect(w.audit.at(-1)).toMatchObject({ action: VOICE_USER_SETTINGS_AUDIT, meta: { fields: ['recordCalls'] } });
    await w.svc.saveAdmin(ADMIN, { enabled: false });
    expect(await w.svc.recordCallsDefault(ALICE)).toBe(false);
  });

  it('normalises the transfer number and refuses one that is never dialled', async () => {
    const w = world();
    expect((await w.svc.saveUser(ALICE, { transferNumber: '(555) 555-0142' })).settings.transferNumber).toBe(NUMBER);
    for (const [n, problem] of [
      ['911', 'emergency'],
      ['1-900-555-0142', 'premium'],
      ['+44 20 7946 0958', 'not_us'],
      ['hello', 'not_a_number'],
    ] as const) {
      await expect(w.svc.saveUser(ALICE, { transferNumber: n })).rejects.toMatchObject({ response: { code: 'VOICE_NUMBER_REFUSED', details: { problem } } });
    }
    expect((await w.svc.saveUser(ALICE, { transferNumber: null })).settings.transferNumber).toBeNull();
  });

  it('stores the shipped text as null, refuses a secret, and keeps the hold within the call', async () => {
    const w = world();
    expect((await w.svc.saveUser(ALICE, { language: 'es', instructions: `${DEFAULT_PHONE_INSTRUCTIONS.es}\n` })).settings.instructions).toBeNull();
    expect((await w.svc.forUser(ALICE)).instructions).toBe(DEFAULT_PHONE_INSTRUCTIONS.es);
    // E64.14: the shipped text of each language, so a call in the other language gets its own.
    expect((await w.svc.forUser(ALICE)).instructionsByLanguage).toEqual({ en: DEFAULT_PHONE_INSTRUCTIONS.en, es: DEFAULT_PHONE_INSTRUCTIONS.es });
    await expect(w.svc.saveUser(ALICE, { instructions: 'My password: hunter22, use it if asked.' })).rejects.toMatchObject({ response: { code: 'VOICE_INSTRUCTIONS_SECRET' } });
    await expect(w.svc.saveUser(ALICE, { maxHoldMinutes: 45 })).rejects.toMatchObject({ response: { code: 'VOICE_SETTING_INVALID', details: { field: 'maxHoldMinutes' } } });
    const v = await w.svc.saveUser(ALICE, { maxCallMinutes: 60, maxHoldMinutes: 45, onOutOfBrief: 'call_back' });
    expect(v.settings).toMatchObject({ maxCallMinutes: 60, maxHoldMinutes: 45, onOutOfBrief: 'call_back' });
    expect((await w.svc.forUser(ALICE)).limits).toEqual({ maxMinutes: 60, maxHoldMinutes: 45 });
  });

  it('keeps the instructions out of every audit row and log line', async () => {
    const w = world();
    const spies = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map((m) => jest.spyOn(Logger.prototype, m).mockImplementation(() => undefined));
    const consoleSpies = (['log', 'warn', 'error', 'info', 'debug'] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => undefined));
    try {
      const v = await w.svc.saveUser(ALICE, { instructions: MARKER, transferNumber: NUMBER });
      expect(v.settings.instructions).toBe(MARKER);
      expect((await w.svc.forUser(ALICE)).instructions).toBe(MARKER);
      expect((await w.svc.forUser(ALICE)).instructionsByLanguage).toEqual({ en: MARKER, es: MARKER });
      await w.diagnostics.diagnoseChain({ kind: 'user', who: { userId: ALICE, orgId: null } }, 'owner');
      const row = w.audit.find((a) => a.action === VOICE_USER_SETTINGS_AUDIT)!;
      expect(row).toMatchObject({ targetId: ALICE, meta: { fields: ['instructions', 'transferNumber'] } });
      const everything = JSON.stringify([w.audit, w.reports, ...spies.map((s) => s.mock.calls), ...consoleSpies.map((s) => s.mock.calls)]);
      expect(everything).not.toContain('PLUMTREE');
      expect(everything).not.toContain('0142');
    } finally {
      for (const s of [...spies, ...consoleSpies]) s.mockRestore();
    }
  });
});

describe('voice diagnostics', () => {
  it('the chain says "no call engine" and stops there; the administrator\'s switch only warns', async () => {
    const w = world();
    const r = await w.diagnostics.diagnoseChain({ kind: 'deployment', adminId: ADMIN }, 'admin');
    expect(r.target).toEqual({ kind: 'voice', id: VOICE_CHAIN_TARGET });
    expect(r.stages.map((s) => [s.id, s.status, s.code])).toEqual([
      ['voice_on', 'warn', 'VOICE_OFF'],
      ['call_engine', 'fail', 'NO_CALL_ENGINE'],
      ['combination', 'skipped', null],
    ]);
    expect(w.reports[0]!.userId).toBeNull();
  });

  it("an owner's chain runs each chosen provider's stages with their key, and wipes it", async () => {
    const w = world({ engine: true });
    w.keys.set('telephony_fake_telephony', KEY);
    w.keys.set('engine_fake_engine', KEY);
    await w.svc.saveAdmin(ADMIN, { enabled: true, combination: valid });
    await w.svc.saveUser(ALICE, { enabled: true });
    const r = await w.diagnostics.diagnoseChain({ kind: 'user', who: { userId: ALICE, orgId: null } }, 'owner');
    expect(r.stages.map((s) => [s.id, s.status])).toEqual([
      ['voice_on', 'pass'],
      ['phone', 'pass'],
      ['call_engine', 'pass'],
      ['combination', 'pass'],
      ['telephony:credential', 'pass'],
      ['telephony:network', 'pass'],
      ['voice_model:credential', 'fail'],
      ['voice_model:model', 'skipped'],
      ['engine:credential', 'pass'],
      ['engine:network', 'pass'],
      ['transfer_number', 'warn'],
    ]);
    expect(r.stages.find((s) => s.id === 'voice_model:credential')!.code).toBe('NOT_CONFIGURED');
    expect(w.reports[0]!.userId).toBe(ALICE);
    expect(JSON.stringify(w.reports)).not.toContain(KEY);
  });

  it("Telnyx's report with the deployment's key: read calls only, no number, no key; a refused key reads the voice remedy", async () => {
    const w = world({ telnyx: true });
    w.keys.set('telephony_telnyx', KEY);
    await w.svc.saveAdmin(ADMIN, { telephony: { telnyx: { callerNumber: NUMBER } } });
    const telnyx = w.svc.provider('telephony', 'telnyx')!;
    const ok = await w.diagnostics.diagnoseProvider(ADMIN, 'telephony', telnyx);
    expect(ok.target).toEqual({ kind: 'voice', id: 'telephony_telnyx' });
    expect(ok.stages.map((s) => [s.id, s.status])).toEqual([
      ['credential', 'pass'],
      ['network', 'pass'],
      ['number', 'pass'],
      ['sip_login', 'warn'],
    ]);
    expect(ok.stages[3]!.code).toBe('SIP_LOGIN_MISSING');
    expect(w.http!.send.mock.calls.every(([req]: [{ method: string }]) => req.method === 'GET')).toBe(true);
    w.http!.send.mockImplementation(async () => ({ status: 401, headers: {}, body: '{"errors":[{"detail":"bad key KEYmarker"}]}' }));
    const refused = await w.diagnostics.diagnoseProvider(ADMIN, 'telephony', telnyx);
    expect(refused.stages[2]).toMatchObject({ id: 'number', status: 'fail', code: 'AUTH_REFUSED', remedy: 'VOICE_KEY_REFUSED' });
    const stored = JSON.stringify(w.reports);
    expect(stored).not.toContain(KEY);
    expect(stored).not.toContain('KEYmarker');
    expect(stored).not.toContain('0142');
  });

  it("Telnyx's SIP login (#1608): both set passes, one alone fails; the Voice page offers the password; no value in a report", async () => {
    const w = world({ telnyx: true });
    w.keys.set('telephony_telnyx', KEY);
    await w.svc.saveAdmin(ADMIN, { telephony: { telnyx: { callerNumber: NUMBER, sipUsername: 'hexactra-livekit' } } });
    const telnyx = w.svc.provider('telephony', 'telnyx')!;
    const stage = async () => (await w.diagnostics.diagnoseProvider(ADMIN, 'telephony', telnyx)).stages.find((s) => s.id === 'sip_login')!;
    expect(await stage()).toMatchObject({ status: 'fail', code: 'SIP_PASSWORD_MISSING' });
    w.keys.set('telephony_telnyx_sip', 'sip-password-SECRET-77');
    expect(await stage()).toMatchObject({ status: 'pass', code: null });
    await w.svc.saveAdmin(ADMIN, { telephony: { telnyx: { sipUsername: null } } });
    expect(await stage()).toMatchObject({ status: 'fail', code: 'SIP_USERNAME_MISSING' });
    expect(JSON.stringify(w.reports)).not.toContain('sip-password-SECRET-77');
    const view = (await w.svc.adminView()).providers.find((p) => p.id === 'telnyx')!;
    expect(view.sipPassword).toMatchObject({ ref: { service: 'voice', name: 'telephony_telnyx_sip' }, label: 'The SIP password' });
    expect((await w.svc.adminView()).providers.find((p) => p.id === 'fake_telephony')!.sipPassword).toBeNull();
  });

  it('has a remedy for every code a voice stage can return', () => {
    const codes = [...VOICE_DIAGNOSTIC_CODES, ...TELNYX_DIAGNOSTIC_CODES, ...OPENAI_VOICE_DIAGNOSTIC_CODES, ...Object.values(VOICE_REMEDIES)];
    expect(codes.filter((c) => !DIAGNOSTIC_REMEDIES[c])).toEqual([]);
  });
});

describe('the shipped phone instructions', () => {
  it('do not make the agent volunteer that it is an AI, say yes when asked, and fit the cap (#1646)', () => {
    const { en, es } = DEFAULT_PHONE_INSTRUCTIONS;
    expect(en).toMatch(/At the start of the call, say that you are calling for me/);
    expect(es).toMatch(/Al empezar la llamada, di que llamas de mi parte/);
    // The one mention left is the answer to a question.
    for (const line of [...en.split('\n'), ...es.split('\n')].filter((l) => /\b(AI|IA)\b/.test(l))) expect(line).toMatch(/If you are asked|Si te preguntan/);
    for (const t of [en, es]) expect(t.length).toBeLessThanOrEqual(PHONE_INSTRUCTIONS_MAX);
  });
});
