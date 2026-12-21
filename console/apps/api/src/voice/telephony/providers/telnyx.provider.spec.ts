// Telnyx (E64.7, #1510): the conformance kit, every diagnostic stage's pass and fail codes with HTTP mocked, read calls only, and no
// key, full caller number or Telnyx text in any result.
import { SecretBytes } from '../../../secrets/secrets-provider.port';
import { FAKE_TELNYX_CONNECTION_ID, FAKE_TELNYX_ERROR_TEXT, FAKE_TELNYX_NUMBER, FakeTelnyx } from '../../testing/fake-telnyx';
import { FakeTelephony } from '../../testing/fake-telephony';
import { CONFORMANCE_SECRET, runTelephonyConformance } from '../../testing/voice-conformance';
import type { VoiceAuth } from '../../voice.auth';
import { isVoiceError } from '../../voice.errors';
import type { DiagnosticStage } from '../../voice.provider';
import { settingAt, StaticVoiceSettings, SystemVoiceSettingsReader } from '../../voice-settings';
import { TELNYX_API_BASE, TELNYX_DIAGNOSTIC_CODES, TELNYX_SETTING_KEYS, TELNYX_SIP_HOST, TelnyxTelephonyProvider, telnyxNumberUrl } from './telnyx.provider';

const KEY = 'KEYtelnyx-invented-0123456789abcdef';
const settings = (over: Partial<Record<keyof typeof TELNYX_SETTING_KEYS, string | null>> = {}) =>
  new StaticVoiceSettings({
    [TELNYX_SETTING_KEYS.callerNumber]: FAKE_TELNYX_NUMBER,
    ...Object.fromEntries(Object.entries(over).map(([k, v]) => [TELNYX_SETTING_KEYS[k as keyof typeof TELNYX_SETTING_KEYS], v])),
  });
const keyAuth = (k = KEY): VoiceAuth => ({ kind: 'api_key', key: SecretBytes.from(k) });
const live = () => new AbortController().signal;

function setup(over: Parameters<typeof settings>[0] = {}, keys: string[] = [KEY]) {
  const http = new FakeTelnyx(keys);
  const p = new TelnyxTelephonyProvider(http, settings(over));
  return { http, p };
}

const byId = (stages: DiagnosticStage[]) => Object.fromEntries(stages.map((s) => [s.id, s]));
const summary = (stages: DiagnosticStage[]) => stages.map((s) => `${s.id}:${s.status}:${s.code ?? '-'}`);

/** Nothing a result may never hold: the key, the full caller number, Telnyx's text. */
function expectClean(v: unknown): void {
  const text = JSON.stringify(v);
  for (const banned of [KEY, CONFORMANCE_SECRET, FAKE_TELNYX_NUMBER, FAKE_TELNYX_NUMBER.slice(1), FAKE_TELNYX_ERROR_TEXT, 'Authentication failed']) expect(text).not.toContain(banned);
}

describe('TelnyxTelephonyProvider: the conformance kit', () => {
  it('passes runTelephonyConformance, alone and next to another provider', async () => {
    const http = new FakeTelnyx([CONFORMANCE_SECRET]);
    expect(await runTelephonyConformance({ make: () => new TelnyxTelephonyProvider(http, settings()) })).toEqual([]);
    expect(await runTelephonyConformance({ make: () => new TelnyxTelephonyProvider(http, settings()), others: [new FakeTelephony()] })).toEqual([]);
  });

  it('declares its id, label, credential, hosts and a default cost estimate', () => {
    const { p } = setup();
    expect({ id: p.id, label: p.label, credential: p.credential, hosts: [...p.hosts] }).toEqual({ id: 'telnyx', label: 'Telnyx', credential: 'api_key', hosts: ['api.telnyx.com', 'sip.telnyx.com'] });
    expect(p.estimatedCostPerMinuteUsd).toBeGreaterThan(0);
  });
});

