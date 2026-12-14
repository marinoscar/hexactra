import { registerErrorCode } from '@marinoscar/platform-api/core';

// The typed error codes of a run's calls (E64.6, #1509). Registered at import, so the platform's exception filter keeps them and the
// OpenAPI document lists them. A run that is missing or another user's is `RUN_NOT_FOUND` (src/tasks/runs.errors.ts).
registerErrorCode({ code: 'CALL_NOT_FOUND', status: 404, description: "The call does not exist, is not one of this run's, or the run is not the caller's. All look the same on purpose." });

// Join (E64.12, #1515): `POST /api/runs/{id}/calls/{callId}/join`.
registerErrorCode({ code: 'CALL_NOT_LIVE', status: 409, description: 'The call has ended, or is not under way in this server: there is nothing to join.' });
registerErrorCode({ code: 'CALL_NO_TRANSFER_NUMBER', status: 409, description: 'No number to transfer calls to is set: add one in Settings → Phone. Without it the agent says you will call back.' });
registerErrorCode({ code: 'CALL_TRANSFER_UNAVAILABLE', status: 409, description: 'The call engine could not start the transfer. The call goes on with the agent.' });
registerErrorCode({ code: 'CALL_ALREADY_JOINED', status: 409, description: 'You already joined this call.' });

// Listen in (E64.13, #1516): `POST /api/runs/{id}/calls/{callId}/listen` (also answers `CALL_NOT_LIVE`).
registerErrorCode({ code: 'CALL_LISTEN_UNAVAILABLE', status: 409, description: 'Listen in is not available for this call: the call engine offers none, or you joined the call (it is yours now).' });
