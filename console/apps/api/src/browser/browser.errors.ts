import { registerErrorCode } from '@marinoscar/platform-api/core';

// The error codes of an external agent's browser session (`/api/browser/sessions`, #1502). Registered at import: the platform's exception
// filter keeps a thrown `code` only when it is registered for the exception's status, and the MCP error table (mcp/mcp.errors.ts) reads
// the next step by that code.
registerErrorCode({ code: 'SESSION_NOT_FOUND', status: 404, description: "The browser session does not exist or is not the caller's." });
registerErrorCode({ code: 'SESSION_ENDED', status: 409, description: 'The browser session has ended: open a new one.' });
registerErrorCode({ code: 'SESSION_CANCELLED', status: 409, description: 'The user stopped this browser session.' });
registerErrorCode({ code: 'NO_BROWSER', status: 409, description: 'No browser machine could open the session; the message says why.' });
registerErrorCode({ code: 'HANDOFF_PENDING', status: 409, description: 'The session waits for the person to answer a help request: no action runs until then.' });
registerErrorCode({ code: 'TAKEOVER_ACTIVE', status: 409, description: 'A person is controlling this browser: the action was not run.' });
registerErrorCode({ code: 'ACTION_FAILED', status: 409, description: 'The browser could not run the action; the message says why.' });
registerErrorCode({ code: 'NO_SECRET', status: 409, description: 'There is no secret to type for that help request: it was already used, it expired, or it is not answered yet.' });
registerErrorCode({ code: 'INVALID_ACTION', status: 400, description: 'The action lacks a field it needs.' });
registerErrorCode({ code: 'INVALID_QUESTION', status: 400, description: 'The question does not meet the question contract; the message names what is wrong.' });
registerErrorCode({ code: 'SITE_NOT_ALLOWED', status: 400, description: 'The session may not open that address: it is outside its allowed sites.' });
registerErrorCode({ code: 'ARTIFACT_NOT_FOUND', status: 404, description: 'The artifact does not exist or has expired.' });
