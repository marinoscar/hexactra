// THE VOICE PROVIDER CONFORMANCE KITS (E64.4, #1507; epic E64 #1503): what every voice provider must do, present and future. A
// provider's spec calls its kind's kit and expects no problem:
//
//   expect(await runTelephonyConformance({ make: () => new TelnyxTelephonyProvider(...) })).toEqual([]);
//
// Each kit returns a list of problems (empty when the provider conforms) instead of asserting, so it has no test framework in it and
// the kit's own spec can prove it FIRES on a broken provider. It checks, through the kind's interface only:
//
//   * identity   the id matches `VOICE_PROVIDER_ID_PATTERN`, is the same on every read and every new instance, and is unique among
//                the providers already registered of its kind; the label is not empty;
//   * hosts      not empty, each a host name;
//   * errors     every throw is a `VoiceError` with a closed code whose message is the code; a missing key throws, never returns;
//   * leaks      the canary secret handed in the auth never appears in a returned configuration, an error, a diagnostic stage or an event;
//   * diagnose   stages pass `diagnosticStageSchema` (codes, counts and timings only), also when Stop was already pushed;
//   * data       a dial or session configuration is plain data (it survives a JSON round trip unchanged);
//   * engine     events end with exactly one `ended` and nothing after it; a call never yields two `answered`; a source that drops
//                ends `unknown`; `hangUp` ends the call (`stopped` for Stop) and is idempotent; the run's Stop hangs up; `join` and
//                `listenLink` follow the declared capabilities; a listen access is a url, a token and a time at most 2 minutes ahead.
import { diagnosticStageSchema } from '../../diagnostics/diagnostic-report';
import { SecretBytes } from '../../secrets/secrets-provider.port';
import { LISTEN_CONNECT_SECONDS, type CallBrief, type CallEngineDeps, type CallEngineProvider, type CallHandle, type ListenAccess } from '../engine/call-engine-provider';
import { E164_PATTERN, type TelephonyDialConfig, type TelephonyProvider } from '../telephony/telephony-provider';
import { VOICE_LANGUAGES, type VoiceModelProvider } from '../voice-model/voice-model-provider';
import { VOICE_PROVIDER_ID_PATTERN, type VoiceAuth, type VoiceCredentialKind } from '../voice.auth';
import { callEventProblem, type CallEvent, type CallOutcome } from '../voice.events';
import { isVoiceError } from '../voice.errors';
import type { VoiceProviderCommon } from '../voice.provider';

/** The secret every kit hands a provider. A provider that copies it anywhere it can be seen fails the leak checks. */
export const CONFORMANCE_SECRET = 'conformance-canary-Zq8Kp3Lw';

const HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const KIT_TIMEOUT_MS = 5_000;

/** A fresh auth of the provider's kind, holding the canary. */
export function conformanceAuth(credential: VoiceCredentialKind): VoiceAuth {
  switch (credential) {
    case 'api_key':
      return { kind: 'api_key', key: SecretBytes.from(CONFORMANCE_SECRET) };
    case 'sip_login':
      return { kind: 'sip_login', username: 'conformance', password: SecretBytes.from(CONFORMANCE_SECRET) };
    case 'ai_service':
      return { kind: 'ai_service', userId: 'conformance-user', orgId: null };
    default:
      return { kind: 'none' };
  }
}

const leaks = (v: unknown): boolean => {
  try {
    return JSON.stringify(v ?? null).includes(CONFORMANCE_SECRET) || String(v).includes(CONFORMANCE_SECRET);
  } catch {
    return true;
  }
};

/** What a call that may throw did: its value, or the problem with what it threw (null when the throw was a closed `VoiceError`). */
async function attempt<T>(what: string, fn: () => Promise<T> | T, problems: string[]): Promise<{ ok: true; value: T } | { ok: false }> {
  try {
    return { ok: true, value: await fn() };
  } catch (e) {
    if (!isVoiceError(e)) problems.push(`${what}: threw something that is not a closed VoiceError`);
    else if (leaks(e.message) || leaks(e.stack)) problems.push(`${what}: its error carries the secret`);
    return { ok: false };
  }
}

