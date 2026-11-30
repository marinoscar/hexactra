// The page as a PDF and the browser's Save window for the in-memory fabrics of the runner specs (E57.14, #1148): `print_pdf`,
// `save_dialog_accept` and `save_pull`, with their rules. Call it AFTER `withFileDownloads`: a PDF is one of the fake's downloads, and a
// saved file leaves the node as one of its transfers.
import { createHash, randomUUID } from 'node:crypto';

import type { FabricClient } from '../../src/fabric/fabric.client';
import type { FileDownloads } from './fake-file-downloads';

export type FakeSaveWindow =
  /** A download of the session waits behind it. */
  | { kind: 'download'; downloadId: number }
  /** A page's own window. `notWritten`: how many `save_pull` answer `SAVE_NOT_WRITTEN` first. */
  | { kind: 'file'; name: string; content: string | Buffer; notWritten?: number };

export interface PageSaves {
  /** What `print_pdf` prints. Null: the page cannot be printed. */
  page: { title: string; content: string | Buffer } | null;
  /** The Save window on the node's screen, if any. */
  window: FakeSaveWindow | null;
  /** The files pages wrote behind answered windows, by save id, until pulled. */
  saved: Map<string, { name: string; content: Buffer; notWritten: number }>;
  /** Every one of the three actions, as sent. */
  calls: Record<string, unknown>[];
  /** Every one of the three actions answers this error (an old node: `unsupported: ...`). */
  failAll: string | null;
  /** The next action of this type fails with this text (once per entry). */
  failNext: { type: string; error: string }[];
  /** The next action of this type is refused by the fabric itself with this message (a session that waits for its person). */
  refuseNext: { type: string; message: string }[];
}

type Request = (method: string, path: string, opts?: { body?: Record<string, unknown> }) => Promise<unknown>;

export function withPageSave(fabric: { client: FabricClient }, downloads: FileDownloads): PageSaves {
  const s: PageSaves = { page: { title: 'Invoice 4411', content: '%PDF-1.7 THE-BYTES-OF-THE-INVOICE' }, window: null, saved: new Map(), calls: [], failAll: null, failNext: [], refuseNext: [] };
  const ok = (result: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ id: 'op', state: 'succeeded', result, ...extra });
  const failed = (error: string) => ({ id: 'op', state: 'failed', error });
  const inner = (fabric.client as unknown as { request: Request }).request;
  const request: Request = async (method, path, opts = {}) => {
    if (!(method === 'POST' && path.endsWith('/actions'))) return inner(method, path, opts);
    const action = opts.body!.action as Record<string, unknown>;
    const type = String(action.type);
    if (!['print_pdf', 'save_dialog_accept', 'save_pull'].includes(type)) return inner(method, path, opts);
    s.calls.push(action);
    const refusal = s.refuseNext.findIndex((r) => r.type === type);
    if (refusal >= 0) throw new Error(s.refuseNext.splice(refusal, 1)[0]!.message);
    if (s.failAll) return failed(s.failAll);
    const fail = s.failNext.findIndex((f) => f.type === type);
    if (fail >= 0) return failed(s.failNext.splice(fail, 1)[0]!.error);
    switch (type) {
      case 'print_pdf': {
        if (!s.page) return failed('DOWNLOAD_FAILED: Chrome could not print this page to a PDF');
        const d = downloads.start({ name: `${s.page.title}.pdf`, content: s.page.content });
        // As for any download the session starts: the action's own answer says it began.
        return ok({ download_id: d.id }, { downloads_started: [{ download_id: d.id, name: d.name, total_bytes: d.content.length }] });
      }
      case 'save_dialog_accept': {
        const w = s.window;
        if (!w) return failed("NO_SAVE_DIALOG: no Save dialog of this session's browser is on the node's desktop (or more than one is); nothing was typed");
        s.window = null;
        if (w.kind === 'download') {
          const d = downloads.downloads.find((x) => x.id === w.downloadId);
          if (d) Object.assign(d, { state: 'complete', bytesReceived: d.content.length });
          return ok({ kind: 'download', download_ids: [w.downloadId] });
        }
        const saveId = randomUUID();
        s.saved.set(saveId, { name: w.name, content: Buffer.isBuffer(w.content) ? w.content : Buffer.from(w.content), notWritten: w.notWritten ?? 0 });
        return ok({ kind: 'file', save_id: saveId, name: w.name });
      }
      default: {
        const saved = s.saved.get(String(action.save_id));
        if (!saved) return failed('SAVE_NOT_FOUND: this session has no such saved file');
        if (saved.notWritten > 0) {
          saved.notWritten -= 1;
          return failed('SAVE_NOT_WRITTEN: the page has not finished writing the file; send the action again');
        }
        s.saved.delete(String(action.save_id));
        const transferId = randomUUID();
        downloads.transfers.set(transferId, saved.content);
        return ok({ transfer_id: transferId, size: saved.content.length, sha256: createHash('sha256').update(saved.content).digest('hex'), name: saved.name, mime_hint: '' });
      }
    }
  };
  Object.assign(fabric.client, { request });
  return s;
}
