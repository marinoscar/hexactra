import { registerErrorCode } from '@marinoscar/platform-api/core';

// The decision model's error codes (E62.15, #1412). The platform's filter passes a `code` through only when it is registered for the status.
registerErrorCode({ code: 'DECISION_BACKEND_UNKNOWN', status: 400, description: 'The backend is not one of the decision backends this console has (Administration → Settings → Decision model lists them). There is no free-text endpoint.' });
registerErrorCode({ code: 'DECISION_MODEL_UNKNOWN', status: 400, description: "The model is not one of the chosen decision backend's models." });
registerErrorCode({ code: 'DECISION_MODEL_NO_KEY', status: 409, description: "The decision model cannot be turned on until its backend has a key: add the organisation's key for the backend's provider in Administration → Setup → Organization AI keys (OpenAI Decisions), or the backend's key on the Decision model page (a Jev-format backend)." });
registerErrorCode({ code: 'DECISION_MODEL_OFF', status: 409, description: 'The decision model is turned off by your administrator (`decisionModel.enabled` in the system settings): your own settings are hidden and every run is Standard.' });
registerErrorCode({ code: 'DECISION_MODEL_NOT_CONFIGURED', status: 409, description: 'The decision model cannot be turned on until its backend has the settings it needs: the Cloudflare account id for Cloudflare Clef, the service address for a self-hosted backend.' });
registerErrorCode({ code: 'DECISION_BASE_URL_INVALID', status: 400, description: 'The self-hosted decision service address is not https://host[:port][/path] (http only with "on my private network"), or it has a user, a query or a fragment.' });
// A task's agent mode and the run override (E62.8, #1403).
registerErrorCode({ code: 'DECISION_MODEL_TASK_NOT_FOUND', status: 404, description: "The task does not exist or is not the caller's." });
registerErrorCode({ code: 'AGENT_MODE_UNAVAILABLE', status: 400, description: "`agentMode` was sent while the decision model is off for you: your administrator's switch or your own (Settings → Decision model) is off, or the backend has no key. Send the run without it: it runs Standard." });
// Comparisons (E62.12, #1407).
registerErrorCode({ code: 'COMPARE_NOT_SAFE', status: 409, description: 'Compare now runs the task twice, back to back: the task\'s "Safe to run twice" must be on (`PUT /api/tasks/{id}/decision-model` with `safeToRunTwice: true`).' });
registerErrorCode({ code: 'COMPARISON_LIVE', status: 409, description: 'A paired comparison of this task is still running (`details.comparisonId`). Wait for it to end or stop it.' });
registerErrorCode({ code: 'COMPARISON_NOT_FOUND', status: 404, description: "The comparison does not exist or is not the caller's." });