function checkCommon(kind: string, make: () => VoiceProviderCommon, others: readonly VoiceProviderCommon[], problems: string[]): VoiceProviderCommon {
  const p = make();
  if (typeof p.id !== 'string' || !VOICE_PROVIDER_ID_PATTERN.test(p.id)) problems.push(`${kind}: id "${String(p.id)}" does not match ${String(VOICE_PROVIDER_ID_PATTERN)}`);
  if (p.id !== p.id || make().id !== p.id) problems.push(`${kind}: id is not stable`);
  if (others.some((o) => o.id === p.id)) problems.push(`${kind}: id "${p.id}" is already used by another provider of its kind`);
  if (typeof p.label !== 'string' || !p.label.trim()) problems.push(`${kind}: label is empty`);
  if (!Array.isArray(p.hosts) || p.hosts.length === 0) problems.push(`${kind}: hosts is empty`);
  else for (const h of p.hosts) if (typeof h !== 'string' || !HOST.test(h)) problems.push(`${kind}: host "${String(h)}" is not a host name`);
  return p;
}

const checkCost = (kind: string, v: unknown, problems: string[]) => {
  if (v !== null && !(typeof v === 'number' && Number.isFinite(v) && v >= 0)) problems.push(`${kind}: estimatedCostPerMinuteUsd is not null or a non-negative number`);
};

async function checkDiagnose(kind: string, p: VoiceProviderCommon, problems: string[]): Promise<void> {
  for (const [label, signal] of [
    ['diagnose', new AbortController().signal],
    ['diagnose after Stop', AbortSignal.abort()],
    ['diagnose without a key', new AbortController().signal],
  ] as const) {
    const auth = label === 'diagnose without a key' ? ({ kind: 'none' } as const) : conformanceAuth(p.credential);
    const r = await attempt(`${kind} ${label}`, () => p.diagnose(auth, signal), problems);
    if (!r.ok) continue;
    if (!Array.isArray(r.value) || (label === 'diagnose' && r.value.length === 0)) {
      problems.push(`${kind} ${label}: returned no stage list`);
      continue;
    }
    for (const st of r.value) if (!diagnosticStageSchema.safeParse(st).success) problems.push(`${kind} ${label}: stage "${String((st as { id?: unknown })?.id)}" is not codes, counts and timings only`);
    if (leaks(r.value)) problems.push(`${kind} ${label}: a stage carries the secret`);
  }
}

/** Only strings, finite numbers, booleans, null, arrays and plain objects. */
function isPlainData(v: unknown): boolean {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return true;
  if (typeof v === 'number') return Number.isFinite(v);
  if (Array.isArray(v)) return v.every(isPlainData);
  if (typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) return Object.values(v as object).every(isPlainData);
  return false;
}

export interface TelephonyConformanceHarness {
  /** A new instance of the provider, set up so `dialConfig` succeeds with a key. */
  make(): TelephonyProvider;
  /** Providers already registered of this kind (for the uniqueness check). */
  others?: readonly TelephonyProvider[];
}

export async function runTelephonyConformance(h: TelephonyConformanceHarness): Promise<string[]> {
  const problems: string[] = [];
  const p = checkCommon('telephony', h.make, h.others ?? [], problems) as TelephonyProvider;
  if (p.credential !== 'api_key' && p.credential !== 'sip_login') problems.push('telephony: credential is not api_key or sip_login');
  checkCost('telephony', p.estimatedCostPerMinuteUsd, problems);

  const r = await attempt('telephony dialConfig', () => p.dialConfig(conformanceAuth(p.credential)), problems);
  if (r.ok) {
    const c: TelephonyDialConfig = r.value;
    if (!isPlainData(c)) problems.push('telephony dialConfig: is not plain data');
    if (leaks(c)) problems.push('telephony dialConfig: carries the secret');
    if (typeof c?.callerNumber !== 'string' || !E164_PATTERN.test(c.callerNumber)) problems.push('telephony dialConfig: callerNumber is not E.164');
    if (typeof c?.trunkAddress !== 'string' || !HOST.test(c.trunkAddress)) problems.push('telephony dialConfig: trunkAddress is not a host name');
    if (c?.loginRef !== null && typeof c?.loginRef !== 'string') problems.push('telephony dialConfig: loginRef is not a string or null');
    if (c?.region !== null && typeof c?.region !== 'string') problems.push('telephony dialConfig: region is not a string or null');
  } else problems.push('telephony dialConfig: failed with a key');

  const missing = await attempt('telephony dialConfig without a key', () => p.dialConfig({ kind: 'none' }), problems);
  if (missing.ok) problems.push('telephony dialConfig without a key: returned instead of throwing');

  await checkDiagnose('telephony', p, problems);
  return problems;
}

