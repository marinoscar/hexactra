// Uploads for the in-memory fabrics of the runner specs (E57.16, #1150): the client routes of a `down` transfer (#1141) and the
// `upload_file` action (#1149), with their rules. A transfer belongs to the one session of the fake and to the owner it was opened for
// (403 on a create with another owner, 404 anywhere else, as the control plane answers); the action takes only complete transfers whose
// bytes have the declared size and sha256; the page is a set of file fields, and what each received is kept by name, size and the hash of
// the bytes that arrived, the way a site's server would see them.
import { createHash, randomUUID } from 'node:crypto';

import { FabricError, type FabricClient } from '../../src/fabric/fabric.client';

export interface FakeField {
  /** The field's `accept` attribute. */
  accept?: string;
  /** Whether it takes more than one file. */
  multiple?: boolean;
  disabled?: boolean;
  /** How the browser reaches it (`input` when absent). */
  mechanism?: 'input' | 'chooser' | 'drop' | 'native_chooser';
}

export interface FakeDownTransfer {
  size: number;
  sha256: string | null;
  parts: Map<number, Buffer>;
  complete: boolean;
}

export interface FileUploads {
  /** The page's file fields, by selector or `x,y`. A target that is not listed takes no file. */
  fields: Map<string, FakeField>;
  /** Every upload the page took, oldest first. */
  received: { target: string; files: { name: string; size: number; sha256: string }[] }[];
  /** The live `down` transfers. Empty once an upload settled. */
  transfers: Map<string, FakeDownTransfer>;
  /** Every transfer route called, oldest first: `PUT /v1/transfers/<id>/parts/0 owner=<id|none> bytes=8`. */
  calls: string[];
  /** The owner the session was opened for; null for a session without one. Read from the session the console creates. */
  sessionOwner: string | null;
  /** The part size the fake announces (the real one is 8 MiB): small, so a short file takes several parts. */
  partSize: number;
  /** The next `upload_file` answers this failed operation (once per entry): `NO_FILE_FIELD: ...`. */
  failNext: string[];
  /** Every `upload_file` answers this error (an old node: `unsupported: ...`). */
  failAll: string | null;
  /** The next `upload_file` request throws this (a refusal of the control plane, or a broken connection), once per entry. */
  throwNext: Error[];
  /** The next `upload_file` ends in this state without an answer (`timed_out`), once per entry. With `setsBeforeFailing` the page still took the files. */
  stateNext: ('timed_out' | 'cancelled')[];
  setsBeforeFailing: boolean;
  /** The next transfer route matching this (`create`, `part`, `complete`) fails with this status, once per entry. */
  failRoute: { route: 'create' | 'part' | 'complete' | 'delete'; status: number; code: string }[];
  /** Called when an `upload_file` reaches the browser, before it answers. */
  onUpload: (() => void | Promise<void>) | null;
}

type Request = (method: string, path: string, opts?: { body?: Record<string, unknown>; signal?: AbortSignal }) => Promise<unknown>;
type Raw = (method: string, path: string, opts?: { query?: Record<string, unknown>; body?: Record<string, unknown>; bytes?: Uint8Array }) => Promise<Response>;

