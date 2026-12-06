import type { PlatformApiClient } from '@marinoscar/platform-web/core';

/** A way of running (E62.15): today's agent, the decision model, or the two compared. */
export type DecisionModelMode = 'standard' | 'decision_model' | 'compare';

/** One backend of `GET /api/admin/decision-model`. */
export interface DecisionBackendView {
  id: string;
  label: string;
  models: { id: string; label: string }[];
  defaultModel: string;
  keyProvider: string;
  /** `ai_provider`: the organisation's AI key (OpenAI). `service_credential`: a key set on the Decision model page (`decision_model.<keyProvider>`). */
  keySource: 'ai_provider' | 'service_credential';
  keyRequired: boolean;
  settings: ('cloudflareAccountId' | 'selfHostedBaseUrl')[];
}

/** The settings a Jev-format backend needs besides its model (E62.6). Not secret. */
export interface DecisionBackendSettings {
  cloudflareAccountId: string;
  selfHostedBaseUrl: string;
  selfHostedPrivate: boolean;
}

/** `GET|PUT /api/admin/decision-model` (`system_settings:read`, writes `system_settings:write`). */
export interface DecisionModelAdmin extends DecisionBackendSettings {
  enabled: boolean;
  backend: string;
  model: string;
  keyPresent: boolean;
  configured: boolean;
  backends: DecisionBackendView[];
}

/** `POST /api/admin/decision-model/test`: a closed code and the latency, never a message. */
export interface DecisionModelTest {
  ok: boolean;
  code: string;
  latencyMs: number;
  backend: string;
  model: string;
}

/** `GET|PUT /api/me/decision-model` (`user_settings:read`, writes `user_settings:write`). */
export interface DecisionModelMe {
  adminEnabled: boolean;
  available: boolean;
  enabled: boolean;
  defaultMode: DecisionModelMode;
}

export const getDecisionModelAdmin = (api: PlatformApiClient) => api.get<DecisionModelAdmin>('/admin/decision-model');
export const putDecisionModelAdmin = (api: PlatformApiClient, body: Partial<Pick<DecisionModelAdmin, 'enabled' | 'backend' | 'model'> & DecisionBackendSettings>) => api.put<DecisionModelAdmin>('/admin/decision-model', body);
export const testDecisionModel = (api: PlatformApiClient, body: { backend?: string; model?: string } & Partial<DecisionBackendSettings>) => api.post<DecisionModelTest>('/admin/decision-model/test', body);

/** The service of a Jev-format backend's key (`/api/service-credentials`, write-only). */
export const DECISION_KEY_SERVICE = 'decision_model';
/** One key reference as `/api/service-credentials` lists it. Never a value. */
export interface DecisionKeyStatus {
  service: string;
  name: string;
  tiers: Record<'user' | 'organization' | 'system', { set: boolean }>;
}
export const listDecisionKeys = async (api: PlatformApiClient) => (await api.get<DecisionKeyStatus[]>('/service-credentials')).filter((c) => c.service === DECISION_KEY_SERVICE);
export const saveDecisionKey = (api: PlatformApiClient, name: string, value: string) => api.put(`/service-credentials/admin/${DECISION_KEY_SERVICE}/${name}`, { value });
export const removeDecisionKey = (api: PlatformApiClient, name: string) => api.delete(`/service-credentials/admin/${DECISION_KEY_SERVICE}/${name}`);
export const getDecisionModelMe = (api: PlatformApiClient) => api.get<DecisionModelMe>('/me/decision-model');
export const putDecisionModelMe = (api: PlatformApiClient, body: Partial<Pick<DecisionModelMe, 'enabled' | 'defaultMode'>>) => api.put<DecisionModelMe>('/me/decision-model', body);

/** A policy's setting (E62.16, per user): Use my default, or a way of running. */
export type PolicyAgentModeSetting = 'default' | DecisionModelMode;

/** What a run takes without an override, and where it comes from: the policy's setting, your default, or Standard forced by a switch. */
export interface EffectiveAgentMode {
  mode: DecisionModelMode;
  source: 'policy' | 'user' | 'forced_standard';
  reason?: 'admin_off' | 'no_key' | 'user_off' | 'default';
}

/** `GET|PUT /api/agent-policies/{id}/decision-model` (`agent_policies:read`, writes `agent_policies:write`); 409 `DECISION_MODEL_OFF` while a switch is off. */
export interface PolicyAgentMode {
  policyId: string;
  policyName: string;
  agentMode: PolicyAgentModeSetting;
  effective: EffectiveAgentMode;
}

