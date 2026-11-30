// The store's codes (E57.2, #1135; decision record docs/decisions/agent-files.md §5) and the one sentence the model reads for each. A table
// of its own, so a later toolset file adds a table beside it (`errors/<domain>.ts`) and one line in `errors/index.ts`, never a line here.
export const STORE_SENTENCES = {
  FILE_NOT_FOUND: 'There is no such file in agent storage. Use files_list to see the files and their handles.',
  FILE_EXPIRED: 'That file is no longer in agent storage: its time ran out and it was deleted.',
  FILE_TOO_LARGE: 'That file is larger than agent storage takes for one file, so it was not stored. Tell the owner.',
  QUOTA_EXCEEDED: 'Agent storage is full, so the file was not stored. Delete files that are no longer needed with file_delete, or tell the owner.',
  FILES_OFF: 'Agent files are switched off. Tell the owner.',
  STORAGE_UNAVAILABLE: 'Agent storage is not available right now, so nothing was stored. Try again later, or tell the owner.',
} as const;
