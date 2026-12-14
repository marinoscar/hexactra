// OpenAI, the first voice model provider (E64.8, #1511; epic E64 #1503, decision record `docs/decisions/voice-calls.md` §2).
//
// WHAT OPENAI DOCUMENTS TODAY (read 2026-12-14, developers.openai.com; to be confirmed by E64.3, #1506):
//   * Phone calls go to the "Live API" (`/v1/live/sessions`, session `type: live`), not the Realtime API: outgoing SIP calls are
//     offered through the Live API only, and the two APIs have different events, ids and payloads. Never mix them.
//   * The Live models are `gpt-live-1` (deprecated, shut down 2027-06-01) and `gpt-live-1.1` (the default snapshot for new sessions);
//     both were listed by `GET /v1/models` on 2026-12-14. The default below is `gpt-live-1.1`.
//   * The voice is `audio.output.voice`, default `marin`, fixed once the session starts. The model controls turn detection and barge-in
//     (no silence detector to tune); a function tool runs in the engine's process under `responses` delegation (the backend Responses
//     model), which is how the five in-call tools reach the worker. LiveKit's OpenAI plugin (`GPTLiveModel`, Node and Python) wraps it.
//   * Price: the session is billed per minute (about USD 0.05 a minute active, 0.02 on standby, not rounded up), and the backend
//     Responses model's tokens separately. The estimate below is that, dated; it is never shown as a fact (`openAiVoiceCost`).
//
// It builds no audio pipeline and opens no connection: `sessionConfig` says which model, voice, language, turn-taking and tools the
// call engine (E64.9, #1512) opens the session with, as plain data.
//
// THE KEY. `credential: 'ai_service'`: the platform AI service's OpenAI key (the user's own, the organization's or the deployment's,
// by the AI slice's own rule), as web search's OpenAI provider and the decision model do. An `api_key` auth is also accepted: the
// fallback key stored as the service credential `voice.voice_model_openai` (registered here at boot). Either is resolved on the server
// at the moment of the call (E64.10, #1513) and never enters a result, a log, a span or a diagnostic: `diagnose` puts it in one header
// and nowhere else.
//
// THE SETTINGS, read once per session through the shared `VoiceSettingsReader` (`voice-settings.ts`; E64.15, #1518, adds the store,
// the validation and the page, and keeps these keys). Not set, malformed or unreadable means the default:
//   voice.voice_model.openai.model                    the Live model id; default `gpt-live-1.1` (to be confirmed by E64.3). An
//                                                     `openai:` prefix is accepted.
//   voice.voice_model.openai.voice                    the voice name; default `marin`.
//   voice.voice_model.openai.responsesModel           the backend Responses model the in-call tools run under; default none (the
//                                                     engine's plugin default).
//   voice.voice_model.openai.costPerMinuteUsd         the administrator's price per active minute (a decimal); not set: unknown.
//   voice.voice_model.openai.standbyCostPerMinuteUsd  the administrator's price per standby minute; not set: unknown.
//   Token prices (the backend model, or a token-billed voice model) come from the administrator's model prices (`agentPricing`, the
//   table behind Administration → Agent pricing), keyed `openai:<model id>`, handed to `cost` by the caller.
import { Injectable, Optional, type OnModuleInit } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { AiKeyResolver } from '@marinoscar/platform-api/ai';

import { OutboundHttp, OutboundHttpError, type OutboundResponse } from '../../../oauth-client/outbound-http';
import { CREDENTIAL_TIERS } from '../../../service-credentials/service-credential.port';
import { apiKeyShape, ServiceCredentialRegistry } from '../../../service-credentials/service-credential.registry';
import { voiceCredentialRef, type VoiceAuth } from '../../voice.auth';
import { VoiceError } from '../../voice.errors';
import { VoiceSettingsReader } from '../../voice-settings';
import type { DiagnosticStage, VoiceSettingField } from '../../voice.provider';
import { IN_CALL_TOOLS, isInCallToolName, type InCallToolDefinition } from '../in-call-tools';
import type { VoiceLanguage, VoiceModelProvider, VoiceSessionConfig, VoiceSessionRequest, VoiceTurnDetection } from '../voice-model-provider';