export interface VoiceModelConformanceHarness {
  make(): VoiceModelProvider;
  others?: readonly VoiceModelProvider[];
}

export async function runVoiceModelConformance(h: VoiceModelConformanceHarness): Promise<string[]> {
  const problems: string[] = [];
  const p = checkCommon('voice model', h.make, h.others ?? [], problems) as VoiceModelProvider;
  if (p.kind !== 'speech_to_speech' && p.kind !== 'chained') problems.push('voice model: kind is not speech_to_speech or chained');
  if (p.credential !== 'api_key' && p.credential !== 'ai_service') problems.push('voice model: credential is not api_key or ai_service');
  if (!Array.isArray(p.languages) || p.languages.length === 0) problems.push('voice model: languages is empty');
  else if (p.languages.some((l) => !(VOICE_LANGUAGES as readonly string[]).includes(l)) || new Set(p.languages).size !== p.languages.length) problems.push('voice model: languages holds an unknown language or one twice');
  checkCost('voice model', p.estimatedCostPerMinuteUsd, problems);

  for (const language of VOICE_LANGUAGES) {
    const supported = Array.isArray(p.languages) && p.languages.includes(language);
    const r = await attempt(`voice model sessionConfig (${language})`, () => p.sessionConfig({ language, auth: conformanceAuth(p.credential) }), problems);
    if (!supported) {
      if (r.ok) problems.push(`voice model sessionConfig (${language}): returned a session for a language it does not declare`);
      continue;
    }
    if (!r.ok) {
      problems.push(`voice model sessionConfig (${language}): failed with a key`);
      continue;
    }
    const c = r.value;
    if (!isPlainData(c)) problems.push(`voice model sessionConfig (${language}): is not plain data`);
    if (leaks(c)) problems.push(`voice model sessionConfig (${language}): carries the secret`);
    if (c.language !== language) problems.push(`voice model sessionConfig (${language}): language is not the one asked`);
    if (c.provider !== p.id) problems.push(`voice model sessionConfig (${language}): provider is not its id`);
    if (c.kind !== p.kind) problems.push(`voice model sessionConfig (${language}): kind is not its kind`);
    if (typeof c.model !== 'string' || !c.model) problems.push(`voice model sessionConfig (${language}): model is empty`);
    if (c.voice !== null && typeof c.voice !== 'string') problems.push(`voice model sessionConfig (${language}): voice is not a string or null`);
  }
  const missing = await attempt('voice model sessionConfig without a key', () => p.sessionConfig({ language: p.languages?.[0] ?? 'en', auth: { kind: 'none' } }), problems);
  if (missing.ok) problems.push('voice model sessionConfig without a key: returned instead of throwing');

  await checkDiagnose('voice model', p, problems);
  return problems;
}

export interface CallEngineConformanceHarness {
  /** A new instance. The kit places its calls on ONE instance (the first `make()`); `script` must apply to it. */
  make(): CallEngineProvider;
  others?: readonly CallEngineProvider[];
  /** The next call placed emits `events` from below the provider (the worker, for a real engine), then stays open or drops. */
  script(provider: CallEngineProvider, events: readonly CallEvent[], end: 'open' | 'drop'): void | Promise<void>;
}

const t = () => new Date().toISOString();

export const CONFORMANCE_BRIEF: CallBrief = {
  callId: 'conformance-call',
  to: '+15555550123',
  language: 'en',
  goal: 'Ask for the opening hours.',
  facts: {},
  instructions: '',
  limits: { maxMinutes: 30, maxHoldMinutes: 20 },
  transferNumber: '+15555550199',
  record: false,
};