export const getPolicyAgentMode = (api: PlatformApiClient, policyId: string) => api.get<PolicyAgentMode>(`/agent-policies/${encodeURIComponent(policyId)}/decision-model`);
export const putPolicyAgentMode = (api: PlatformApiClient, policyId: string, body: Pick<PolicyAgentMode, 'agentMode'>) => api.put<PolicyAgentMode>(`/agent-policies/${encodeURIComponent(policyId)}/decision-model`, body);

/** `GET|PUT /api/tasks/{id}/decision-model` (`tasks:read`, writes `tasks:write`): Safe to run twice, and what the next run takes from the task's policy (E62.16). */
export interface TaskAgentMode {
  taskId: string;
  safeToRunTwice: boolean;
  policy: { id: string; name: string };
  effective: EffectiveAgentMode;
}

export const getTaskAgentMode = (api: PlatformApiClient, taskId: string) => api.get<TaskAgentMode>(`/tasks/${taskId}/decision-model`);
export const putTaskAgentMode = (api: PlatformApiClient, taskId: string, body: Partial<Pick<TaskAgentMode, 'safeToRunTwice'>>) => api.put<TaskAgentMode>(`/tasks/${taskId}/decision-model`, body);

/** One run of a comparison (E62.12): its id, its mode and its status (null while the second run of a pair is queued). */
export interface ComparisonRun {
  runId: string | null;
  mode: 'standard' | 'decision_model';
  status: string | null;
}

/** A comparison of the two modes on a task (E62.12): `paired` (Compare now) or `alternate` (a task whose policy is in Compare mode). */
export interface Comparison {
  id: string;
  taskId: string;
  kind: 'alternate' | 'paired';
  order: 'standard_first' | 'decision_model_first';
  status: 'open' | 'done' | 'first_running' | 'second_running' | 'stopped' | 'failed' | string;
  stopReason: string | null;
  first: ComparisonRun;
  second: ComparisonRun;
  createdAt: string;
  updatedAt: string;
}

/** `POST /api/tasks/{id}/decision-model/compare` (`runs:write`): 409 `COMPARE_NOT_SAFE` without Safe to run twice, `COMPARISON_LIVE` while one runs. */
export const compareNow = (api: PlatformApiClient, taskId: string) => api.post<Comparison>(`/tasks/${taskId}/decision-model/compare`, {});
export const getComparisons = (api: PlatformApiClient, taskId: string) => api.get<{ items: Comparison[] }>(`/tasks/${taskId}/decision-model/comparisons`);
export const stopComparison = (api: PlatformApiClient, id: string) => api.post<Comparison>(`/decision-model/comparisons/${id}/stop`, {});

/** A paired comparison that may still start or run a run. */
export const isLiveComparison = (c: Pick<Comparison, 'kind' | 'status'>) => c.kind === 'paired' && (c.status === 'first_running' || c.status === 'second_running');

/** A pair's status in words: which run is running and which is queued, or how it ended. */
export function comparisonStatusText(c: Comparison): string {
  const first = MODE_LABELS[c.first.mode];
  const second = MODE_LABELS[c.second.mode];
  if (c.status === 'first_running') return `First run (${first}) running; second run (${second}) queued`;
  if (c.status === 'second_running') return `First run (${first}) ended; second run (${second}) running`;
  if (c.status === 'done') return `Both runs ended (${first} first, then ${second})`;
  if (c.status === 'stopped') return c.stopReason === 'unknown_outcome' ? 'Stopped: the first run ended with a step that may or may not have happened' : 'Stopped';
  if (c.status === 'failed') return 'A run of the comparison could not start';
  return c.status;
}

/** The words for a way of running. */
export const MODE_LABELS: Record<DecisionModelMode, string> = {
  standard: 'Standard',
  decision_model: 'Decision model',
  compare: 'Compare',
};

/** The words for a Test code. */
export const TEST_CODE_LABELS: Record<string, string> = {
  ok: 'The backend answered the test question.',
  not_available: 'This console cannot call the backend yet.',
  no_key: 'No key for the backend.',
  not_configured: 'The backend needs a setting first: the Cloudflare account id, or the service address.',
  unknown_backend: 'Unknown backend.',
  unknown_model: 'Unknown model for this backend.',
  timeout: 'The backend did not answer in time.',
  rejected: 'The backend refused the request.',
  unavailable: 'The backend is unavailable.',
  failed: 'The test failed.',
};

/** Where the organisation's AI keys are set (the AI slice's page). */
export const ORG_AI_KEYS_PATH = '/admin/settings/ai/organization-keys';

// The comparison view (E62.13, #1408): `GET /api/decision-model/comparisons/{id}/report` and `GET /api/tasks/{id}/decision-model/modes`.
// Every number is the server's, computed from the run rows.