export const OPENAI_VOICE_PROVIDER_ID = 'openai';
/** The AI service's provider whose key pays. */
export const OPENAI_VOICE_AI_PROVIDER = 'openai';
export const OPENAI_VOICE_HOST = 'api.openai.com';
/** The Live model when the administrator chose none (OpenAI's default snapshot for new sessions, 2026-12-14; to be confirmed by E64.3). */
export const OPENAI_VOICE_DEFAULT_MODEL = 'gpt-live-1.1';
/** OpenAI's default voice (2026-12-14). */
export const OPENAI_VOICE_DEFAULT_VOICE = 'marin';
/** The API surface the engine opens: the Live API (phone calls), never the Realtime API. */
export const OPENAI_VOICE_API = 'live';
/** Function tools run in the engine's process under the backend Responses model. */
export const OPENAI_VOICE_DELEGATION = 'responses';
/**
 * The DEFAULT estimate per minute of a call, USD: OpenAI's published active-minute price, 2026-12-14 (backend tokens not included;
 * time on hold is active time). The administrator overrides it; never shown as a fact.
 */
export const OPENAI_VOICE_ESTIMATED_COST_PER_MINUTE_USD = 0.05;
/** The model decides when the other party finished, and may be talked over (OpenAI's Live API, 2026-12-14). */
export const OPENAI_VOICE_TURN_DETECTION: VoiceTurnDetection = { mode: 'model', interruptions: true, silenceMs: null };

/** The codes of this provider's diagnostic stages; each has a remedy in `packages/shared/diagnostics.json`. */
export const OPENAI_VOICE_DIAGNOSTIC_CODES = ['AI_KEY_MISSING', 'AUTH_REFUSED', 'NETWORK', 'TIMEOUT', 'AI_MODEL_NOT_REACHABLE', 'UNAVAILABLE'] as const;
type DiagnosticCode = (typeof OPENAI_VOICE_DIAGNOSTIC_CODES)[number];

/** The deadline of one diagnostic request. */
export const OPENAI_VOICE_DIAGNOSE_TIMEOUT_MS = 8_000;
const MAX_BYTES = 64 * 1024;
const MODEL_ID = /^[A-Za-z0-9][\w.-]{0,79}$/;
const VOICE_NAME = /^[a-z][a-z0-9_-]{0,39}$/;

/** The settings keys (see the header). Permanent: E64.15 stores them under these names. */
export const OPENAI_VOICE_SETTING_KEYS = {
  model: 'voice.voice_model.openai.model',
  voice: 'voice.voice_model.openai.voice',
  responsesModel: 'voice.voice_model.openai.responsesModel',
  costPerMinuteUsd: 'voice.voice_model.openai.costPerMinuteUsd',
  standbyCostPerMinuteUsd: 'voice.voice_model.openai.standbyCostPerMinuteUsd',
} as const;

/**
 * The fields the administrator's Voice page shows for this provider (E64.15, #1518), stored under the keys above. The per-minute price
 * is the page's cost field (`costPerMinuteUsd`, a number), so it is not listed here.
 */
export const OPENAI_VOICE_SETTING_FIELDS: readonly VoiceSettingField[] = [
  { name: 'model', label: 'Model', help: 'The OpenAI live voice model. Empty: the default.', pattern: /^(openai:)?[A-Za-z0-9][\w.-]{0,79}$/, maxLength: 87, required: false, placeholder: 'gpt-live-1.1' },
  { name: 'voice', label: 'Voice', help: 'The voice the agent speaks with. Empty: the default.', pattern: VOICE_NAME, maxLength: 40, required: false, placeholder: 'marin' },
  { name: 'responsesModel', label: 'Tools model', help: 'The model the in-call tools run under. Empty: the call engine decides.', pattern: /^(openai:)?[A-Za-z0-9][\w.-]{0,79}$/, maxLength: 87, required: false },
  { name: 'standbyCostPerMinuteUsd', label: 'Standby price per minute (USD)', help: 'Your price per standby minute, for the cost estimate. Empty: unknown.', pattern: /^\d{1,6}(\.\d{1,8})?$/, maxLength: 15, required: false },
];

/** The administrator's settings for this provider, as read; null is not set (or malformed). */
export interface OpenAiVoiceSettings {
  model: string | null;
  voice: string | null;
  responsesModel: string | null;
  costPerMinuteUsd: number | null;
  standbyCostPerMinuteUsd: number | null;
}