function conformanceDeps(p: CallEngineProvider, signal: AbortSignal, auth?: VoiceAuth): CallEngineDeps {
  return {
    telephony: { provider: p.capabilities?.telephony?.[0] ?? 'conformance', config: { trunkAddress: 'sip.conformance.example.test', loginRef: null, callerNumber: '+15555550100', region: null, sipUsername: null }, auth: conformanceAuth('api_key') },
    voiceModel: { provider: p.capabilities?.voiceModels?.[0] ?? 'conformance', config: { provider: 'conformance', kind: 'speech_to_speech', model: 'conformance-model', voice: null, language: 'en' }, auth: conformanceAuth('api_key') },
    auth: auth ?? conformanceAuth(p.credential),
    signal,
  };
}

/** Reads a call's events until it ends or the kit's deadline; `onEvent` may act on the call as events arrive. */
async function readCall(handle: CallHandle, onEvent?: (e: CallEvent, i: number) => Promise<void> | void): Promise<{ events: unknown[]; timedOut: boolean; threw: boolean }> {
  const events: unknown[] = [];
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<'timeout'>((resolve) => (timer = setTimeout(() => resolve('timeout'), KIT_TIMEOUT_MS)));
  const it = handle.events[Symbol.asyncIterator]();
  try {
    for (;;) {
      const next = await Promise.race([it.next(), deadline]);
      if (next === 'timeout') return { events, timedOut: true, threw: false };
      if (next.done) return { events, timedOut: false, threw: false };
      events.push(next.value);
      await onEvent?.(next.value, events.length - 1);
    }
  } catch {
    return { events, timedOut: false, threw: true };
  } finally {
    clearTimeout(timer);
  }
}

function checkStream(what: string, r: { events: unknown[]; timedOut: boolean; threw: boolean }, problems: string[], outcome?: CallOutcome): void {
  if (r.threw) problems.push(`${what}: its events threw`);
  if (r.timedOut) problems.push(`${what}: did not end within ${KIT_TIMEOUT_MS} ms`);
  for (const e of r.events) {
    const bad = callEventProblem(e);
    if (bad) problems.push(`${what}: an event is malformed (${bad})`);
  }
  const ended = r.events.filter((e) => (e as CallEvent).type === 'ended');
  if (ended.length !== 1) problems.push(`${what}: ${ended.length} ended events, not exactly one`);
  else if ((r.events[r.events.length - 1] as CallEvent).type !== 'ended') problems.push(`${what}: an event follows ended`);
  const answered = r.events.filter((e) => (e as CallEvent).type === 'status' && (e as { status: string }).status === 'answered');
  if (answered.length > 1) problems.push(`${what}: answered ${answered.length} times`);
  if (leaks(r.events)) problems.push(`${what}: an event carries the secret`);
  if (outcome && ended.length === 1 && (ended[0] as { outcome: string }).outcome !== outcome) problems.push(`${what}: ended "${(ended[0] as { outcome: string }).outcome}", not "${outcome}"`);
}

