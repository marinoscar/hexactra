// `PageSavePort` over the run's browser session on the fabric (E57.14, #1148): the page as a PDF, and the browser's own Save window.
//
//   print_pdf            the extension prints the tab to a PDF and saves it as a download of the session (#1144's rule 1). The answer is
//                        the download's id: the PDF then comes into storage through the download port, marked `generated`.
//   save_dialog_accept   the node agent answers the Save window of the session's browser: Enter for a download's own window, a path the
//                        agent built for a page's window. The action carries no path and no name, and its answer holds none.
//   save_pull            the node agent streams the file the page wrote into a fabric transfer; from there it is stored exactly as a
//                        pulled download is (`FabricDownloads.keepPulled`).
//
// Bytes never rest here, and a node path is never read: the fabric names a saved file by an id.
import { FileToolError, isFileToolError, type FileToolErrorCode, type FileView, type PageSavePort, type SaveDialogAnswer, type SavedFileRef } from '@marinoscar/hexactra-files-agent';

import type { FabricOperation } from '../../fabric-session';
import { PULL_MAX_MS, type DownloadSession, type FabricDownloads } from './download-port';
import { downloadErrorCode, pulledTransfer } from './fabric-downloads';

/** How long the browser may take to print a page. */
export const PRINT_PDF_TIMEOUT_MS = 90_000;
/** How long the node may take to find the Save window and type into it. */
export const SAVE_DIALOG_TIMEOUT_MS = 60_000;

/** The fabric's codes of the Save window (`hexactra_core::downloads::save_codes`), as the text before the first ':' of an error. */
const SAVE_CODES: Readonly<Record<string, FileToolErrorCode>> = {
  NO_SAVE_DIALOG: 'NO_SAVE_DIALOG',
  SAVE_NOT_FOUND: 'SAVE_NOT_FOUND',
  SAVE_NOT_WRITTEN: 'SAVE_NOT_WRITTEN',
};

/**
 * The code of a failed save action, from the fabric's error text: only the text before the first ':' is read, against the closed lists.
 * A session that waits for its person (a question, a typed secret) is `SAVE_BUSY`; an old node is `NODE_OUTDATED`.
 */
export function saveErrorCode(text: string | null | undefined, fallback: FileToolErrorCode = 'UNAVAILABLE'): FileToolErrorCode {
  const t = String(text ?? '');
  const head = /^\s*([A-Za-z_]+)\s*:/.exec(t)?.[1];
  if (head && SAVE_CODES[head]) return SAVE_CODES[head];
  if (/handoff_pending|waiting for a human|a secret is being typed/i.test(t)) return 'SAVE_BUSY';
  return downloadErrorCode(t, fallback);
}

/** What `save_dialog_accept` answers, read strictly. Null when it is not one. */
export function saveDialogAnswer(result: Record<string, unknown> | undefined): SaveDialogAnswer | null {
  const r = result ?? {};
  if (r.kind === 'download') return { kind: 'download' };
  if (r.kind !== 'file' || typeof r.save_id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(r.save_id)) return null;
  return { kind: 'file', save: { saveId: r.save_id.toLowerCase(), name: typeof r.name === 'string' && r.name ? r.name.slice(0, 300) : 'file' } };
}

/** After these codes a saved file is still on the node (or may be): it stays pending. After any other it is let go. */
const STILL_ON_NODE: ReadonlySet<FileToolErrorCode> = new Set<FileToolErrorCode>(['SAVE_NOT_WRITTEN', 'TRANSFER_FAILED', 'ABORTED', 'UNAVAILABLE', 'SAVE_BUSY']);

export interface FabricPageSaveOptions {
  session: DownloadSession;
  /** The run's download port: a PDF is one of its downloads, and a saved file is stored the way it stores a pulled one. */
  downloads: FabricDownloads;
}

const aborted = (signal?: AbortSignal): boolean => signal?.aborted === true;

export class FabricPageSave implements PageSavePort {
  /** The files of the Save windows this job answered that are not stored yet. */
  private saved: SavedFileRef[] = [];

  constructor(private readonly o: FabricPageSaveOptions) {}

