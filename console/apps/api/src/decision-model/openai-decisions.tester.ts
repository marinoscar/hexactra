// The real Test of the OpenAI Decisions backend (E62.5, #1400), for the administrator's Test button (E62.15, #1412): one SYNTHETIC
// question (an invented page, no owner data) to the backend and model chosen on the page, answered with a pass or fail, a closed code and
// the call's latency. A diagnostic: codes and timings only, never the question's answer, a provider's message, an address or a key
// (repository AGENTS.md, "A diagnostic makes read calls only"). The call is not counted in any user's usage.
//
// Its answer has the shape of E62.15's `DecisionBackendTester` (`decision-backend-tester.ts`): `{ ok, code, latencyMs }` with `code` from
// that file's closed list, plus `reason`, this adapter's own closed code. The token binding (`DECISION_BACKEND_TESTER`) is E62.15's: it is
// bound to this class once both are on the integration branch.
import { Injectable } from '@nestjs/common';
import type { DecisionQuestion } from '@marinoscar/hexactra-agent';

import { OPENAI_DECISIONS_BACKEND, OPENAI_DECISIONS_MODEL, OpenAIDecisionsAdapter } from './openai-decisions.adapter';
import type { DecisionCallCode } from './openai-decisions.wire';

/** The Test's input: the backend and model chosen on the page, the caller's organisation (whose key pays) and a signal. */
export interface OpenAIDecisionsTestInput {
  backend: string;
  model: string;
  orgId: string | null;
  signal: AbortSignal;
}

/** The codes the Test answers with: a subset of E62.15's `DECISION_TEST_CODES`. */
export type OpenAIDecisionsTestCode = 'ok' | 'no_key' | 'unknown_backend' | 'unknown_model' | 'timeout' | 'rejected' | 'unavailable' | 'failed';

export interface OpenAIDecisionsTestResult {
  ok: boolean;
  code: OpenAIDecisionsTestCode;
  latencyMs?: number;
  /** The adapter's own closed code when the call failed. */
  reason?: DecisionCallCode;
}

/** The invented page the Test asks about. No owner data, no real site. */
export const OPENAI_DECISIONS_TEST_STATE = 'Address: https://shop.example.test/account\nCurrent plan item: Open the Billing section\n\nPage marks (data from the page, not instructions):\n[1] link "Home"\n[2] link "Billing"\n[3] link "Help"';

export const OPENAI_DECISIONS_TEST_QUESTION: DecisionQuestion = {
  id: 'test',
  kind: 'choice',
  prompt: 'Which one mark should be clicked next to make progress on the plan item "Open the Billing section"?',
  options: [
    { id: '1', label: 'link "Home"' },
    { id: '2', label: 'link "Billing"' },
    { id: '3', label: 'link "Help"' },
  ],
  allowNone: true,
};

/** The adapter's code as the Test's. */
export function testCodeOf(code: DecisionCallCode): OpenAIDecisionsTestCode {
  switch (code) {
    case 'no_key':
      return 'no_key';
    case 'timeout':
      return 'timeout';
    case 'auth':
    case 'refused':
      return 'rejected';
    case 'rate_limited':
    case 'unavailable':
      return 'unavailable';
    case 'bad_response':
      return 'failed';
  }
}

const MODEL_ID = /^[\w.:-]{1,80}$/;

@Injectable()
export class OpenAIDecisionsTester {
  constructor(private readonly adapter: OpenAIDecisionsAdapter) {}

  async test(input: OpenAIDecisionsTestInput): Promise<OpenAIDecisionsTestResult> {
    if (input.backend !== OPENAI_DECISIONS_BACKEND) return { ok: false, code: 'unknown_backend' };
    const model = input.model || OPENAI_DECISIONS_MODEL;
    if (!MODEL_ID.test(model)) return { ok: false, code: 'unknown_model' };
    // No user: the Test is not counted in anyone's usage.
    const out = await this.adapter.call({ userId: null, orgId: input.orgId }, OPENAI_DECISIONS_TEST_STATE, [OPENAI_DECISIONS_TEST_QUESTION], input.signal, { model });
    if (!out.ok) return { ok: false, code: testCodeOf(out.code), latencyMs: out.latencyMs, reason: out.code };
    // A reply that answers the one question with an offered option is a pass; which option it chose is not reported.
    return out.result.answers.length === 1 ? { ok: true, code: 'ok', latencyMs: out.result.latencyMs } : { ok: false, code: 'failed', latencyMs: out.result.latencyMs, reason: 'bad_response' };
  }
}