/** A price setting: a non-negative decimal of at most 100,000, or null. */
function priceSetting(raw: string | null): number | null {
  if (raw === null || !/^\d{1,6}(\.\d{1,8})?$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n <= 100_000 ? n : null;
}

/** What the provider needs from the AI slice: the rule that picks whose OpenAI key pays. A test replaces it. */
export type OpenAiVoiceKeyResolver = Pick<AiKeyResolver, 'resolve'>;

/** A model id as configured, or null when absent or malformed. An `openai:` prefix is dropped. */
export function modelIdOf(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const id = raw.startsWith(`${OPENAI_VOICE_AI_PROVIDER}:`) ? raw.slice(OPENAI_VOICE_AI_PROVIDER.length + 1) : raw;
  return MODEL_ID.test(id) ? id : null;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Cost

/** A token price, USD per million tokens: the shape of a row of `agentPricing.models` (Administration → Agent pricing). */
export interface TokenPrice {
  inputPerMTok: number;
  outputPerMTok: number;
  cachedInputPerMTok?: number;
}
/** `agentPricing.models`: `'openai:<model id>'` → price (the deployment's, with the user's own on top: `UsagePricingService`). */
export type TokenPriceTable = Readonly<Record<string, TokenPrice>>;

/** The tokens one model used during the call. */
export interface OpenAiVoiceTokenUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
}

/** What the engine reports for one session (LiveKit's plugin reports session seconds and the backend model's tokens). */
export interface OpenAiVoiceUsage {
  /** Seconds the session was active (time on hold included). */
  sessionSeconds: number;
  /** Seconds on standby (inference paused); absent: none. */
  standbySeconds?: number;
  /** Tokens per model: the backend Responses model, or a token-billed voice model. */
  tokens?: readonly OpenAiVoiceTokenUsage[];
}

export interface VoiceCost {
  /** The sum of the parts that have a price: the cost when `costKnown`, otherwise at least this. */
  usd: number;
  /** False when any part used has no administrator's price: never a guess shown as fact. */
  costKnown: boolean;
}

export interface OpenAiVoicePrices {
  /** The administrator's price per active minute; null: unknown. */
  perMinuteUsd: number | null;
  /** Per standby minute; null: unknown. */
  standbyPerMinuteUsd?: number | null;
  /** The administrator's model prices. */
  table: TokenPriceTable;
}

const nonNegative = (n: unknown): number => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0);
const price = (n: unknown): number | null => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null);