/** Adds uploads to a fake fabric (`{ client, request, actions }`). Call it after `withFileDownloads` when a spec needs both. */
export function withFileUploads(fabric: { client: FabricClient; request: Request; actions: Record<string, unknown>[] }): FileUploads {
  const u: FileUploads = {
    fields: new Map(),
    received: [],
    transfers: new Map(),
    calls: [],
    sessionOwner: null,
    partSize: 8,
    failNext: [],
    failAll: null,
    throwNext: [],
    stateNext: [],
    setsBeforeFailing: false,
    failRoute: [],
    onUpload: null,
  };
  const ok = (result: Record<string, unknown>) => ({ id: 'op', state: 'succeeded', result });
  const failed = (error: string) => ({ id: 'op', state: 'failed', error });
  const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
  const bytesOf = (t: FakeDownTransfer) => Buffer.concat([...t.parts.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b));
  const client = fabric.client as unknown as { request: Request; raw?: Raw };

  const inner = client.request ?? fabric.request;
  const request: Request = async (method, path, opts = {}) => {
    if (method === 'POST' && path === '/v1/sessions') u.sessionOwner = typeof opts.body?.owner_id === 'string' ? opts.body.owner_id : null;
    const action = method === 'POST' && path.endsWith('/actions') ? (opts.body!.action as Record<string, unknown>) : null;
    if (!action || action.type !== 'upload_file') return inner(method, path, opts);
    fabric.actions.push(action);
    const thrown = u.throwNext.shift();
    if (thrown) throw thrown;
    await u.onUpload?.();
    if (opts.signal?.aborted) throw new FabricError('aborted', 'The request was cancelled');
    if (u.failAll) return failed(u.failAll);
    const refs = action.files as { transfer_id: string; name: string; size: number; sha256: string }[];
    const target = action.target as { selector?: string; x?: number; y?: number };
    const key = typeof target.selector === 'string' ? target.selector : `${target.x},${target.y}`;
    // The node fetches each transfer and checks it before the browser hears of the upload.
    const files: { name: string; size: number; sha256: string }[] = [];
    for (const ref of refs) {
      const t = u.transfers.get(ref.transfer_id);
      if (!t || !t.complete) return failed("TRANSFER_FAILED: a file's transfer is not a complete transfer to this session's node");
      const bytes = bytesOf(t);
      if (bytes.length !== ref.size || sha(bytes) !== ref.sha256) return failed('FILE_CORRUPT: a file did not arrive with its declared size and sha256');
      files.push({ name: ref.name, size: bytes.length, sha256: sha(bytes) });
    }
    const take = () => u.received.push({ target: key, files });
    if (u.failNext.length > 0) {
      if (u.setsBeforeFailing) take();
      return failed(u.failNext.shift()!);
    }
    const state = u.stateNext.shift();
    if (state) {
      if (u.setsBeforeFailing) take();
      return { id: 'op', state, error: state === 'timed_out' ? 'browser did not reply before the deadline; the action may still have run' : 'the session ended first' };
    }
    const field = u.fields.get(key);
    if (!field) return failed('NO_FILE_FIELD: the target is not, and does not lead to, anything that takes a file');
    if (field.disabled) return failed('FIELD_DISABLED: the file field is disabled');
    if (!field.multiple && files.length > 1) return failed('FIELD_SINGLE: the field takes one file');
    take();
    return ok({ set: files.length, mechanism: field.mechanism ?? 'input', ...(field.accept ? { field_accepts: field.accept } : {}), verified: field.mechanism !== 'native_chooser' });
  };

  const before = client.raw;
  const raw: Raw = async (method, path, opts = {}) => {
    const create = /^\/v1\/sessions\/[^/]+\/transfers$/.test(path) && method === 'POST';
    const m = /^\/v1\/transfers\/([^/]+)(?:\/(parts)\/(\d+)|\/(complete))?$/.exec(path);
    const mine = create || (m && u.transfers.has(m[1]!)) || (m && (m[2] || m[4]));
    if (!mine) {
      if (before) return before(method, path, opts);
      throw new FabricError('api', 'not found', 404, 'not_found');
    }
    const owner = create ? (typeof opts.body?.owner_id === 'string' ? opts.body.owner_id : null) : typeof opts.query?.owner_id === 'string' ? opts.query.owner_id : null;
    const route = create ? 'create' : m![2] ? 'part' : m![4] ? 'complete' : method === 'DELETE' ? 'delete' : 'state';
    u.calls.push(`${method} ${path.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, '<id>')} owner=${owner ?? 'none'}${opts.bytes ? ` bytes=${opts.bytes.length}` : ''}`);
    const forced = u.failRoute.findIndex((f) => f.route === route);
    if (forced >= 0) {
      const [f] = u.failRoute.splice(forced, 1);
      throw new FabricError('api', f!.code, f!.status, f!.code);
    }
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (create) {
      if (owner !== u.sessionOwner) throw new FabricError('unauthorized', 'The fabric refused the service token (403)', 403, 'forbidden');
      const body = opts.body ?? {};
      if (body.direction !== 'down' || typeof body.size !== 'number') throw new FabricError('api', 'invalid', 400, 'invalid_request');
      const id = randomUUID();
      u.transfers.set(id, { size: body.size, sha256: typeof body.sha256 === 'string' ? body.sha256 : null, parts: new Map(), complete: false });
      return json({ transfer_id: id, direction: 'down', size: body.size, part_size: u.partSize, parts: Math.ceil(body.size / u.partSize), state: 'open' }, 201);
    }
    const t = u.transfers.get(m![1]!);
    // Another owner's, an unknown and an expired transfer all answer 404.
    if (!t || owner !== u.sessionOwner) throw new FabricError('api', 'not found', 404, 'not_found');
    if (route === 'part') {
      const n = Number(m![3]);
      const bytes = Buffer.from(opts.bytes ?? new Uint8Array());
      const last = n === Math.ceil(t.size / u.partSize) - 1;
      const want = last ? t.size - n * u.partSize : u.partSize;
      if (n * u.partSize >= t.size || bytes.length !== want) throw new FabricError('api', 'invalid part', 400, 'transfer_part_invalid');
      t.parts.set(n, bytes);
      return json({ transfer_id: m![1], received_parts: [...t.parts.keys()] });
    }
    if (route === 'complete') {
      const bytes = bytesOf(t);
      if (bytes.length !== t.size) throw new FabricError('api', 'incomplete', 409, 'transfer_incomplete');
      const given = typeof opts.body?.sha256 === 'string' ? opts.body.sha256 : t.sha256;
      if (given && given !== sha(bytes)) {
        u.transfers.delete(m![1]!);
        throw new FabricError('api', 'sha256 mismatch', 422, 'transfer_sha256_mismatch');
      }
      t.complete = true;
      return json({ transfer_id: m![1], state: 'complete', sha256: sha(bytes) });
    }
    if (method === 'DELETE') {
      u.transfers.delete(m![1]!);
      return new Response(null, { status: 204 });
    }
    return json({ transfer_id: m![1], state: t.complete ? 'complete' : 'open' });
  };

  Object.assign(fabric.client, { request, raw });
  return u;
}
