// The codes of a file that comes from one of the owner's connections (E57.19, #1153), and the one sentence the model reads for each.
export const CONNECTION_FILE_SENTENCES = {
  NOT_SHARED_WITH_APP:
    'That file was not found, or the owner has not shared it with Hexactra. With this account Hexactra reaches only the files it created and the files the owner picked. Tell the owner: to give Hexactra the whole Drive, reconnect the account on the Accounts and tools page (or pick the file there); then you can try again.',
  NOT_A_FILE: 'That is a folder, not a file. Search inside it for the file you need.',
  EXPORT_NOT_AVAILABLE: 'That file cannot be saved in that format. Call again with export_as null to get it as it is (a Google document, spreadsheet or presentation becomes a PDF).',
  SOURCE_TOO_LARGE: 'That file is larger than can be brought into agent storage, so it was not stored. Tell the owner.',
  SOURCE_INTERRUPTED: 'The account stopped sending the file before it finished, so nothing was stored. Try again.',
  CONNECTION_FILE_CAP: 'This job has brought in as much from connected accounts as it may, so the file was not stored. Do not fetch more files; work with the files in agent storage, or tell the owner.',
} as const;
