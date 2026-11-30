// Downloads for the in-memory fabrics of the runner specs (E57.12, #1146): the five download actions of #1144 and #1145 and the transfer
// routes of #1141, with their rules. A download is attributed to the one session of the fake; `download_pull` moves a complete download
// into a transfer and forgets it; the transfer's content is served as a stream and counts until it is deleted; a client call must name the
// session's owner (or none, for a session opened without one), else 404, as the control plane answers.
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';

import { FabricError, type FabricClient } from '../../src/fabric/fabric.client';

export interface FakeDownload {
  id: number;
  name: string;
  content: Buffer;
  state: 'in_progress' | 'awaiting_save_dialog' | 'complete' | 'interrupted' | 'blocked_dangerous' | 'too_large' | 'cancelled';
  reason?: string;
  bytesReceived: number;
  originDomain: string | null;
}

export interface FileDownloads {
  downloads: FakeDownload[];
  /** A click on this selector starts this download (announced once, as `downloads_started` of that action). */
  onClick: Map<string, { name: string; content: string | Buffer; state?: FakeDownload['state'] }>;
  /** What `download_url` downloads for an address; an address not listed fails with `DOWNLOAD_FAILED`. */
  urls: Map<string, { name: string; content: string | Buffer }>;
  /** The live transfers: complete `up` transfers a pull left. */
  transfers: Map<string, Buffer>;
  /** Every transfer route called, oldest first: `GET /v1/transfers/<id>/content owner=<id|none>`. */
  transferCalls: string[];
  /** The owner the session was opened for; null for a session without one. Read from the session the console creates. */
  sessionOwner: string | null;
  /** The next pull fails with this error text (once per entry). */
  failPull: string[];
  /** Every download action answers this error (an old node: `unsupported: ...`). */
  failAll: string | null;
  /** Bytes of the content a transfer serves instead of the file's (a corrupted transfer). */
  corrupt: boolean;
  /** `unmatched` of every poll (E57.23): downloads the browser gave to nobody that may have been this session's. */
  unmatched: number;
  start(input: { name: string; content: string | Buffer; state?: FakeDownload['state']; reason?: string; bytesReceived?: number; originDomain?: string | null }): FakeDownload;
}

type Request = (method: string, path: string, opts?: { body?: Record<string, unknown> }) => Promise<unknown>;

