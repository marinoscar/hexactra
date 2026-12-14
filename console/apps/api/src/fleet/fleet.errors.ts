import { registerErrorCode } from '@marinoscar/platform-api/core';

// The error codes of the fleet routes and of every route that reaches the fabric through FleetService (#1502). Registered at import, so the
// platform's exception filter keeps them; the MCP error table (mcp/mcp.errors.ts) names a browser machine by these codes.
registerErrorCode({ code: 'FABRIC_NOT_CONFIGURED', status: 503, description: 'The fabric connection is not configured (Administration → Setup → Browser fabric).' });
registerErrorCode({ code: 'FABRIC_UNREACHABLE', status: 502, description: 'The console could not reach the fabric.' });
registerErrorCode({ code: 'FABRIC_UNAUTHORIZED', status: 502, description: "The fabric refused the console's service token." });
registerErrorCode({ code: 'FABRIC_ERROR', status: 502, description: "The fabric answered with an error the console has no closer code for; the message is the fabric's." });
registerErrorCode({ code: 'HOST_COMMAND_FAILED', status: 409, description: 'The command sent to a machine did not succeed; `details` holds its result.' });
registerErrorCode({ code: 'HOST_NOT_FOUND', status: 404, description: 'The machine does not exist.' });
