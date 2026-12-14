import { registerErrorCode } from '@marinoscar/platform-api/core';

// The typed error codes of a run's calls (E64.6, #1509). Registered at import, so the platform's exception filter keeps them and the
// OpenAPI document lists them. A run that is missing or another user's is `RUN_NOT_FOUND` (src/tasks/runs.errors.ts).
registerErrorCode({ code: 'CALL_NOT_FOUND', status: 404, description: "The call does not exist, is not one of this run's, or the run is not the caller's. All look the same on purpose." });
