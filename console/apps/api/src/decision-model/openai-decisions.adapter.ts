// The OpenAI Decisions adapter (E62.5, #1400, epic E62 #1395): the first decision backend behind the harness's `DecisionPort`. Decision
// record console/docs/decisions/decision-model.md ("Backends", "Platform rule", "Pinned versions"); threat model
// console/docs/security-decision-model.md ("The backend key leaks", "Model drift", "A backend outage or slowness").
//
//   POST https://api.openai.com/v1/decisions   (the wire format: `openai-decisions.wire.ts`)
//   header Authorization: Bearer <the organisation's OpenAI key>
//
// THE PLATFORM RULE. The platform AI service has no decision call yet (the seam request: console/docs/decision-model-seam-request.md).
// Until it ships, the call goes through the console's own outbound HTTP client (`OutboundHttp`: address checked and pinned, no redirect,
// a byte cap), as web search calls its providers. No provider SDK, nothing patched into `@marinoscar/platform-*`.
//
// THE KEY is the organisation's OpenAI key (or the deployment's), the one Administration → AI holds, resolved on the server at the moment
// of each call by the AI service's own rule (`AiKeyResolver.resolveForSystem`): no key field of its own. It is read into the header at the
// last moment and is in no result, error, log line, span attribute or usage row (test/decision-model-openai-decisions.spec.ts plants one).
//
// THE GUARANTEES of the port: `ask` never throws; a timeout (default 2 s, merged with the caller's signal), a 429, a 5xx, a refusal, a
// malformed reply or no key gives null, and the round goes to the LLM. `call` gives the same outcome with its closed code (for the
// administrator's Test and for counting). Every call logs its backend, pinned model version, outcome, latency and input tokens, makes one
// span with the same (never content), and counts its usage (calls, failures, input tokens, an ESTIMATED cost) in `dm_usage_daily` and, in a
// run, `dm_run_usage`.
import { Injectable, Logger, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { AiKeyResolver } from '@marinoscar/platform-api/ai';
import { safeDecisionPort, type DecisionPort, type DecisionQuestion, type DecisionResult } from '@marinoscar/hexactra-agent';
import { SpanStatusCode, trace } from '@opentelemetry/api';

import { OutboundHttp, OutboundHttpError, type OutboundResponse } from '../oauth-client/outbound-http';
import { DecisionUsage } from './decision-usage.service';
import { estimatedCostUsd, fromOpenAIDecisionsResponse, openAIDecisionsStatusCode, toOpenAIDecisionsRequest, type DecisionCallCode } from './openai-decisions.wire';

/** The backend's permanent id, as the administrator's settings name it (E62.15's `backends.ts` uses the same id). */
export const OPENAI_DECISIONS_BACKEND = 'openai';
export const OPENAI_DECISIONS_HOST = 'api.openai.com';
export const OPENAI_DECISIONS_ENDPOINT = `https://${OPENAI_DECISIONS_HOST}/v1/decisions`;
/** The decision model: the only one the API offers (December 2026). Sent as the request's `model`. */
export const OPENAI_DECISIONS_MODEL = 'gpt-6-luna';
/** The deadline of one call; after it the round goes to the LLM. */
export const OPENAI_DECISIONS_TIMEOUT_MS = 2_000;
/** The most bytes read from a reply (400 questions with their distributions fit well inside). */
export const OPENAI_DECISIONS_MAX_BYTES = 512 * 1024;
/** The published price, USD per million input tokens (output is free), 2026-12-05. A cost from it is an estimate, never a bill. */
export const OPENAI_DECISIONS_USD_PER_MILLION_INPUT_TOKENS = 0.1;
/** The AI service's provider whose key pays. */
export const OPENAI_KEY_PROVIDER = 'openai';

/** What the adapter needs from the AI slice: the rule that gives the key a system call is paid with. A test replaces it. */
export type DecisionKeyResolver = Pick<AiKeyResolver, 'resolveForSystem'>;

/** Whose call this is. `orgId` picks the organisation's key; `userId` and `runId` are where usage is counted (none: not counted). */
export interface OpenAIDecisionsWho {
  userId: string | null;
  orgId: string | null;
  runId?: string | null;
}

export interface OpenAIDecisionsCallOptions {
  /** The model sent (default {@link OPENAI_DECISIONS_MODEL}): the administrator's choice (E62.15). */
  model?: string;
  /** The configured pin, used as the model version when the reply names no model. Default: the model. */
  modelVersion?: string;
  /** The call's deadline in ms (default {@link OPENAI_DECISIONS_TIMEOUT_MS}). */
  timeoutMs?: number;
}

/** One call's outcome: the port's result, or a closed code. `modelVersion` and `latencyMs` are set either way. */
export type OpenAIDecisionsCallOutcome =
  | { ok: true; result: DecisionResult; estimatedCostUsd: number }
  | { ok: false; code: DecisionCallCode; modelVersion: string; latencyMs: number };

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

@Injectable()
export class OpenAIDecisionsAdapter {
  private readonly log = new Logger('OpenAIDecisions');
  /** Set by a test; otherwise the AI slice's resolver, looked up when first needed. */
  keys: DecisionKeyResolver | null = null;
  /** The clock of latencies (a test may replace it). */
  now: () => number = () => performance.now();

  constructor(
    private readonly http: OutboundHttp,
    @Optional() private readonly usage?: DecisionUsage,
    @Optional() private readonly modules?: ModuleRef,
  ) {}

  /** The backend and model for logs and settings. Never a key, never an address. */
  label(model: string = OPENAI_DECISIONS_MODEL): string {
    return `OpenAI Decisions ${MODEL_ID.test(model) ? model : OPENAI_DECISIONS_MODEL}`;
  }

  /**
   * The port a run (or any caller) is handed: `call` with null for every failure, wrapped in `safeDecisionPort` so even a bug here can
   * never throw into a round. One per run: `who` names the organisation whose key pays and the run whose usage it counts.
   */
  port(who: OpenAIDecisionsWho, opts: OpenAIDecisionsCallOptions = {}): DecisionPort {
    return safeDecisionPort({
      ask: async (state, questions, signal) => {
        const out = await this.call(who, state, questions, signal, opts);
        return out.ok ? out.result : null;
      },
      label: () => this.label(opts.model),
    });
  }

  private resolver(): DecisionKeyResolver | null {
    if (this.keys) return this.keys;
    if (!this.modules) return null;
    try {
      this.keys = this.modules.get(AiKeyResolver, { strict: false });
      return this.keys;
    } catch {
      return null;
    }
  }

  /**
   * One call, with its closed code. Never throws. The caller's `signal` and the deadline both end it; a caller's abort is `timeout` and is
   * not counted (no answer was waited for). `no_key` makes no request and is not counted.
   */
  async call(who: OpenAIDecisionsWho, state: string, questions: readonly DecisionQuestion[], signal: AbortSignal, opts: OpenAIDecisionsCallOptions = {}): Promise<OpenAIDecisionsCallOutcome> {
    const model = opts.model && MODEL_ID.test(opts.model) ? opts.model : OPENAI_DECISIONS_MODEL;
    const pin = opts.modelVersion && MODEL_ID.test(opts.modelVersion) ? opts.modelVersion : model;
    const timeoutMs = opts.timeoutMs && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : OPENAI_DECISIONS_TIMEOUT_MS;
    const started = this.now();
    return trace.getTracer('hexactra-console.decision-model').startActiveSpan('decision_model.call', async (span) => {
      span.setAttribute('decision_model.backend', OPENAI_DECISIONS_BACKEND);
      span.setAttribute('decision_model.questions', questions.length);
      span.setAttribute('server.address', OPENAI_DECISIONS_HOST);
      let outcome: OpenAIDecisionsCallOutcome;
      let counted = true;
      try {
        const r = await this.exchange(who, model, state, questions, signal, timeoutMs);
        const latencyMs = Math.max(0, Math.round(this.now() - started));
        if (typeof r === 'string') {
          outcome = { ok: false, code: r, modelVersion: pin, latencyMs };
          // No request was sent (no key, nothing to ask), or the caller gave up: nothing to count.
          counted = r !== 'no_key' && !(r === 'timeout' && signal.aborted) && questions.length > 0;
        } else {
          const modelVersion = r.model ?? pin;
          const inputTokens = r.inputTokens;
          const cost = estimatedCostUsd(inputTokens, OPENAI_DECISIONS_USD_PER_MILLION_INPUT_TOKENS);
          outcome = { ok: true, estimatedCostUsd: cost, result: { answers: r.answers, backend: OPENAI_DECISIONS_BACKEND, model, modelVersion, latencyMs, inputTokens } };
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
      this.log.log(`decision call backend=${OPENAI_DECISIONS_BACKEND} model=${model} version=${modelVersion} outcome=${code} questions=${questions.length} latencyMs=${latencyMs} inputTokens=${tokens}`);
      if (counted && who.userId && this.usage) {
        try {
          await this.usage.record({ userId: who.userId, runId: who.runId ?? null, backend: OPENAI_DECISIONS_BACKEND, modelVersion, failed: !outcome.ok, inputTokens: tokens, estimatedCostUsd: outcome.ok ? outcome.estimatedCostUsd : 0 });
        } catch {
          // Counting never changes a call's outcome.
        }
      }
      return outcome;
    });
  }

  /** The key, the request and the reply, as the reply's reading or a closed code. */
  private async exchange(who: OpenAIDecisionsWho, model: string, state: string, questions: readonly DecisionQuestion[], signal: AbortSignal, timeoutMs: number) {
    if (signal.aborted) return 'timeout' as const;
    if (questions.length === 0) return 'bad_response' as const;
    const resolver = this.resolver();
    if (!resolver) return 'no_key' as const;
    let apiKey: string;
    try {
      ({ apiKey } = await resolver.resolveForSystem(OPENAI_KEY_PROVIDER, who.orgId ? { orgId: who.orgId } : {}));
    } catch {
      // AI_KEY_REQUIRED (no organisation or deployment key), or the AI slice refused: the error is not read further.
      return 'no_key' as const;
    }
    if (typeof apiKey !== 'string' || apiKey.length === 0) return 'no_key' as const;
    if (signal.aborted) return 'timeout' as const;
    const deadline = AbortSignal.timeout(timeoutMs);
    const both = AbortSignal.any([signal, deadline]);
    const body = JSON.stringify(toOpenAIDecisionsRequest(model, state, questions));
    let res: OutboundResponse;
    try {
      res = await this.http.send({
        method: 'POST',
        url: OPENAI_DECISIONS_ENDPOINT,
        // The key goes into this header object only; the object is not kept.
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', accept: 'application/json' },
        body,
        timeoutMs,
        maxBytes: OPENAI_DECISIONS_MAX_BYTES,
        signal: both,
      });
    } catch (e) {
      return transportCode(e, deadline);
    }
    if (signal.aborted || deadline.aborted) return 'timeout' as const;
    if (res.status < 200 || res.status >= 300) return openAIDecisionsStatusCode(res.status, res.body);
    return fromOpenAIDecisionsResponse(res.body, questions);
  }
}
