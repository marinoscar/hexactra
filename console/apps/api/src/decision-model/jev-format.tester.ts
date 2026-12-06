// The real Test of a Jev-format backend (E62.6, #1401), for the administrator's Test button (E62.15, #1412): the same SYNTHETIC question
// as OpenAI Decisions' Test (an invented page, no owner data) to the backend, model and settings chosen on the page, answered with a pass
// or fail, a closed code and the call's latency. A diagnostic: codes and timings only, never the question's answer, a provider's message,
// an address, an account id or a key (repository AGENTS.md, "A diagnostic makes read calls only"). The call is not counted in any user's
// usage. The decision model module routes the Test here by backend (`DecisionBackendTesterDispatcher`).
import { Injectable } from '@nestjs/common';

import { backendConfigured, isBackendModel, type DecisionBackendSettingValues } from './backends';
import { JevFormatAdapter, jevBackendOf } from './jev-format.adapter';
import { OPENAI_DECISIONS_TEST_QUESTION, OPENAI_DECISIONS_TEST_STATE, testCodeOf, type OpenAIDecisionsTestCode } from './openai-decisions.tester';
import type { DecisionCallCode } from './jev-format.wire';

export interface JevFormatTestInput {
  backend: string;
  model: string;
  orgId: string | null;
  signal: AbortSignal;
  /** The backend's settings as the page holds them (saved, or changed and not yet saved). Not secret. */
  settings?: Partial<DecisionBackendSettingValues>;
}

/** The codes the Test answers with: a subset of E62.15's `DECISION_TEST_CODES`. */
export type JevFormatTestCode = OpenAIDecisionsTestCode | 'not_configured';

export interface JevFormatTestResult {
  ok: boolean;
  code: JevFormatTestCode;
  latencyMs?: number;
  /** The adapter's own closed code when the call failed. */
  reason?: DecisionCallCode;
}

@Injectable()
export class JevFormatTester {
  constructor(private readonly adapter: JevFormatAdapter) {}

  async test(input: JevFormatTestInput): Promise<JevFormatTestResult> {
    const backend = jevBackendOf(input.backend);
    if (!backend) return { ok: false, code: 'unknown_backend' };
    const model = input.model || backend.defaultModel;
    if (!isBackendModel(backend, model)) return { ok: false, code: 'unknown_model' };
    const settings = input.settings ?? {};
    if (!backendConfigured(backend, settings)) return { ok: false, code: 'not_configured' };
    // No user: the Test is not counted in anyone's usage.
    const out = await this.adapter.call({ userId: null, orgId: input.orgId }, OPENAI_DECISIONS_TEST_STATE, [OPENAI_DECISIONS_TEST_QUESTION], input.signal, { backend: backend.id, model, settings });
    if (!out.ok) return { ok: false, code: testCodeOf(out.code), latencyMs: out.latencyMs, reason: out.code };
    // A reply that answers the one question with an offered option is a pass; which option it chose is not reported.
    return out.result.answers.length === 1 ? { ok: true, code: 'ok', latencyMs: out.result.latencyMs } : { ok: false, code: 'failed', latencyMs: out.result.latencyMs, reason: 'bad_response' };
  }
}
