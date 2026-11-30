// The two ways a file leaves the browser that are not a download event (E57.14, #1148), as a port: the page saved as a PDF, and the
// operating system's Save window. The host binds it to the run's browser session on the fabric (`print_pdf`, `save_dialog_accept`,
// `save_pull`) and to agent storage. This package never sees a node path, a transfer or a byte, and it supplies no path and no file name:
// the node builds both.
import type { FileView } from './store';

/** A file a page saved through a Save window this port answered, not stored yet. `name` is text a page controls. */
export interface SavedFileRef {
  saveId: string;
  name: string;
}

/**
 * What answering the Save window did:
 *  - `download`: the window belonged to a download of this job (a browser that asks where to save each file). It was accepted as it stood;
 *    the download goes on and is brought into storage like any other (`DownloadPort`).
 *  - `file`: the window was a page's own ("Save as" of the page). The page now writes the file on the node; `pullSaved` stores it.
 */
export type SaveDialogAnswer = { kind: 'download' } | { kind: 'file'; save: SavedFileRef };

/**
 * Guarantees:
 *  - `printPdf` saves what the run's tab shows as a PDF. The PDF becomes a download of the run's session: the answer is its id, and
 *    `DownloadPort.pull` stores it with the source `generated`. The PDF is never returned, and nothing in it is masked: it is a file the
 *    owner asked for, kept in agent storage only.
 *  - `acceptDialog` answers the Save window of the run's browser and nothing else on the machine. With no such window it throws
 *    `NO_SAVE_DIALOG` and nothing was typed. It takes no path and no name.
 *  - `pending` lists the files of answered windows that are not stored yet, oldest first.
 *  - `pullSaved` brings one of them into agent storage. While the page is still writing it throws `SAVE_NOT_WRITTEN`, and after
 *    `TRANSFER_FAILED` the file is still on the node: in both cases it stays `pending`. After it answers, or throws any other code, the
 *    file is no longer `pending`.
 *  - Every failure is a `FileToolError`; an old node is `NODE_OUTDATED`. With `signal` aborted (the owner's Stop) a call ends at once.
 */
export interface PageSavePort {
  printPdf(req: { landscape: boolean; background: boolean; signal: AbortSignal }): Promise<{ downloadId: number }>;
  acceptDialog(req: { signal: AbortSignal }): Promise<SaveDialogAnswer>;
  pending(): readonly SavedFileRef[];
  /** `timeoutMs`: how long the copy may take at most. The host may allow less, never more. */
  pullSaved(req: { save: SavedFileRef; signal: AbortSignal; timeoutMs: number }): Promise<FileView>;
}