/** Who decided a step: the LLM (today's agent), the decision model, or a Knowledge Graph procedure replay. */
export type StepDecider = 'llm' | 'decision_model' | 'procedure';
export type ConcreteMode = 'standard' | 'decision_model';
export type Deciders = Record<StepDecider, number>;

export interface ReportStep {
  seq: number;
  kind: string;
  action: string | null;
  ok: boolean;
  phase: string;
  at: string;
  durationMs: number | null;
  decider: StepDecider | null;
  summary: string;
}

export interface ReportSide {
  arm: 'first' | 'second';
  mode: ConcreteMode;
  runId: string | null;
  exists: boolean;
  status: string | null;
  stopReason: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  workingMs: number;
  modelMs: number;
  wallMs: number | null;
  modelCalls: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
  costKnown: boolean;
  decisionModel: { calls: number; failures: number; inputTokens: number; estimatedCostUsd: number; estimate: true };
  steps: number;
  deciders: Deciders;
  handBacks: { reason: string; count: number }[];
  stalls: number;
  escalations: number;
  questions: number;
  takeovers: number;
  findings: { code: string; severity: 'info' | 'warn'; title: string }[];
  timeline: ReportStep[];
  timelineTruncated: boolean;
}

export interface ComparisonReport {
  comparison: Comparison;
  outputs: { declared: boolean; equal: boolean | null; keys: { key: string; label: string; equal: boolean | null }[] };
  first: ReportSide;
  second: ReportSide;
}

export type ModeVerdict = 'better' | 'worse' | 'same' | 'within_noise' | null;
export interface MeasureSpread {
  n: number;
  median: number | null;
  low: number | null;
  high: number | null;
}
export interface ModeSide {
  runs: number;
  succeeded: number;
  successRate: { k: number; n: number; value: number | null; low: number | null; high: number | null };
  costKnown: boolean;
  measures: Record<string, MeasureSpread>;
  deciders: Deciders;
}
export interface TaskModes {
  taskId: string;
  last: number;
  standard: ModeSide;
  decisionModel: ModeSide;
  deltas: { measure: string; better: 'higher' | 'lower'; standard: number | null; decisionModel: number | null; delta: number | null; verdict: ModeVerdict }[];
}

export const getComparisonReport = (api: PlatformApiClient, id: string) => api.get<ComparisonReport>(`/decision-model/comparisons/${id}/report`);
export const getTaskModes = (api: PlatformApiClient, taskId: string) => api.get<TaskModes>(`/tasks/${taskId}/decision-model/modes`);

/** Where a comparison's page is. */
export const comparisonPath = (id: string) => `/decision-model/comparisons/${id}`;

export const DECIDER_LABELS: Record<StepDecider, string> = { llm: 'LLM', decision_model: 'Decision model', procedure: 'Procedure' };

/** The benchmark's words for a reading (never coloured as a win or a loss when within noise). */
export const VERDICT_LABELS: Record<Exclude<ModeVerdict, null>, string> = { better: 'Better', worse: 'Worse', same: 'No change', within_noise: 'Within noise' };

/** The words for a hand-back code (`dm_decisions.hand_back`); an unknown code is shown as it is. */
export const HAND_BACK_LABELS: Record<string, string> = {
  shadow: 'Shadow (the LLM decides)',
  not_calibrated: 'Not calibrated',
  no_answer: 'No answer',
  not_landed: 'Last step did not land',
  page_type: 'Page type',
  no_options: 'Nothing to choose',
  none: 'None of the options',
  orders_disagree: 'The two orders disagreed',
  fits_low: 'Did not fit the plan item',
  low_p: 'Low probability',
  not_routine: 'Not a routine action',
  commit_class: 'Would commit something',
};
export const handBackLabel = (code: string) => HAND_BACK_LABELS[code] ?? code.replace(/_/g, ' ');

/** The Modes tab's measures, in order. */
export const MODE_MEASURE_LABELS: Record<string, string> = {
  successRate: 'Success rate',
  workingMs: 'Working time',
  modelMs: 'Model time',
  modelCalls: 'Model calls',
  totalTokens: 'Tokens',
  costUsd: 'Cost (LLM)',
  decisionModelCostUsd: 'Decision model cost (estimate)',
  steps: 'Steps',
  stalls: 'Stalls',
  escalations: 'Escalations',
  questions: 'Questions to you',
  takeovers: 'Takeovers',
};

/** A duration in words: "850 ms", "12.3 s", "2 min 5 s". */
export function durationText(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '-';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return s ? `${m} min ${s} s` : `${m} min`;
}

/** The decision model's estimated cost: always marked as an estimate. */
export function estimateText(usd: number): string {
  if (usd === 0) return '$0.00 (estimate)';
  return usd < 0.01 ? `~$${usd.toFixed(5)} (estimate)` : `~$${usd.toFixed(2)} (estimate)`;
}