describe('TelnyxTelephonyProvider.dialConfig', () => {
  it('returns data only: the trunk, the stored name of the key, the caller number and the region', async () => {
    const { p, http } = setup({ region: 'us-east' });
    const c = await p.dialConfig(keyAuth());
    expect(c).toEqual({ trunkAddress: TELNYX_SIP_HOST, loginRef: 'voice.telephony_telnyx', callerNumber: FAKE_TELNYX_NUMBER, region: 'us-east', sipUsername: null });
    expect(JSON.stringify(c)).not.toContain(KEY);
    expect(http.requests).toEqual([]); // no network for a dial configuration
  });

  it('carries the SIP user name the administrator set (#1608), never a malformed one; declares the SIP password field', async () => {
    const { p } = setup({ sipUsername: 'hexactra-livekit' });
    expect((await p.dialConfig(keyAuth())).sipUsername).toBe('hexactra-livekit');
    expect(await p.sipUsername()).toBe('hexactra-livekit');
    expect((await setup({ sipUsername: 'bad name!' }).p.dialConfig(keyAuth())).sipUsername).toBeNull();
    expect(p.sipPassword.label).toBe('The SIP password');
    expect(p.settingFields.map((f) => f.name)).toContain('sipUsername');
  });

  it('uses the administrator\'s SIP address and ignores a malformed one or a malformed region', async () => {
    expect((await setup({ sipAddress: 'SIP.Example.test' }).p.dialConfig(keyAuth())).trunkAddress).toBe('sip.example.test');
    const bad = await setup({ sipAddress: 'https://sip.example.test/x', region: 'US East!' }).p.dialConfig(keyAuth());
    expect(bad.trunkAddress).toBe(TELNYX_SIP_HOST);
    expect(bad.region).toBeNull();
  });

  it('NOT_CONFIGURED without a key, without a caller number, with a number that is not E.164, or with no settings reader', async () => {
    for (const [p, auth] of [
      [setup().p, { kind: 'none' } as VoiceAuth],
      [setup().p, { kind: 'sip_login', username: 'u', password: SecretBytes.from(KEY) } as VoiceAuth],
      [setup({ callerNumber: null }).p, keyAuth()],
      [setup({ callerNumber: '5555550142' }).p, keyAuth()],
      [new TelnyxTelephonyProvider(new FakeTelnyx([KEY])), keyAuth()],
    ] as const) {
      const e = await p.dialConfig(auth).catch((x: unknown) => x);
      expect(isVoiceError(e) && e.code).toBe('NOT_CONFIGURED');
      expectClean({ message: (e as Error).message, stack: (e as Error).stack });
    }
  });

  it('a settings reader that throws is treated as no value', async () => {
    const p = new TelnyxTelephonyProvider(new FakeTelnyx([KEY]), { get: () => Promise.reject(new Error(`boom ${FAKE_TELNYX_NUMBER}`)) });
    const e = await p.dialConfig(keyAuth()).catch((x: unknown) => x);
    expect(isVoiceError(e) && e.code).toBe('NOT_CONFIGURED');
  });
});

