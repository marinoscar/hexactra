// The files toolset's tools, in the order the model is offered them. The order is part of the cached prompt prefix: never sorted, and a
// tool's place never moves once runs exist. A host registers them with `filesFamily` and `filesGates`.
//
// EXTENSION POINT: HOW TO ADD A TOOL (README, "Adding a tool").
//   1. One file `tools/<name>.ts` with ONE `defineRunnerTool` (family and group `files`; `available` reads `ctx.ext.files`). It imports
//      `../call`, `../results`, `../errors`, `../wait`, the ports: never another tool, never the loop.
//   2. Replace the ONE slot line of your issue in each of the two marked lists below (the import and the entry). The slots fix the order
//      now, so two issues never touch the same line and the final order does not depend on who merges first.
//   3. Its test `test/<name>.spec.ts` against `fakeFilesRun()`.
import type { RunnerTool } from '@marinoscar/hexactra-agent';
import type { FilesContext } from '../context';
import { downloadUrl } from './download-url';
import { fileDelete } from './file-delete';
import { fileInfo } from './file-info';
import { filesList } from './files-list';
import { waitForDownload } from './wait-for-download';
// tools:import E57.18 (#1152) `import { fileRead } from './file-read';`

// tools:import E57.16 (#1150) `import { uploadFile } from './upload-file';`

import { saveDialogAccept } from './save-dialog-accept';
import { savePagePdf } from './save-page-pdf';

export { downloadUrl, fileDelete, fileInfo, filesList, waitForDownload };
// tools:export E57.18 (#1152) `export { fileRead };`

// tools:export E57.16 (#1150) `export { uploadFile };`

export { saveDialogAccept, savePagePdf };

const tools: RunnerTool<never>[] = [
  filesList as never,
  fileInfo as never,
  // tools:entry E57.18 (#1152) `fileRead as never,`

  waitForDownload as never,
  saveDialogAccept as never,
  savePagePdf as never,

  downloadUrl as never,
  // tools:entry E57.16 (#1150) `uploadFile as never,`

  fileDelete as never,
];

/** `files_list`, `file_info`, `wait_for_download`, `save_dialog_accept`, `save_page_pdf`, `download_url`, `file_delete` (and, as they land, the slots between them). */
export const filesTools: readonly RunnerTool<FilesContext>[] = tools as unknown as RunnerTool<FilesContext>[];