  /** One action of the run's session; every failure is a code. `fallback` is the code of a failure the fabric did not name. */
  private async call(action: Record<string, unknown>, timeoutMs: number, opts: { signal?: AbortSignal; waitForTakeover?: boolean; fallback: FileToolErrorCode }): Promise<Record<string, unknown>> {
    let op: FabricOperation;
    try {
      op = await this.o.session.act(action, timeoutMs, { ...(opts.signal ? { signal: opts.signal } : {}), waitForTakeover: opts.waitForTakeover ?? false });
    } catch (e) {
      if (aborted(opts.signal)) throw new FileToolError('ABORTED');
      // The fabric refused the request itself (a session that waits for its person, an action an old control plane does not know), or could
      // not be reached.
      throw new FileToolError(saveErrorCode(e instanceof Error ? `${(e as { code?: string }).code ?? ''} ${e.message}` : '', 'UNAVAILABLE'));
    }
    if (op.state !== 'succeeded') throw new FileToolError(saveErrorCode(op.error, opts.fallback));
    return op.result ?? {};
  }

  async printPdf(req: { landscape: boolean; background: boolean; signal?: AbortSignal }): Promise<{ downloadId: number }> {
    let r: Record<string, unknown>;
    try {
      // Like any action of the run, it opens the run's browser when there is none yet and waits for a person who took it over.
      r = await this.call({ type: 'print_pdf', landscape: req.landscape, background: req.background }, PRINT_PDF_TIMEOUT_MS, { ...(req.signal ? { signal: req.signal } : {}), waitForTakeover: true, fallback: 'PDF_FAILED' });
    } catch (e) {
      // The extension's "the browser could not start that download" is, here, a page that could not be printed.
      throw isFileToolError(e) && e.code === 'DOWNLOAD_FAILED' ? new FileToolError('PDF_FAILED') : e;
    }
    if (typeof r.download_id !== 'number' || !Number.isInteger(r.download_id) || r.download_id < 0) throw new FileToolError('PDF_FAILED');
    this.o.downloads.markGenerated(r.download_id);
    return { downloadId: r.download_id };
  }

  async acceptDialog(req: { signal?: AbortSignal }): Promise<SaveDialogAnswer> {
    // A job without a browser has no Save window, and answering one never opens a browser.
    if (!this.o.session.hasSession()) throw new FileToolError('NO_SAVE_DIALOG');
    const answer = saveDialogAnswer(await this.call({ type: 'save_dialog_accept' }, SAVE_DIALOG_TIMEOUT_MS, { ...(req.signal ? { signal: req.signal } : {}), fallback: 'UNAVAILABLE' }));
    if (!answer) throw new FileToolError('UNAVAILABLE');
    if (answer.kind === 'file') this.saved.push(answer.save);
    return answer;
  }

  pending(): readonly SavedFileRef[] {
    return [...this.saved];
  }

  async pullSaved(req: { save: SavedFileRef; signal?: AbortSignal; timeoutMs: number }): Promise<FileView> {
    const budget = Math.min(req.timeoutMs, PULL_MAX_MS);
    const deadline = Date.now() + budget;
    try {
      // 1. The node moves the file the page wrote into a transfer, and lets go of it. While the page writes: `SAVE_NOT_WRITTEN`.
      const pulled = pulledTransfer(await this.call({ type: 'save_pull', save_id: req.save.saveId }, Math.max(1_000, budget), { ...(req.signal ? { signal: req.signal } : {}), fallback: 'TRANSFER_FAILED' }));
      if (!pulled) throw new FileToolError('TRANSFER_FAILED');
      // 2. From the transfer into the store, checked and then deleted, as for a download. The name is the one on the node's disk.
      const file = await this.o.downloads.keepPulled(pulled, { source: 'download', name: pulled.name || req.save.name || 'file', origin: null }, deadline, req.signal);
      this.forget(req.save);
      return file;
    } catch (e) {
      const code = isFileToolError(e) ? e.code : 'UNAVAILABLE';
      if (!STILL_ON_NODE.has(code)) this.forget(req.save);
      throw isFileToolError(e) ? e : new FileToolError('UNAVAILABLE');
    }
  }

  private forget(save: SavedFileRef): void {
    this.saved = this.saved.filter((s) => s.saveId !== save.saveId);
  }
}