describe('TelnyxTelephonyProvider.diagnose: each stage', () => {
  it('all pass: credential, network (no key sent), number (one GET with the key in the Authorization header)', async () => {
    const { p, http } = setup({ connectionId: FAKE_TELNYX_CONNECTION_ID });
    const stages = await p.diagnose(keyAuth(), live());
    expect(summary(stages)).toEqual(['credential:pass:-', 'network:pass:-', 'number:pass:-']);
    expect(byId(stages).network!.data).toEqual({ host: 'api.telnyx.com' });
    expect(byId(stages).number!.data).toEqual({ http: 200 });
    expect(http.requests).toEqual([
      { method: 'GET', url: 'https://api.telnyx.com/', keyPresent: false },
      { method: 'GET', url: `${TELNYX_API_BASE}/phone_numbers`, keyPresent: true },
    ]);
    for (const s of stages) expect(s.ms === null || (Number.isInteger(s.ms) && s.ms >= 0)).toBe(true);
    expectClean(stages);
  });

  it('makes read calls only, and the number read never carries the key in its address', async () => {
    const { p, http } = setup();
    await p.diagnose(keyAuth(), live());
    expect(http.requests.every((r) => r.method === 'GET')).toBe(true);
    expect(telnyxNumberUrl(FAKE_TELNYX_NUMBER)).toBe(`${TELNYX_API_BASE}/phone_numbers?filter%5Bphone_number%5D=%2B15555550142&page%5Bsize%5D=1`);
  });

  it('credential: NOT_CONFIGURED without a key; the other stages are skipped and nothing is sent', async () => {
    const { p, http } = setup();
    const stages = await p.diagnose({ kind: 'none' }, live());
    expect(summary(stages)).toEqual(['credential:fail:NOT_CONFIGURED', 'network:skipped:-', 'number:skipped:-']);
    expect(http.requests).toEqual([]);
  });

  it('credential: a wiped key is no key', async () => {
    const auth = keyAuth();
    if (auth.kind === 'api_key') auth.key.wipe();
    expect(summary(await setup().p.diagnose(auth, live()))[0]).toBe('credential:fail:NOT_CONFIGURED');
  });

  it.each(['unresolvable', 'timeout', 'network', 'private_target'] as const)('network: an unreachable host (%s) is PROVIDER_UNREACHABLE with the transport code only', async (error) => {
    const { p, http } = setup();
    http.stub({ error });
    const stages = await p.diagnose(keyAuth(), live());
    expect(summary(stages)).toEqual(['credential:pass:-', 'network:fail:PROVIDER_UNREACHABLE', 'number:skipped:-']);
    expect(byId(stages).network!.data).toEqual({ host: 'api.telnyx.com', reason: error });
    expect(http.requests).toHaveLength(1);
    expectClean(stages);
  });

  it('network: a body larger than the probe reads still means it connected', async () => {
    const { p, http } = setup();
    http.stub({ error: 'too_large' });
    expect(summary(await p.diagnose(keyAuth(), live()))[1]).toBe('network:pass:-');
  });

  it('number: CALLER_NUMBER_MISSING when the setting is not set or not E.164 (nothing sent with the key)', async () => {
    for (const callerNumber of [null, '555-0142']) {
      const { p, http } = setup({ callerNumber });
      expect(summary(await p.diagnose(keyAuth(), live()))[2]).toBe('number:fail:CALLER_NUMBER_MISSING');
      expect(http.requests.filter((r) => r.keyPresent)).toEqual([]);
    }
  });

  it('number: AUTH_REFUSED for a key Telnyx refuses (401) or forbids (403), and Telnyx\'s error text never appears', async () => {
    const refused = await setup({}, ['another-key']).p.diagnose(keyAuth(), live());
    expect(summary(refused)[2]).toBe('number:fail:AUTH_REFUSED');
    expect(byId(refused).number!.data).toEqual({ http: 401 });
    expectClean(refused);
    const { p, http } = setup();
    http.stub({ status: 200 }).stub({ status: 403, body: { errors: [{ detail: FAKE_TELNYX_ERROR_TEXT }] } });
    const forbidden = await p.diagnose(keyAuth(), live());
    expect(summary(forbidden)[2]).toBe('number:fail:AUTH_REFUSED');
    expectClean(forbidden);
  });

  it('number: NUMBER_NOT_FOUND when the number is not on the account', async () => {
    const { p, http } = setup();
    http.numbers = [];
    expect(summary(await p.diagnose(keyAuth(), live()))[2]).toBe('number:fail:NUMBER_NOT_FOUND');
  });

  it('number: NUMBER_INACTIVE when the number is not active', async () => {
    const { p, http } = setup();
    http.numbers = [{ phone_number: FAKE_TELNYX_NUMBER, status: 'purchase-pending', connection_id: null }];
    expect(summary(await p.diagnose(keyAuth(), live()))[2]).toBe('number:fail:NUMBER_INACTIVE');
  });

  it('number: NUMBER_NOT_ON_CONNECTION when a connection is set and the number is on another; no connection set passes', async () => {
    const other = await setup({ connectionId: '999' }).p.diagnose(keyAuth(), live());
    expect(summary(other)[2]).toBe('number:fail:NUMBER_NOT_ON_CONNECTION');
    expect(summary(await setup().p.diagnose(keyAuth(), live()))[2]).toBe('number:pass:-');
  });

  it('number: RATE_LIMITED (429) is a warning', async () => {
    const { p, http } = setup();
    http.stub({ status: 200 }).stub({ status: 429, body: { errors: [{ detail: FAKE_TELNYX_ERROR_TEXT }] } });
    const stages = await p.diagnose(keyAuth(), live());
    expect(summary(stages)[2]).toBe('number:warn:RATE_LIMITED');
    expectClean(stages);
  });

  it.each([
    [{ status: 500, body: { errors: [{ detail: FAKE_TELNYX_ERROR_TEXT }] } }, { http: 500, reason: 'server_error' }],
    [{ status: 422, body: { errors: [{ detail: FAKE_TELNYX_ERROR_TEXT }] } }, { http: 422, reason: 'bad_request' }],
    [{ status: 200, body: `<html>${FAKE_TELNYX_ERROR_TEXT}</html>` }, { http: 200, reason: 'bad_answer' }],
    [{ status: 200, body: { data: FAKE_TELNYX_ERROR_TEXT } }, { http: 200, reason: 'bad_answer' }],
    [{ error: 'timeout' as const }, { reason: 'timeout' }],
    [{ error: 'unresolvable' as const }, { reason: 'unresolvable' }],
  ])('number: %j is PROVIDER_UNREACHABLE with codes only', async (stub, data) => {
    const { p, http } = setup();
    http.stub({ status: 200 }).stub(stub);
    const stages = await p.diagnose(keyAuth(), live());
    expect(summary(stages)[2]).toBe('number:fail:PROVIDER_UNREACHABLE');
    expect(byId(stages).number!.data).toEqual(data);
    expectClean(stages);
  });

  it('after Stop: every stage is skipped with ABORTED and nothing is sent', async () => {
    const { p, http } = setup();
    const stages = await p.diagnose(keyAuth(), AbortSignal.abort());
    expect(summary(stages)).toEqual(['credential:skipped:ABORTED', 'network:skipped:ABORTED', 'number:skipped:ABORTED']);
    expect(http.requests).toEqual([]);
  });

  it('Stop during the number read: the stage is skipped with ABORTED', async () => {
    const { p, http } = setup();
    const ctrl = new AbortController();
    http.stub({ status: 200 });
    const send = http.send.bind(http);
    http.send = async (req) => {
      if (req.url.includes('/v2/')) {
        ctrl.abort();
        throw new Error(`aborted ${FAKE_TELNYX_ERROR_TEXT}`);
      }
      return send(req);
    };
    const stages = await p.diagnose(keyAuth(), ctrl.signal);
    expect(summary(stages)[2]).toBe('number:skipped:ABORTED');
    expectClean(stages);
  });

  it('every code it returns is in its closed list', async () => {
    const seen = new Set<string>();
    const runs: Promise<DiagnosticStage[]>[] = [setup().p.diagnose({ kind: 'none' }, live()), setup({}, ['x']).p.diagnose(keyAuth(), live()), setup({ callerNumber: null }).p.diagnose(keyAuth(), live())];
    for (const stages of await Promise.all(runs)) for (const s of stages) if (s.code) seen.add(s.code);
    for (const c of seen) expect(TELNYX_DIAGNOSTIC_CODES).toContain(c);
  });
});

