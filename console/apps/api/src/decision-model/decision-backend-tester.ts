// The administrator's Test button (E62.15, #1412): one synthetic question (no owner data) to the chosen backend and model, answered with
// a pass or fail, a closed code and the latency. It is a diagnostic: codes, counts and timings only, never content, a provider's message,
// an address or a key (repository AGENTS.md, "A diagnostic makes read calls only"). The real testers are the adapters' (E62.5, #1400, for
// OpenAI Decisions; E62.6, #1401, for the Jev-format backends), routed to by backend (`DecisionBackendTesterDispatcher`).

import type { DecisionBackendSettingValues } from './backends';

/** What the tester is asked: the backend and model chosen on the page (saved or not), and the caller's organisation for the key. */
export interface DecisionBackendTestInput {
  backend: string;
  model: string;
  orgId: string | null;
  signal: AbortSignal;
  /** The backend's settings as the page holds them (Cloudflare's account id, the self-hosted address). Not secret. */
  settings?: Partial<DecisionBackendSettingValues>;
}

/** The closed codes a test answers with. A tester's own code outside the list is reported as `failed`. */
export const DECISION_TEST_CODES = ['ok', 'not_available', 'no_key', 'not_configured', 'unknown_backend', 'unknown_model', 'timeout', 'rejected', 'unavailable', 'failed'] as const;
export type DecisionTestCode = (typeof DECISION_TEST_CODES)[number];

/** A tester's answer. `latencyMs` is the backend call's own time when it made one. */
export interface DecisionBackendTestResult {
  ok: boolean;
  code: DecisionTestCode;
  latencyMs?: number;
}

export interface DecisionBackendTester {
  test(input: DecisionBackendTestInput): Promise<DecisionBackendTestResult>;
}

/** The Nest token the Test button's tester is bound to (the decision model module binds `DecisionBackendTesterDispatcher`). */
export const DECISION_BACKEND_TESTER = Symbol.for('hexactra.decisionModel.backendTester');

/** A tester that calls nothing: the answer for a backend no adapter serves. */
export class UnavailableDecisionBackendTester implements DecisionBackendTester {
  async test(): Promise<DecisionBackendTestResult> {
    return { ok: false, code: 'not_available' };
  }
}