/** A usage report in USD. A part used (seconds or tokens above zero) without a price makes the cost unknown; nothing is estimated. */
export function openAiVoiceCost(usage: OpenAiVoiceUsage, prices: OpenAiVoicePrices): VoiceCost {
  let usd = 0;
  let known = true;
  const minutes = (seconds: unknown, perMinute: unknown) => {
    const s = nonNegative(seconds);
    if (s === 0) return;
    const p = price(perMinute);
    if (p === null) known = false;
    else usd += (s / 60) * p;
  };
  minutes(usage?.sessionSeconds, prices?.perMinuteUsd);
  minutes(usage?.standbySeconds, prices?.standbyPerMinuteUsd ?? null);
  for (const t of Array.isArray(usage?.tokens) ? usage.tokens : []) {
    const input = nonNegative(t?.inputTokens);
    const output = nonNegative(t?.outputTokens);
    const cached = Math.min(nonNegative(t?.cachedInputTokens), input);
    if (input + output === 0) continue;
    const id = modelIdOf(t?.model);
    const row = id ? prices?.table?.[`${OPENAI_VOICE_AI_PROVIDER}:${id}`] : undefined;
    const pin = price(row?.inputPerMTok);
    const pout = price(row?.outputPerMTok);
    if (pin === null || pout === null) {
      known = false;
      continue;
    }
    const pcached = price(row?.cachedInputPerMTok) ?? pin;
    usd += ((input - cached) * pin + cached * pcached + output * pout) / 1_000_000;
  }
  return { usd: Math.round(usd * 1_000_000) / 1_000_000, costKnown: known };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The provider

const stage = (id: string, status: DiagnosticStage['status'], code: DiagnosticCode | null, ms: number | null, data?: DiagnosticStage['data']): DiagnosticStage => ({
  id,
  status,
  code,
  remedy: code,
  ms,
  ...(data ? { data } : {}),
});
const skipped = (id: string): DiagnosticStage => stage(id, 'skipped', null, null);

@Injectable()
export class OpenAiVoiceModelProvider implements VoiceModelProvider, OnModuleInit {
  readonly id = OPENAI_VOICE_PROVIDER_ID;
  readonly label = 'OpenAI';
  readonly kind = 'speech_to_speech' as const;
  readonly languages: readonly VoiceLanguage[] = ['en', 'es'];
  readonly credential = 'ai_service' as const;
  readonly hosts: readonly string[] = [OPENAI_VOICE_HOST];
  readonly estimatedCostPerMinuteUsd = OPENAI_VOICE_ESTIMATED_COST_PER_MINUTE_USD;
  readonly diagnosticCodes = OPENAI_VOICE_DIAGNOSTIC_CODES;
  readonly settingFields = OPENAI_VOICE_SETTING_FIELDS;

  /** Set by a test; otherwise the AI slice's resolver, looked up when first needed. */
  keys: OpenAiVoiceKeyResolver | null = null;
  now: () => number = () => performance.now();

  constructor(
    @Optional() private readonly http?: OutboundHttp,
    @Optional() private readonly settingsReader?: VoiceSettingsReader,
    @Optional() private readonly credentials?: ServiceCredentialRegistry,
    @Optional() private readonly modules?: ModuleRef,
  ) {}

  /** Registers the fallback key (`voice.voice_model_openai`): the registry registers only `api_key` providers' references. */
  onModuleInit(): void {
    const ref = voiceCredentialRef('voice_model', this.id);
    if (this.credentials && !this.credentials.get(ref)) this.credentials.register({ ref, label: `${this.label} voice key`, tiers: CREDENTIAL_TIERS, validate: apiKeyShape });
  }

  /** The administrator's settings, read once; a key that is not set, malformed or unreadable is null. */
  async settings(): Promise<OpenAiVoiceSettings> {
    const get = async (key: string): Promise<string | null> => {
      try {
        return (await this.settingsReader?.get(key)) ?? null;
      } catch {
        return null;
      }
    };
    const k = OPENAI_VOICE_SETTING_KEYS;
    const [model, voice, responsesModel, perMinute, standby] = await Promise.all([get(k.model), get(k.voice), get(k.responsesModel), get(k.costPerMinuteUsd), get(k.standbyCostPerMinuteUsd)]);
    return {
      model: modelIdOf(model),
      voice: voice !== null && VOICE_NAME.test(voice) ? voice : null,
      responsesModel: modelIdOf(responsesModel),
      costPerMinuteUsd: priceSetting(perMinute),
      standbyCostPerMinuteUsd: priceSetting(standby),
    };
  }

  /** The Live model id the session opens. */
  async model(): Promise<string> {
    return (await this.settings()).model ?? OPENAI_VOICE_DEFAULT_MODEL;
  }

  async sessionConfig(req: VoiceSessionRequest): Promise<VoiceSessionConfig> {
    if (req?.auth?.kind !== 'ai_service' && req?.auth?.kind !== 'api_key') throw new VoiceError('NOT_CONFIGURED', { reason: 'no_key' });
    if (!this.languages.includes(req.language)) throw new VoiceError('NOT_CONFIGURED', { reason: 'language' });
    const tools = this.toolsOf(req.tools);
    const s = await this.settings();
    return {
      provider: this.id,
      kind: this.kind,
      model: s.model ?? OPENAI_VOICE_DEFAULT_MODEL,
      voice: s.voice ?? OPENAI_VOICE_DEFAULT_VOICE,
      language: req.language,
      turnDetection: { ...OPENAI_VOICE_TURN_DETECTION },
      tools,
      options: { api: OPENAI_VOICE_API, delegation: OPENAI_VOICE_DELEGATION, responsesModel: s.responsesModel },
    };
  }

  /** The tools given, copied as data; the fixed list when none. A tool outside the fixed list is refused. */
  private toolsOf(given: readonly InCallToolDefinition[] | undefined): InCallToolDefinition[] {
    const list = given ?? IN_CALL_TOOLS;
    if (!Array.isArray(list)) throw new VoiceError('NOT_CONFIGURED', { reason: 'unknown_tool' });
    const seen = new Set<string>();
    return list.map((t) => {
      if (!isInCallToolName(t?.name) || seen.has(t.name)) throw new VoiceError('NOT_CONFIGURED', { reason: 'unknown_tool' });
      seen.add(t.name);
      const fixed = IN_CALL_TOOLS.find((f) => f.name === t.name)!;
      // The fixed definition, never a description or schema handed in: the wording is ours.
      return JSON.parse(JSON.stringify(fixed)) as InCallToolDefinition;
    });
  }

  /** The cost of one session from its usage report: the administrator's prices only (`openAiVoiceCost`). */
  async cost(usage: OpenAiVoiceUsage, table: TokenPriceTable): Promise<VoiceCost> {
    const s = await this.settings();
    return openAiVoiceCost(usage, { perMinuteUsd: s.costPerMinuteUsd, standbyPerMinuteUsd: s.standbyCostPerMinuteUsd, table });
  }

  private resolver(): OpenAiVoiceKeyResolver | null {
    if (this.keys) return this.keys;
    if (!this.modules) return null;
    try {
      this.keys = this.modules.get(AiKeyResolver, { strict: false });
      return this.keys;
    } catch {
      return null;
    }
  }

  /** The key for a diagnostic, read into a local only; null when none. */
  private async keyOf(auth: VoiceAuth): Promise<string | null> {
    if (auth?.kind === 'api_key') {
      try {
        const key = auth.key.expose((b) => b.toString('utf8'));
        return key.length > 0 ? key : null;
      } catch {
        // Already wiped.
        return null;
      }
    }
    if (auth?.kind === 'ai_service') {
      const r = this.resolver();
      if (!r) return null;
      try {
        const { apiKey } = await r.resolve(auth.userId, OPENAI_VOICE_AI_PROVIDER, auth.orgId ? { orgId: auth.orgId } : {});
        return typeof apiKey === 'string' && apiKey.length > 0 ? apiKey : null;
      } catch {
        // AI_KEY_REQUIRED, or the AI slice refused: its error is not read.
        return null;
      }
    }
    return null;
  }

  /**
   * `credential` (a key would serve the call), `network` (OpenAI's API answers), `model` (the session's model is listed for the key:
   * `GET /v1/models/<id>`, read-only). Codes and timings only. Never throws.
   */
  async diagnose(auth: VoiceAuth, signal: AbortSignal): Promise<DiagnosticStage[]> {
    const model = await this.model();
    const t0 = this.now();
    const key = await this.keyOf(auth).catch(() => null);
    const credMs = Math.max(0, Math.round(this.now() - t0));
    if (!key) return [stage('credential', 'fail', 'AI_KEY_MISSING', credMs), skipped('network'), skipped('model')];
    const credential = stage('credential', 'pass', null, credMs, { through: auth.kind === 'ai_service' ? 'ai_service' : 'service_credential' });
    if (signal.aborted || !this.http) return [credential, skipped('network'), skipped('model')];

    const t1 = this.now();
    let res: OutboundResponse;
    try {
      res = await this.http.send({
        method: 'GET',
        url: `https://${OPENAI_VOICE_HOST}/v1/models/${encodeURIComponent(model)}`,
        // The key goes into this header object only; the object is not kept.
        headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
        timeoutMs: OPENAI_VOICE_DIAGNOSE_TIMEOUT_MS,
        maxBytes: MAX_BYTES,
        signal,
      });
    } catch (e) {
      const ms = Math.max(0, Math.round(this.now() - t1));
      if (signal.aborted) return [credential, skipped('network'), skipped('model')];
      const timeout = e instanceof OutboundHttpError && e.code === 'timeout';
      return [credential, stage('network', 'fail', timeout ? 'TIMEOUT' : 'NETWORK', ms, { host: OPENAI_VOICE_HOST }), skipped('model')];
    }
    const ms = Math.max(0, Math.round(this.now() - t1));
    const network = stage('network', 'pass', null, ms, { host: OPENAI_VOICE_HOST });
    if (res.status === 401 || res.status === 403) return [stage('credential', 'fail', 'AUTH_REFUSED', credMs, { httpStatus: res.status }), network, skipped('model')];
    if (res.status === 404) return [credential, network, stage('model', 'fail', 'AI_MODEL_NOT_REACHABLE', ms, { model })];
    if (res.status < 200 || res.status >= 300) return [credential, network, stage('model', 'fail', 'UNAVAILABLE', ms, { httpStatus: res.status })];
    return [credential, network, stage('model', 'pass', null, ms, { model })];
  }
}