describe('the voice settings reader', () => {
  it('settingAt walks voice.<path> of the namespace and keeps trimmed strings only', () => {
    const ns = { telephony: { telnyx: { callerNumber: ` ${FAKE_TELNYX_NUMBER} `, region: 3 } } };
    expect(settingAt(ns, TELNYX_SETTING_KEYS.callerNumber)).toBe(FAKE_TELNYX_NUMBER);
    expect(settingAt(ns, TELNYX_SETTING_KEYS.region)).toBeNull();
    expect(settingAt(ns, 'other.telephony.telnyx.callerNumber')).toBeNull();
    expect(settingAt(undefined, TELNYX_SETTING_KEYS.callerNumber)).toBeNull();
  });

  it('SystemVoiceSettingsReader reads the voice namespace, and answers null with no service, an unregistered namespace or a failed read', async () => {
    const ns = { telephony: { telnyx: { callerNumber: FAKE_TELNYX_NUMBER } } };
    const ok = new SystemVoiceSettingsReader({ getNamespace: async (k: string) => (k === 'voice' ? ns : undefined) } as never);
    expect(await ok.get(TELNYX_SETTING_KEYS.callerNumber)).toBe(FAKE_TELNYX_NUMBER);
    expect(await new SystemVoiceSettingsReader().get(TELNYX_SETTING_KEYS.callerNumber)).toBeNull();
    expect(await new SystemVoiceSettingsReader({ getNamespace: async () => undefined } as never).get(TELNYX_SETTING_KEYS.callerNumber)).toBeNull();
    expect(await new SystemVoiceSettingsReader({ getNamespace: async () => Promise.reject(new Error('db down')) } as never).get(TELNYX_SETTING_KEYS.callerNumber)).toBeNull();
  });
});
