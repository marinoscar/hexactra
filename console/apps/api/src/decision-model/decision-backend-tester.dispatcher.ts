// The administrator's Test (E62.15) routed by backend (E62.6, #1401): `openai` to OpenAI Decisions' tester (E62.5), a Jev-format backend
// (`cloudflare-clef`, `typesafe-jev`, `jev-self-hosted`) to the Jev-format tester, anything else `unknown_backend` without a call. It is what
// `DECISION_BACKEND_TESTER` is bound to. The admin service keeps only `ok`, a closed `code` and `latencyMs` of what a tester answers.
import { Injectable } from '@nestjs/common';

import { decisionBackendOf } from './backends';
import type { DecisionBackendTester, DecisionBackendTestInput, DecisionBackendTestResult } from './decision-backend-tester';
import { JevFormatTester } from './jev-format.tester';
import { OpenAIDecisionsTester } from './openai-decisions.tester';

@Injectable()
export class DecisionBackendTesterDispatcher implements DecisionBackendTester {
  constructor(
    private readonly openai: OpenAIDecisionsTester,
    private readonly jev: JevFormatTester,
  ) {}

  async test(input: DecisionBackendTestInput): Promise<DecisionBackendTestResult> {
    const backend = decisionBackendOf(input.backend);
    if (!backend) return { ok: false, code: 'unknown_backend' };
    const r = backend.family === 'openai' ? await this.openai.test(input) : await this.jev.test(input);
    return { ok: r.ok, code: r.code, ...(r.latencyMs !== undefined ? { latencyMs: r.latencyMs } : {}) };
  }
}
