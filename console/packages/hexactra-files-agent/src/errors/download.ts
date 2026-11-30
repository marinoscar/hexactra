// The codes of a download (E57.10 #1144, E57.11 #1145; decision record docs/decisions/agent-files.md §5) and the one sentence the model reads
// for each: starting one, pulling a finished one off the node, an old node, a job without a browser.
export const DOWNLOAD_SENTENCES = {
  DOWNLOAD_NOT_FOUND: 'That download is no longer on the machine: it was already stored, or it was removed. Use files_list to see what is stored.',
  DOWNLOAD_NOT_COMPLETE: 'That download has not finished yet. Use wait_for_download.',
  PATH_REFUSED: 'The downloaded file could not be read safely on the machine, so it was not stored.',
  FILE_CHANGED: 'The downloaded file changed while it was copied, so it was not stored. Download it again.',
  TRANSFER_FAILED: 'The file could not be copied from the machine right now. It is still there: use wait_for_download to try again.',
  NODE_DISK_FULL: 'The machine that runs the browser has no room left for downloads. Tell the owner.',
  DOWNLOAD_FAILED: 'The browser could not start that download. Check the address, or start the download from the page.',
  DOWNLOADS_UNAVAILABLE: 'Downloads are not available in this browser right now. Tell the owner.',
  NOT_ALLOWED: 'Refused: that site is not allowed for this task.',
  NODE_OUTDATED: 'The machine that runs the browser has an older Hexactra agent that cannot move files. Tell the owner to update it (hexactra agent update).',
  NO_BROWSER: 'This job has no browser, so there is nothing to download from.',
} as const;