/** Adds downloads and transfers to a fake fabric (`{ client, request, actions }`). Returns the downloads' state for the spec to drive. */
export function withFileDownloads(fabric: { client: FabricClient; request: Request; actions: Record<string, unknown>[] }, pageHost = 'bank.example.test'): FileDownloads {
  let nextId = 1;
  const d: FileDownloads = {
    downloads: [],
    onClick: new Map(),
    urls: new Map(),
    transfers: new Map(),
    transferCalls: [],
    sessionOwner: null,
    failPull: [],
    failAll: null,
    corrupt: false,
    unmatched: 0,
    start(input) {
      const content = Buffer.isBuffer(input.content) ? input.content : Buffer.from(input.content);
      const state = input.state ?? 'complete';
      const dl: FakeDownload = { id: nextId++, name: input.name, content, state, ...(input.reason ? { reason: input.reason } : {}), bytesReceived: input.bytesReceived ?? (state === 'complete' ? content.length : 0), originDomain: input.originDomain === undefined ? pageHost : input.originDomain };
      d.downloads.push(dl);
      return dl;
    },
  };
  const ok = (result: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ id: 'op', state: 'succeeded', result, ...extra });
  const failed = (error: string) => ({ id: 'op', state: 'failed', error });
  const view = (x: FakeDownload) => ({
    download_id: x.id,
    state: x.state,
    ...(x.state === 'interrupted' ? { reason: x.reason ?? 'other' } : {}),
    rule: 'request_tab',
    name: x.name,
    mime: '',
    bytes_received: x.bytesReceived,
    total_bytes: x.content.length,
    started_at: '2026-11-29T12:00:00Z',
    // The node path the extension reports: the console must never read, store or show it.
    ...(x.state === 'complete' ? { path: `/var/lib/hexactra/profiles/default/hexactra-files/downloads/Hexactra/session/${x.id}/${x.name}` } : {}),
    origin_domain: x.originDomain,
    changed: 1,
  });

  const inner = fabric.request;
  const request: Request = async (method, path, opts = {}) => {
    if (method === 'POST' && path === '/v1/sessions') d.sessionOwner = typeof opts.body?.owner_id === 'string' ? opts.body.owner_id : null;
    if (!(method === 'POST' && path.endsWith('/actions'))) return inner(method, path, opts);
    const action = opts.body!.action as Record<string, unknown>;
    const type = String(action.type);
    const isDownload = ['downloads_poll', 'download_pull', 'download_url', 'download_cancel', 'download_release'].includes(type);
    if (!isDownload) {
      const op = (await inner(method, path, opts)) as Record<string, unknown>;
      const starts = type === 'click' && typeof action.selector === 'string' ? d.onClick.get(action.selector) : undefined;
      if (!starts) return op;
      const dl = d.start(starts);
      return { ...op, downloads_started: [{ download_id: dl.id, name: dl.name, total_bytes: dl.content.length }] };
    }
    fabric.actions.push(action);
    if (d.failAll) return failed(d.failAll);
    const find = () => d.downloads.find((x) => x.id === action.download_id);
    switch (type) {
      case 'downloads_poll':
        return ok({ downloads: d.downloads.map(view), cursor: 1, unattributed_total: d.unmatched, unmatched: d.unmatched });
      case 'download_url': {
        const answer = d.urls.get(String(action.url));
        if (!answer) return failed('DOWNLOAD_FAILED: the browser could not start the download');
        let host: string | null = null;
        try {
          host = new URL(String(action.url)).hostname;
        } catch {
          host = null;
        }
        return ok({ download_id: d.start({ ...answer, originDomain: host }).id });
      }
      case 'download_cancel': {
        const x = find();
        if (!x) return failed('DOWNLOAD_NOT_FOUND: no such download in this session');
        if (x.state === 'in_progress' || x.state === 'awaiting_save_dialog') x.state = 'cancelled';
        return ok({ download_id: x.id, state: x.state });
      }
      case 'download_release': {
        d.downloads = d.downloads.filter((x) => x.id !== action.download_id);
        return ok({ download_id: action.download_id, released: true, file_removed: true });
      }
      default: {
        const fail = d.failPull.shift();
        if (fail) return failed(fail);
        const x = find();
        if (!x) return failed('DOWNLOAD_NOT_FOUND: no such download in this session');
        if (x.state !== 'complete') return failed(`DOWNLOAD_NOT_COMPLETE: the download has not finished (state: ${x.state})`);
        const transferId = randomUUID();
        d.transfers.set(transferId, x.content);
        // The node lets go of the file once it is in the transfer.
        d.downloads = d.downloads.filter((y) => y !== x);
        return ok({ transfer_id: transferId, size: x.content.length, sha256: createHash('sha256').update(x.content).digest('hex'), name: x.name, mime_hint: '', ...(x.originDomain ? { origin_domain: x.originDomain } : {}) });
      }
    }
  };

  const raw = async (method: string, path: string, opts: { query?: Record<string, unknown> } = {}): Promise<Response> => {
    const m = /^\/v1\/transfers\/([^/]+)(\/content)?$/.exec(path);
    const owner = typeof opts.query?.owner_id === 'string' ? opts.query.owner_id : null;
    d.transferCalls.push(`${method} ${path.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/, '<id>')} owner=${owner ?? 'none'}`);
    if (!m) throw new FabricError('api', 'unexpected', 500, `unexpected ${method} ${path}`);
    // Another owner's, an unknown and an expired transfer all answer 404 (docs/remote-control-api.md, "Transfers").
    if (owner !== d.sessionOwner || !d.transfers.has(m[1]!)) throw new FabricError('api', 'not found', 404, 'not_found');
    if (method === 'DELETE') {
      d.transfers.delete(m[1]!);
      return new Response(null, { status: 204 });
    }
    const bytes = d.transfers.get(m[1]!)!;
    return new Response(new Uint8Array(d.corrupt ? Buffer.concat([bytes, Buffer.from('!')]) : bytes), { status: 200, headers: { 'content-type': 'application/octet-stream' } });
  };

  Object.assign(fabric.client, { request, raw });
  return d;
}

/** Agent storage in memory (`AgentFileObjects`): what the real `AgentFilesService` writes to in a runner spec. */
export function memoryObjects() {
  const objects = new Map<string, Buffer>();
  return {
    objects,
    put: async (key: string, body: AsyncIterable<Buffer | Uint8Array | string>) => {
      const chunks: Buffer[] = [];
      for await (const c of body) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      objects.set(key, Buffer.concat(chunks));
    },
    get: async (key: string) => {
      const bytes = objects.get(key);
      if (!bytes) throw new Error('NoSuchKey');
      return Readable.from([bytes]);
    },
    delete: async (key: string) => void objects.delete(key),
  };
}
