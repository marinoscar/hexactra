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
}

/** `GET|PUT /api/admin/decision-model` (`system_settings:read`, writes `system_settings:write`). */
export interface DecisionModelAdmin {
  enabled: boolean;
  backend: string;
  model: string;
  keyPresent: boolean;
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
export const putDecisionModelAdmin = (api: PlatformApiClient, body: Partial<Pick<DecisionModelAdmin, 'enabled' | 'backend' | 'model'>>) => api.put<DecisionModelAdmin>('/admin/decision-model', body);
export const testDecisionModel = (api: PlatformApiClient, body: { backend?: string; model?: string }) => api.post<DecisionModelTest>('/admin/decision-model/test', body);
export const getDecisionModelMe = (api: PlatformApiClient) => api.get<DecisionModelMe>('/me/decision-model');
export const putDecisionModelMe = (api: PlatformApiClient, body: Partial<Pick<DecisionModelMe, 'enabled' | 'defaultMode'>>) => api.put<DecisionModelMe>('/me/decision-model', body);

/** A task's setting (E62.8): Use my default, or a way of running. */
export type TaskAgentModeSetting = 'default' | DecisionModelMode;

/** `GET|PUT /api/tasks/{id}/decision-model` (`tasks:read`, writes `tasks:write`); 409 `DECISION_MODEL_OFF` while a switch is off. */
export interface TaskAgentMode {
  taskId: string;
  agentMode: TaskAgentModeSetting;
  safeToRunTwice: boolean;
  effective: { mode: DecisionModelMode; source: 'task' | 'user' | 'forced_standard'; reason?: 'admin_off' | 'no_key' | 'user_off' | 'default' };
}

export const getTaskAgentMode = (api: PlatformApiClient, taskId: string) => api.get<TaskAgentMode>(`/tasks/${taskId}/decision-model`);
export const putTaskAgentMode = (api: PlatformApiClient, taskId: string, body: Partial<Pick<TaskAgentMode, 'agentMode' | 'safeToRunTwice'>>) => api.put<TaskAgentMode>(`/tasks/${taskId}/decision-model`, body);

/** One run of a comparison (E62.12): its id, its mode and its status (null while the second run of a pair is queued). */
export interface ComparisonRun {
  runId: string | null;
  mode: 'standard' | 'decision_model';
  status: string | null;
}

/** A comparison of the two modes on a task (E62.12): `paired` (Compare now) or `alternate` (a task in Compare mode). */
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
  unknown_backend: 'Unknown backend.',
  unknown_model: 'Unknown model for this backend.',
  timeout: 'The backend did not answer in time.',
  rejected: 'The backend refused the request.',
  unavailable: 'The backend is unavailable.',
  failed: 'The test failed.',
};

/** Where the organisation's AI keys are set (the AI slice's page). */
export const ORG_AI_KEYS_PATH = '/admin/settings/ai/organization-keys';
