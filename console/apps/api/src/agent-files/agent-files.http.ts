// How the Files API (E57.4, #1137) answers an error: the store's closed codes (#1135) with one HTTP status each, and the API's
// own three. The body carries the code and its fixed sentence, never a name, a handle, a provider's text or a path.
import { HttpException } from '@nestjs/common';
import { registerErrorCode } from '@marinoscar/platform-api/core';

import { AGENT_FILE_ERROR_MESSAGES, isAgentFileError, type AgentFileErrorCode } from './agent-files.errors';

/** The status of each store code. */
export const AGENT_FILE_ERROR_STATUS: Readonly<Record<AgentFileErrorCode, number>> = {
  FILE_NOT_FOUND: 404,
  FILE_EXPIRED: 410,
  FILE_TOO_LARGE: 413,
  QUOTA_EXCEEDED: 409,
  FILES_OFF: 409,
  STORAGE_UNAVAILABLE: 503,
};

registerErrorCode({ code: 'FILE_NOT_FOUND', status: 404, description: "The file does not exist, is not the caller's, or was deleted." });
registerErrorCode({ code: 'FILE_EXPIRED', status: 410, description: 'The file is past its expiry (`files.keepHours`, 24 by default) and is gone.' });
registerErrorCode({ code: 'FILE_TOO_LARGE', status: 413, description: 'The file is larger than the largest file allowed (`files.maxFileMb`, 500 by default). Nothing was stored.' });
registerErrorCode({ code: 'QUOTA_EXCEEDED', status: 409, description: 'The owner has no room left in file storage (`files.ownerQuotaMb`): delete files first. Nothing was stored.' });
registerErrorCode({ code: 'FILES_OFF', status: 409, description: 'Agent files are switched off by the administrator (`files.enabled`).' });
registerErrorCode({ code: 'STORAGE_UNAVAILABLE', status: 503, description: 'File storage is not configured or did not answer. Nothing was changed; try again.' });
registerErrorCode({ code: 'FILE_LINK_INVALID', status: 404, description: 'The download link is not valid, was altered or has expired (15 minutes). Ask for a new one.' });
registerErrorCode({ code: 'FILE_UPLOAD_INVALID', status: 400, description: 'The request is not `multipart/form-data` with one file part.' });
registerErrorCode({ code: 'FILE_UPLOAD_FAILED', status: 400, description: 'The upload broke off before the whole file arrived. Nothing was stored.' });

export const FILE_LINK_INVALID_MESSAGE = 'This link is not valid or has expired.';
export const FILE_UPLOAD_INVALID_MESSAGE = 'Send the file as multipart/form-data with one file part.';
export const FILE_UPLOAD_FAILED_MESSAGE = 'The upload broke off before the whole file arrived.';

/** The HTTP error of a store code. */
export function fileHttpError(code: AgentFileErrorCode): HttpException {
  return new HttpException({ code, message: AGENT_FILE_ERROR_MESSAGES[code] }, AGENT_FILE_ERROR_STATUS[code]);
}

/** Runs `work`; a store error becomes its HTTP error, anything else is rethrown as it is. */
export async function asHttp<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (isAgentFileError(err)) throw fileHttpError(err.code);
    throw err;
  }
}
