// The file store's typed errors (E57.2, #1135): a closed list. A sentence shown to a model or to the owner comes from the code,
// never from page, provider or node text (console/docs/decisions/agent-files.md, section 5).

export const AGENT_FILE_ERROR_CODES = ['FILE_NOT_FOUND', 'FILE_EXPIRED', 'FILE_TOO_LARGE', 'QUOTA_EXCEEDED', 'FILES_OFF', 'STORAGE_UNAVAILABLE'] as const;
export type AgentFileErrorCode = (typeof AGENT_FILE_ERROR_CODES)[number];

/** A fixed sentence per code, for logs and for a caller with no wording of its own. Never carries a name, a domain or a handle. */
export const AGENT_FILE_ERROR_MESSAGES: Readonly<Record<AgentFileErrorCode, string>> = {
  FILE_NOT_FOUND: 'There is no such file.',
  FILE_EXPIRED: 'That file expired and was removed.',
  FILE_TOO_LARGE: 'The file is larger than the largest file allowed.',
  QUOTA_EXCEEDED: 'There is no room left in file storage for this file.',
  FILES_OFF: 'Agent files are switched off.',
  STORAGE_UNAVAILABLE: 'File storage is not available right now.',
};

/** The only error `AgentFilesService` throws by itself. `code` is one of the closed list. */
export class AgentFileError extends Error {
  constructor(readonly code: AgentFileErrorCode) {
    super(AGENT_FILE_ERROR_MESSAGES[code]);
    this.name = 'AgentFileError';
  }
}

export const isAgentFileError = (e: unknown): e is AgentFileError => e instanceof AgentFileError;