export async function runCallEngineConformance(h: CallEngineConformanceHarness): Promise<string[]> {
  const problems: string[] = [];
  const p = checkCommon('call engine', h.make, h.others ?? [], problems) as CallEngineProvider;
  const caps = p.capabilities;
  if (!caps || typeof caps !== 'object') problems.push('call engine: capabilities are missing');
  else {
    for (const k of ['telephony', 'voiceModels'] as const) {
      if (!Array.isArray(caps[k]) || caps[k].some((id) => typeof id !== 'string' || !VOICE_PROVIDER_ID_PATTERN.test(id))) problems.push(`call engine: capabilities.${k} is not a list of provider ids`);
    }
    for (const k of ['transfer', 'dtmf', 'voicemailDetection', 'listen'] as const) if (typeof caps[k] !== 'boolean') problems.push(`call engine: capabilities.${k} is not a boolean`);
  }

  const place = async (what: string, events: readonly CallEvent[], end: 'open' | 'drop', signal = new AbortController().signal) => {
    await h.script(p, events, end);
    const r = await attempt(what, () => p.placeCall(CONFORMANCE_BRIEF, conformanceDeps(p, signal)), problems);
    if (!r.ok) problems.push(`${what}: placeCall failed with a key`);
    return r.ok ? r.value : null;
  };

  // A call that runs to its end; the source's own ended closes it.
  const done = await place('a completed call', [
    { type: 'status', status: 'dialing', at: t() },
    { type: 'status', status: 'ringing', at: t() },
    { type: 'status', status: 'answered', at: t() },
    { type: 'turn', speaker: 'agent', text: 'Hello, I am an AI assistant calling for a customer.', at: t() },
    { type: 'turn', speaker: 'other', text: 'We open at nine.', at: t() },
    { type: 'cost', usd: 0.02, seconds: 30 },
    { type: 'ended', outcome: 'completed', at: t() },
    { type: 'turn', speaker: 'other', text: 'After the end.', at: t() },
  ], 'open');
  if (done) checkStream('a completed call', await readCall(done), problems, 'completed');

  // A source that says answered twice and then drops: one answered, and an outcome that is not known.
  const dropped = await place('a dropped call', [
    { type: 'status', status: 'dialing', at: t() },
    { type: 'status', status: 'answered', at: t() },
    { type: 'status', status: 'answered', at: t() },
    { type: 'status', status: 'talking', at: t() },
  ], 'drop');
  if (dropped) checkStream('a dropped call', await readCall(dropped), problems, 'unknown');

  // hangUp ends an open call, twice is harmless; join and listenLink follow the capabilities.
  const open = await place('a call hung up', [
    { type: 'status', status: 'dialing', at: t() },
    { type: 'status', status: 'answered', at: t() },
  ], 'open');
  if (open) {
    const listened = await attempt('call engine listenLink', () => open.listenLink(), problems);
    if (!listened.ok) problems.push('call engine listenLink: throws; it answers null when it cannot');
    else {
      const a = listened.value as Partial<ListenAccess> | null;
      if (a !== null && !(a && typeof a.url === 'string' && /^wss?:\/\/[^/\s]+/.test(a.url) && typeof a.token === 'string' && a.token.length > 0 && typeof a.expiresAt === 'string' && !Number.isNaN(Date.parse(a.expiresAt)))) {
        problems.push('call engine listenLink: is not a listen access (url, token, expiresAt) or null');
      } else if (a) {
        if (caps && !caps.listen) problems.push('call engine listenLink: returns an access while capabilities.listen is false');
        if (leaks(a)) problems.push('call engine listenLink: carries the secret');
        if (Date.parse(a.expiresAt!) - Date.now() > (LISTEN_CONNECT_SECONDS + 5) * 1000) problems.push('call engine listenLink: lasts longer than 2 minutes');
      }
    }
    const joined = await attempt('call engine join', () => open.join('+15555550199'), problems);
    if (caps && caps.transfer && !joined.ok) problems.push('call engine join: failed while capabilities.transfer is true');
    if (caps && !caps.transfer && joined.ok) problems.push('call engine join: succeeded while capabilities.transfer is false');
    const r = await readCall(open, async (e) => {
      if (e.type === 'status' && e.status === 'answered') {
        const a = await attempt('call engine hangUp', () => open.hangUp('stopped'), problems);
        const b = await attempt('call engine hangUp (again)', () => open.hangUp('stopped'), problems);
        if (!a.ok || !b.ok) problems.push('call engine hangUp: is not idempotent');
      }
    });
    checkStream('a call hung up', r, problems, 'stopped');
  }

  // The run's Stop hangs up.
  const stop = new AbortController();
  const stopped = await place('a call stopped', [{ type: 'status', status: 'dialing', at: t() }], 'open', stop.signal);
  if (stopped) checkStream('a call stopped', await readCall(stopped, (e) => (e.type === 'status' ? stop.abort() : undefined)), problems, 'stopped');

  // A missing key throws a closed code; nothing is placed.
  if (p.credential !== 'none') {
    const missing = await attempt('call engine placeCall without a key', () => p.placeCall(CONFORMANCE_BRIEF, conformanceDeps(p, new AbortController().signal, { kind: 'none' })), problems);
    if (missing.ok) problems.push('call engine placeCall without a key: returned instead of throwing');
  }

  await checkDiagnose('call engine', p, problems);
  return problems;
}
