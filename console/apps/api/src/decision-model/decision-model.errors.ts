import { registerErrorCode } from '@marinoscar/platform-api/core';

// The decision model's error codes (E62.15, #1412). The platform's filter passes a `code` through only when it is registered for the status.
registerErrorCode({ code: 'DECISION_BACKEND_UNKNOWN', status: 400, description: 'The backend is not one of the decision backends this console has (Administration → Settings → Decision model lists them). There is no free-text endpoint.' });
registerErrorCode({ code: 'DECISION_MODEL_UNKNOWN', status: 400, description: "The model is not one of the chosen decision backend's models." });
registerErrorCode({ code: 'DECISION_MODEL_NO_KEY', status: 409, description: "The decision model cannot be turned on until its backend has a key: add the organisation's key for the backend's provider in Administration → AI → Organization keys." });
registerErrorCode({ code: 'DECISION_MODEL_OFF', status: 409, description: 'The decision model is turned off by your administrator (`decisionModel.enabled` in the system settings): your own settings are hidden and every run is Standard.' });
