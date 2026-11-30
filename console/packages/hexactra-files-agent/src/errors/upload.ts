// The codes of a website upload (E57.15 #1149, E57.16 #1150; decision record docs/decisions/agent-files.md §4 and §5) and the one sentence the
// model reads for each. The fabric's `TRANSFER_FAILED` and `NODE_DISK_FULL` are `UPLOAD_TRANSFER_FAILED` and `UPLOAD_NO_ROOM` here: a code is
// in one table only, and for a download the same names mean something else (the file is still on the machine).
export const UPLOAD_SENTENCES = {
  NO_FILE_FIELD:
    'That target does not take a file: it is not a file field, and clicking it opened no file chooser. Look at the page and give the file field itself, or the button or drop zone that opens it.',
  FIELD_SINGLE: 'That field takes one file, so nothing was put there. Upload one file at a time.',
  FIELD_DISABLED: 'That file field is disabled, so nothing was put there. Look at the page: something else may have to be filled in first.',
  FILES_NOT_SET: 'The page did not keep the files in that field. Look at the page before trying again: it may show why.',
  FILE_ACCESS_OFF:
    'This browser cannot put a file on that page: the Hexactra extension has no access to file URLs. Tell the owner to switch on "Allow access to file URLs" for the Hexactra extension on that computer.',
  CHOOSER_NOT_FOUND: "The page opened the browser's own file window and it could not be answered, so nothing was put there. Tell the owner, or ask them to attach the file.",
  FILE_CORRUPT: 'The file did not arrive intact on the machine that runs the browser, so nothing was put on the page. Try again.',
  UPLOAD_TRANSFER_FAILED: 'The file could not be sent to the machine that runs the browser, so nothing was put on the page. Try again.',
  UPLOAD_NO_ROOM: 'The machine that runs the browser has no room left for the file, so nothing was put on the page. Tell the owner.',
  UPLOAD_SAME_NAME: 'Two of those files have the same name, and one upload cannot hold both. Upload them one at a time.',
  UPLOAD_REFUSED: 'The browser refused that upload, so nothing was put on the page. Look at the page and check the target.',
  UPLOAD_BUSY: 'The browser is waiting for the owner right now, so nothing was put on the page. Try again once they have answered.',
  UPLOAD_NO_PAGE: 'This job has no page open, so there is nothing to upload to. Open the page with the file field first.',
  UPLOAD_UNKNOWN:
    'The browser did not confirm the upload, so the files may or may not be on the page. Do not repeat it blindly: look at the page first, and upload again only if the field is still empty.',
} as const;
