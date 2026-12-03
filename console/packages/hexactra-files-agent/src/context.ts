// The context the file tools are written against (E57.12, #1146): the harness context with `ext.files`. A host that offers the file tools
// adds `files` to its own `ext`; a host that does not leaves it out (or null), and no file tool is offered.
import type { HarnessMemory, RunContext } from '@marinoscar/hexactra-agent';
import type { ConnectionFilesPort, DocumentPort, DownloadPort, FileStorePort, FileTextPort, FileViewPort, PageSavePort, UploadPort } from './ports';

/** The run's allowed sites, the same predicate the browser's site gate uses. */
export interface FileSites {
  allowed(url: string): boolean;
  /** The listed hosts, in the task's order: what a refusal names. */
  hosts(): readonly string[];
}

export interface FilesLimits {
  /** The most files `files_list` shows. */
  listMax: number;
  /** How long `wait_for_download` waits when the model gives no time, and the most it may ask for, in seconds. */
  waitDefaultSeconds: number;
  waitMaxSeconds: number;
  /** How often a wait asks the browser, in ms. Stop and Pause are heard within one interval. */
  pollMs: number;
  /** How long a wait goes on when the browser reports no download at all, in ms (a click's download may appear a moment later). */
  nothingGraceMs: number;
}

/**
 * EXTENSION POINT. A new port is ONE optional line in its slot (`upload?: UploadPort | null;`): a tool that needs it sets
 * `available: (ctx) => ctx.ext.files?.upload != null`, so a host that has not bound it yet simply does not offer the tool.
 */
export interface FilesExt {
  store: FileStorePort;
  /** Null: the run never opens a browser, so `wait_for_download` and `download_url` are not offered. */
  downloads: DownloadPort | null;
  /** Null or absent: the run has no browser, or the host binds no uploads: `upload_file` is not offered. */
  upload?: UploadPort | null;

  /** The text of a stored file (E57.18). Null or absent: `file_read` is not offered. */
  reader?: FileTextPort | null;

  /** A stored PDF's pages or an image, as pictures for the model (E58.18). Null or absent: `file_view` is not offered. */
  viewer?: FileViewPort | null;

  /** Brings a file from one of the owner's connections into agent storage (E57.19). Null or absent: no connection tool that stores a file is offered. */
  connectionFiles?: ConnectionFilesPort | null;

  /** The page as a PDF and the browser's Save window (E57.14, #1148). Null or absent: `save_page_pdf` and `save_dialog_accept` are not offered. */
  pageSave?: PageSavePort | null;

  /** Writes a formatted Word document into agent storage (E57.31). Null or absent: `document_create` is not offered. */
  documents?: DocumentPort | null;

  /** The run's allowed sites. Null: no list. */
  sites: FileSites | null;
  limits: FilesLimits;
}

export interface FilesHostExt {
  /** Null or absent: files are not offered to this run. */
  files?: FilesExt | null;
}

export type FilesContext = RunContext<HarnessMemory, FilesHostExt>;

/** The defaults a host uses when it has no limit of its own. */
export const DEFAULT_FILES_LIMITS: FilesLimits = { listMax: 50, waitDefaultSeconds: 60, waitMaxSeconds: 600, pollMs: 1_000, nothingGraceMs: 5_000 };
