// The file tools' context of a run (E57.12, #1146): `ctx.ext.files`, bound to the agent file store (#1135) and to the run's browser session
// on the fabric (#1144, #1145). Bound only when the run's snapshot says files are on (`files-availability.ts`); otherwise `files` is null,
// no file tool is offered and nothing of the run changes.
//
// EXTENSION POINT. A new port of the files toolset (uploads #1150, reading #1152, a connection's files #1153) is bound here: its own file
// under `host/files/`, and ONE line in its slot of the object `bindFiles` returns. The tool is offered as soon as its field is not null
// (its `available`), so nothing else in the host changes for it: not `run-tools.ts`, not `build-context.ts`.
import { DEFAULT_FILES_LIMITS, downloadStartedNote, type FilesExt, type FileSites } from '@marinoscar/hexactra-files-agent';

import type { FileOwner } from '../../agent-files/agent-files.service';
import type { HostDeps } from './deps';
import type { SnapshotFiles } from './files-availability';
import { connectionFilesPort } from './files/connection-files';
import { documentPort, type StepScreenshot } from './files/document-port';
import { FabricDownloads, type DownloadSession } from './files/download-port';
import { FabricPageSave } from './files/page-save-port';
import { readerPort } from './files/reader-port';
import { storePort } from './files/store-port';
import { viewerPort } from './files/viewer-port';
import { FabricUploads, type UploadSession } from './files/upload-port';

/** The step actions of the file tools (the run summary and the run page read them). */
export const FILE_ACTIONS = ['files_list', 'file_info', 'wait_for_download', 'download_url', 'file_delete', 'upload_file', 'file_get', 'file_read', 'file_view', 'save_dialog_accept', 'save_page_pdf', 'mail_attachment_save', 'document_create'] as const;

export interface FilesBinding {
  userId: string;
  runId: string;
  chatId: string | null;
  /** The snapshot's decision. Null: off. */
  files: SnapshotFiles | null;
  /** Whose storage (`fileOwnerOf`). */
  owner: FileOwner;
  /**
   * The run's browser. Null: a run that never opens one, which is offered no download tool and no `upload_file`. A session that cannot
   * name itself or run an action with the fabric's own errors (`UploadSession`) gets the download tools only.
   */
  browser: (DownloadSession & Partial<UploadSession>) | null;
  /** The run's allowed sites, as the web tools read them. Null: no list. */
  sites: FileSites | null;
  /** A masked trace screenshot of a step of this run, for a document's picture (E57.31). Absent: no step can be named. */
  screenshot?: StepScreenshot | null;
}

/** The files context of one job of a run, or null (files off for the run, or the module absent). Never throws. */
export function bindFiles(d: Pick<HostDeps, 'agentFiles' | 'fabric' | 'log'>, s: FilesBinding): FilesExt | null {
  if (!s.files?.on || !d.agentFiles) return null;
  try {
    // The snapshot decides what is offered: a switch turned off since the run started leaves the tools in place (the cached prompt prefix
    // does not change), and the store refuses each call (`FILES_OFF`), as web search switched off mid-run is refused when it is called.
    const downloads = s.browser ? new FabricDownloads({ session: s.browser, fabric: d.fabric, files: d.agentFiles, owner: s.owner, runId: s.runId, chatId: s.chatId, log: d.log }) : null;
    return {
      store: storePort(d.agentFiles, s.owner),
      downloads,
      upload: uploadsOf(d, s),

      reader: readerPort(d.agentFiles, s.owner, d.log),

      // A PDF's pages or an image as pictures for the model (E58.18, #1247).
      viewer: viewerPort(d.agentFiles, s.owner, d.log),

      connectionFiles: connectionFilesPort(d.agentFiles, { owner: s.owner, runId: s.runId, chatId: s.chatId }),

      // The page as a PDF and the browser's Save window (E57.14, #1148): over the same session, and stored through the download port.
      pageSave: s.browser && downloads ? new FabricPageSave({ session: s.browser, downloads }) : null,

      // A formatted Word document written into agent storage (E57.31, #1325).
      documents: documentPort(d.agentFiles, { owner: s.owner, runId: s.runId, chatId: s.chatId, screenshot: s.screenshot ?? null }),

      sites: s.sites,
      limits: { ...DEFAULT_FILES_LIMITS },
    };
  } catch (e) {
    d.log.warn(`run ${s.runId}: the file tools could not be bound (${e instanceof Error ? e.name : 'error'}): not offered in this job`);
    return null;
  }
}

/** The upload port (E57.16, #1150): over the run's browser session. Null without a browser that can take an upload. */
function uploadsOf(d: Pick<HostDeps, 'agentFiles' | 'fabric' | 'log'>, s: FilesBinding): FabricUploads | null {
  const b = s.browser;
  if (!b || !d.agentFiles || typeof b.id !== 'function' || typeof b.actFabric !== 'function') return null;
  const session: UploadSession = { hasSession: () => b.hasSession(), id: () => b.id!(), actFabric: (action, timeoutMs, opts) => b.actFabric!(action, timeoutMs, opts) };
  return new FabricUploads({ session, fabric: d.fabric, files: d.agentFiles, owner: s.owner, runId: s.runId, chatId: s.chatId, log: d.log });
}

/**
 * What the model reads after an action that started downloads (`downloads_started`, #1144): the files toolset's fixed sentence. Bound as
 * the browser toolset's `downloadsStarted` hook only when the run has the file tools.
 */
export const downloadsStartedHook = (started: readonly { name?: unknown }[]): string => downloadStartedNote(started);
