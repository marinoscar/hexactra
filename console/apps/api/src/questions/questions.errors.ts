import { registerErrorCode } from '@marinoscar/platform-api/core';

// Error codes of the question broker that callers branch on (#1502). Registered at import, so the platform's exception filter keeps them.
registerErrorCode({ code: 'QUESTION_NOT_FOUND', status: 404, description: "The question does not exist or is not the caller's." });
registerErrorCode({ code: 'ALREADY_ANSWERED', status: 409, description: 'The question was already answered, declined or withdrawn: the first answer wins.' });
registerErrorCode({ code: 'NOT_WAITING', status: 409, description: 'The run is not waiting for a person.' });
