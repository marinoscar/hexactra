// The Jev-format adapter (E62.6, #1401, epic E62 #1395): the second decision backend family behind the harness's `DecisionPort`, so that
// choosing OpenAI Decisions is a measured choice (white paper §7.4). One adapter for every backend that speaks the Jev format
// (`jev-format.wire.ts`): Cloudflare Clef and Clef-Flash on Workers AI, TypeSafe Jev, and a self-hosted open model behind a small service.
// Decision record console/docs/decisions/decision-model.md ("Backends", "Platform rule", "Pinned versions"); threat model
// console/docs/security-decision-model.md ("The backend key leaks", "Model drift", "A backend outage or slowness").
//
// It mirrors the OpenAI Decisions adapter (E62.5, `openai-decisions.adapter.ts`) exactly: the same `call()` / `port()` shape, the port
// wrapped in `safeDecisionPort`, the same closed codes (`DECISION_CALL_CODES`), the 2 s deadline merged with the caller's signal, the
// pinned version logged per call, one span per call, usage counted through `DecisionUsage`, the console's `OutboundHttp` and no SDK.
//
// THE KEY. The platform AI service has no Cloudflare or TypeSafe provider, so a Jev-format backend's key is a SERVICE CREDENTIAL
// (`decision_model.<cloudflare_clef|typesafe_jev|jev_self_hosted>`), the organisation's or the deployment's tier, kept and resolved
// exactly as web search keeps its providers' keys (`apps/api/src/service-credentials/`). It is resolved on the server at the moment of each
// call, read into the Authorization header at the last moment, and wiped after the request. It is in no setting, result, error, log line,
// span attribute, usage row or Test answer (test/decision-model-jev-format.spec.ts plants one). A self-hosted service may take no key.
//
// THE ADDRESS. TypeSafe's is fixed; Cloudflare's is built from the account id in the administrator's settings; a self-hosted service's is
// the administrator's address. Each goes through `OutboundHttp`'s address check (https, a public address, pinned, no redirect). Only a
// self-hosted service the administrator marked as on their private network may be a private address or http, and then that host only.
import { Injectable, Logger, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { safeDecisionPort, type DecisionPort, type DecisionQuestion, type DecisionResult } from '@marinoscar/hexactra-agent';
import { SpanStatusCode, trace } from '@opentelemetry/api';

import { OutboundHttp, OutboundHttpError, type OutboundResponse } from '../oauth-client/outbound-http';
import type { SecretBytes } from '../secrets/secrets-provider.port';
import { SERVICE_CREDENTIAL_PORT, type ServiceCredentialPort } from '../service-credentials/service-credential.port';
import { decisionBackendOf, decisionCredentialRefOf, type DecisionBackend, type DecisionBackendSettingValues } from './backends';
import { DECISION_CREDENTIAL_TIERS } from './decision-key-status';
import { DecisionUsage } from './decision-usage.service';
import { estimatedCostUsd } from './openai-decisions.wire';
import { fromJevResponse, jevEndpoint, jevRequestJson, jevRequestProblem, jevStatusCode, type DecisionCallCode } from './jev-format.wire';

/** The deadline of one call; after it the round goes to the LLM (the same as OpenAI Decisions'). */
export const JEV_TIMEOUT_MS = 2_000;
/** The most bytes read from a reply. */
export const JEV_MAX_BYTES = 512 * 1024;
/**
 * Published prices, USD per million input tokens (output is free), 2026-12-06. A cost from them is an estimate, never a bill. A
 * self-hosted service costs nothing per call here (its GPU is the operator's).
 */
export const JEV_USD_PER_MILLION_INPUT_TOKENS: Readonly<Record<string, number>> = {
  'cloudflare-clef': 0.038,
  'typesafe-jev': 0.042,
  'jev-self-hosted': 0,
};

/** What the adapter needs from the service credentials port: the rule that resolves a key by tier. A test replaces it. */
export type JevKeyResolver = Pick<ServiceCredentialPort, 'resolveDetailed'>;

/** Whose call this is. `orgId` picks the organisation's key; `userId` and `runId` are where usage is counted (none: not counted). */
export interface JevWho {
  userId: string | null;
  orgId: string | null;
  runId?: string | null;
}

export interface JevCallOptions {
  /** The catalog id of the Jev-format backend (`cloudflare-clef`, `typesafe-jev`, `jev-self-hosted`). */
  backend: string;
  /** The model sent (default: the backend's default model): the administrator's choice (E62.15). */
  model?: string;
  /** The configured pin, used as the model version when the reply names no model. Default: the model. */
  modelVersion?: string;
  /** The call's deadline in ms (default {@link JEV_TIMEOUT_MS}). */
  timeoutMs?: number;
  /** The backend's settings: Cloudflare's account id, the self-hosted address. Not secret. */
  settings?: Partial<DecisionBackendSettingValues>;
}

/** One call's outcome: the port's result, or a closed code. `modelVersion` and `latencyMs` are set either way. */
export type JevCallOutcome = { ok: true; result: DecisionResult; estimatedCostUsd: number } | { ok: false; code: DecisionCallCode; modelVersion: string; latencyMs: number };

const MODEL_ID = /^[\w.:-]{1,80}$/;

/** A transport refusal as a closed code. The error's message is never read. */
function transportCode(e: unknown, deadline: AbortSignal): DecisionCallCode {
  if (deadline.aborted) return 'timeout';
  if (e instanceof OutboundHttpError) {
    if (e.code === 'timeout' || e.code === 'aborted') return 'timeout';
    if (e.code === 'too_large') return 'bad_response';
  }
  return 'unavailable';
}

/** A catalog backend that speaks the Jev format, or null. */
export function jevBackendOf(id: string): DecisionBackend | null {
  const b = decisionBackendOf(id);
  return b && b.family === 'jev' ? b : null;
}

@Injectable()
export class JevFormatAdapter {
  private readonly log = new Logger('JevFormat');
  /** Set by a test; otherwise the service credentials port, looked up when first needed. */
  keys: JevKeyResolver | null = null;
  /** The clock of latencies (a test may replace it). */
  now: () => number = () => performance.now();

  constructor(
    private readonly http: OutboundHttp,
    @Optional() private readonly usage?: DecisionUsage,
    @Optional() private readonly modules?: ModuleRef,
  ) {}

  /** The backend and model for logs and settings: "TypeSafe Jev jev-1.14.0". Never a key, never an address. */
  label(backendId: string, model?: string): string {
    const b = jevBackendOf(backendId);
    if (!b) return 'Jev format (unknown backend)';
    return `${b.label} ${model && MODEL_ID.test(model) ? model : b.defaultModel}`;
  }

  /**
   * The port a run (or any caller) is handed: `call` with null for every failure, wrapped in `safeDecisionPort` so even a bug here can
   * never throw into a round. One per run: `who` names the organisation whose key pays and the run whose usage it counts.
   */
  port(who: JevWho, opts: JevCallOptions): DecisionPort {
    return safeDecisionPort({
      ask: async (state, questions, signal) => {
        const out = await this.call(who, state, questions, signal, opts);
        return out.ok ? out.result : null;
      },
      label: () => this.label(opts.backend, opts.model),
    });
  }

  private resolver(): JevKeyResolver | null {
    if (this.keys) return this.keys;
    if (!this.modules) return null;
    try {
      this.keys = this.modules.get<ServiceCredentialPort>(SERVICE_CREDENTIAL_PORT, { strict: false });
      return this.keys;
    } catch {
      return null;
    }
  }

  /**
   * One call, with its closed code. Never throws. The caller's `signal` and the deadline both end it; a caller's abort is `timeout` and is
   * not counted (no answer was waited for). `no_key`, a backend that is not configured and a question set the format cannot carry make no
   * request and are not counted.
   */
  async call(who: JevWho, state: string, questions: readonly DecisionQuestion[], signal: AbortSignal, opts: JevCallOptions): Promise<JevCallOutcome> {
    const backend = jevBackendOf(opts.backend);
    const backendId = backend ? backend.id : 'unknown';
    const model = opts.model && MODEL_ID.test(opts.model) ? opts.model : (backend?.defaultModel ?? 'unknown');
    const pin = opts.modelVersion && MODEL_ID.test(opts.modelVersion) ? opts.modelVersion : model;
    const timeoutMs = opts.timeoutMs && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : JEV_TIMEOUT_MS;
    const endpoint = backend ? jevEndpoint(backend.id, model, opts.settings ?? {}) : null;
    const started = this.now();
    return trace.getTracer('hexactra-console.decision-model').startActiveSpan('decision_model.call', async (span) => {
      span.setAttribute('decision_model.backend', backendId);
      span.setAttribute('decision_model.questions', questions.length);
      if (endpoint) span.setAttribute('server.address', endpoint.host);
      let outcome: JevCallOutcome;
      let counted = true;
      try {
        const r = backend && endpoint ? await this.exchange(who, backend, endpoint, model, state, questions, signal, timeoutMs) : ('unavailable' as const);
        const latencyMs = Math.max(0, Math.round(this.now() - started));
        if (typeof r === 'string') {
          outcome = { ok: false, code: r, modelVersion: pin, latencyMs };
          // No request was sent (no key, not configured, nothing the format can carry), or the caller gave up: nothing to count.
          counted = !!backend && !!endpoint && r !== 'no_key' && !(r === 'timeout' && signal.aborted) && jevRequestProblem(questions) === null;
        } else {
          const modelVersion = r.model ?? pin;
          const inputTokens = r.inputTokens;
          const cost = estimatedCostUsd(inputTokens, JEV_USD_PER_MILLION_INPUT_TOKENS[backendId] ?? 0);
          outcome = { ok: true, estimatedCostUsd: cost, result: { answers: r.answers, backend: backendId, model, modelVersion, latencyMs, inputTokens } };
        }
      } catch {
        // Nothing above should throw; if it does, the round still goes to the LLM.
        outcome = { ok: false, code: 'unavailable', modelVersion: pin, latencyMs: Math.max(0, Math.round(this.now() - started)) };
      }
      const modelVersion = outcome.ok ? outcome.result.modelVersion : outcome.modelVersion;
      const latencyMs = outcome.ok ? outcome.result.latencyMs : outcome.latencyMs;
      const tokens = outcome.ok ? (outcome.result.inputTokens ?? 0) : 0;
      const code = outcome.ok ? 'ok' : outcome.code;
      span.setAttribute('decision_model.model_version', modelVersion);
      span.setAttribute('decision_model.outcome', code);
      span.setAttribute('decision_model.latency_ms', latencyMs);
      span.setAttribute('decision_model.input_tokens', tokens);
      if (!outcome.ok) span.setStatus({ code: SpanStatusCode.ERROR, message: outcome.code });
      span.end();
      this.log.log(`decision call backend=${backendId} model=${model} version=${modelVersion} outcome=${code} questions=${questions.length} latencyMs=${latencyMs} inputTokens=${tokens}`);
      if (counted && who.userId && this.usage) {
        try {
          await this.usage.record({ userId: who.userId, runId: who.runId ?? null, backend: backendId, modelVersion, failed: !outcome.ok, inputTokens: tokens, estimatedCostUsd: outcome.ok ? outcome.estimatedCostUsd : 0 });
        } catch {
          // Counting never changes a call's outcome.
        }
      }
      return outcome;
    });
  }

  /** The backend's key, or null when it has none; `no_key` when one is needed and none resolves. The caller wipes it. */
  private async key(who: JevWho, backend: DecisionBackend): Promise<SecretBytes | null | 'no_key'> {
    const ref = decisionCredentialRefOf(backend);
    const resolver = this.resolver();
    if (!ref || !resolver) return backend.keyRequired ? 'no_key' : null;
    try {
      // `userId` is not read: the user tier is not consulted.
      const r = await resolver.resolveDetailed(ref, { userId: who.userId ?? '', orgId: who.orgId }, { allowTiers: DECISION_CREDENTIAL_TIERS, ...(who.runId ? { runId: who.runId } : {}) });
      if (r.found) return r.found.value;
    } catch {
      // The credentials store refused: the error is not read further.
    }
    return backend.keyRequired ? 'no_key' : null;
  }

  /** The key, the request and the reply, as the reply's reading or a closed code. */
  private async exchange(who: JevWho, backend: DecisionBackend, endpoint: NonNullable<ReturnType<typeof jevEndpoint>>, model: string, state: string, questions: readonly DecisionQuestion[], signal: AbortSignal, timeoutMs: number) {
    if (signal.aborted) return 'timeout' as const;
    if (jevRequestProblem(questions)) return 'bad_response' as const;
    const key = await this.key(who, backend);
    if (key === 'no_key') return 'no_key' as const;
    let res: OutboundResponse;
    const deadline = AbortSignal.timeout(timeoutMs);
    try {
      if (signal.aborted) return 'timeout' as const;
      const both = AbortSignal.any([signal, deadline]);
      const body = jevRequestJson(model, state, questions);
      const send = (authorization: string | null) =>
        this.http.send({
          method: 'POST',
          url: endpoint.url,
          // The key goes into this header object only; the object is not kept.
          headers: { ...(authorization ? { authorization } : {}), 'content-type': 'application/json', accept: 'application/json' },
          body,
          timeoutMs,
          maxBytes: JEV_MAX_BYTES,
          signal: both,
          ...(endpoint.allowedHosts.length ? { allowedHosts: endpoint.allowedHosts, allowInsecureHttp: endpoint.allowInsecureHttp } : {}),
        });
      res = key ? await key.expose((bytes) => send(`Bearer ${bytes.toString('utf8')}`)) : await send(null);
    } catch (e) {
      return transportCode(e, deadline);
    } finally {
      if (key) key.wipe();
    }
    if (signal.aborted || deadline.aborted) return 'timeout' as const;
    if (res.status < 200 || res.status >= 300) return jevStatusCode(res.status, res.body);
    return fromJevResponse(res.body, questions);
  }
}
