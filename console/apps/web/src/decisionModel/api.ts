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
