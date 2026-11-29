// The name of a file the agent holds (E57.2, #1135). A name is text a page, a provider or a sender controls: it is sanitised
// before it is stored, and the original is never kept. The rule list lives in `@app/shared/file-name`, shared with the Chrome
// extension through a generated copy (packages/contracts/file-name-rules.json, scripts/gen-file-name-rules.mjs), so a download's
// name on the node and in the store are made by the same rules.
//
// What `sanitiseFileName` does: keeps the last path segment (`../../etc/passwd` is `passwd`), removes control, bidirectional and
// invisible characters, replaces characters a file system refuses, collapses whitespace, drops leading dots, prefixes a reserved
// device name (`CON.txt` is `_CON.txt`), clips to 200 characters keeping the extension, and turns an empty name into `file`.
export {
  DEFAULT_FILE_NAME,
  FILE_NAME_CASES,
  FILE_NAME_RULES_VERSION,
  MAX_FILE_NAME_LENGTH,
  RESERVED_DEVICE_NAMES,
  fileExtension,
  sanitiseFileName,
} from '@app/shared/file-name';
