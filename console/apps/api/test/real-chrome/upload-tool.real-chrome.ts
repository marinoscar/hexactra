// The console's `upload_file` tool on the real stack (E57.17, #1151; the acceptance item of #1150 "works end to end against the fixture
// page on real Chrome"): the files package's tool through `executeTool`, with the host's real upload port (`FabricUploads`) and the real
// `FabricClient` against a real control plane, a real node and its headful Chromium. Only the agent file store is in memory (the store
// itself is proven against Postgres and object storage in agent-files*.db.spec.ts), and the page port reads the page through the fabric.
//
// Run by tests/e2e/files-upload-matrix.e2e.mjs, which starts the stack and sets HEXACTRA_E2E_*; each test's `[id]` is a row of its matrix.
// Never part of `npm test` (test/real-chrome/jest.config.js).
import { createHash, randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { GatePipeline, STOPPED_TEXT, type Gate, type RunnerTool } from '@marinoscar/hexactra-agent';
import { executeTool } from '@marinoscar/hexactra-agent/engine';
import { filesGates } from '@marinoscar/hexactra-files-agent/gates';
import type { UploadPagePort, UploadPort } from '@marinoscar/hexactra-files-agent/ports';
import { fakeFilesRun, type FakeFilesRun } from '@marinoscar/hexactra-files-agent/testing';
import { uploadFile } from '@marinoscar/hexactra-files-agent/tools';
import { UPLOAD_RISK_GATE, UPLOAD_SENTENCES_OK, UPLOAD_SITE_GATE, UPLOAD_TEXT, type UploadSiteRequest } from '@marinoscar/hexactra-files-agent';

import { AgentFileError } from '../../src/agent-files/agent-files.errors';
import type { AgentFileMeta, FileOwner } from '../../src/agent-files/agent-files.service';
import { FILES_SETTINGS_DEFAULTS } from '../../src/agent-files/agent-files.settings';
import { FABRIC_URL_NAME } from '../../src/fabric/fabric.credentials';
import { FabricClient, type FabricRequest } from '../../src/fabric/fabric.client';
import { FabricUploads } from '../../src/runner/host/files/upload-port';
import { storePort, type FileStore } from '../../src/runner/host/files/store-port';

const need = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set: run this through tests/e2e/files-upload-matrix.e2e.mjs`);
  return v;
};
const FABRIC_URL = need('HEXACTRA_E2E_FABRIC_URL');
const FABRIC_TOKEN = need('HEXACTRA_E2E_FABRIC_TOKEN');
const SESSION = need('HEXACTRA_E2E_SESSION');
const TAB = Number(need('HEXACTRA_E2E_TAB'));
const SITE = need('HEXACTRA_E2E_SITE');
const RECEIVED = need('HEXACTRA_E2E_RECEIVED');
const STAGING = need('HEXACTRA_E2E_STAGING');
const OWNER: FileOwner = { userId: need('HEXACTRA_E2E_OWNER') };

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const NO = { selector: null, mark: null, x: null, y: null };
const log = { warn: jest.fn() };

/** The agent file store's contract, in memory (as test/files-host.spec.ts). */
function memoryStore() {
  const rows = new Map<string, AgentFileMeta & { bytes: Buffer }>();
  const find = (owner: FileOwner, ref: string) => {
    const row = [...rows.values()].find((r) => r.userId === owner.userId && r.state !== 'deleted' && (r.id === ref || r.handle === ref));
    if (!row) throw new AgentFileError('FILE_NOT_FOUND');
    return row;
  };
  const store: FileStore = {
    available: async () => true,
    settings: async () => ({ ...FILES_SETTINGS_DEFAULTS }),
    create: async (owner, input) => {
      const id = randomUUID();
      const row = { id, handle: `file_${id.replace(/-/g, '').slice(0, 10)}`, userId: owner.userId, runId: input.runId ?? null, chatId: input.chatId ?? null, trialId: null, source: input.source, name: input.name, contentType: 'application/octet-stream', mismatch: false, size: 0, sha256: null, originDomain: input.origin ?? null, state: 'pending' as const, failureCode: null, createdAt: new Date(), expiresAt: new Date(Date.now() + 86_400_000), deletedAt: null, bytes: Buffer.alloc(0) };
      rows.set(id, row);
      return row;
    },
    write: async (owner, ref, body) => {
      const row = find(owner, ref);
      const chunks: Buffer[] = [];
      for await (const c of body) chunks.push(Buffer.from(c as Uint8Array));
      Object.assign(row, { bytes: Buffer.concat(chunks) });
      Object.assign(row, { state: 'ready', size: row.bytes.length, sha256: sha(row.bytes) });
      return row;
    },
    get: async (owner, ref) => find(owner, ref),
    open: async (owner, ref) => {
      const row = find(owner, ref);
      // A large file is read in pieces, as from object storage.
      const pieces = function* () {
        for (let at = 0; at < row.bytes.length; at += 1024 * 1024) yield row.bytes.subarray(at, at + 1024 * 1024);
      };
      return { meta: row, stream: Readable.from(pieces()) };
    },
    list: async (owner) => ({ items: [...rows.values()].filter((r) => r.userId === owner.userId && r.state === 'ready'), nextCursor: null }),
    usage: async () => ({ files: rows.size, bytes: 0, quotaUsedBytes: 0, quotaBytes: 1e12, maxFileBytes: 1e12 }),
    remove: async (owner, ref) => void Object.assign(find(owner, ref), { state: 'deleted' }),
  };
  /** A file as the Files page's upload stores it (source `owner`), or as a tool stores it. */
  const put = async (name: string, bytes: Buffer, source: 'owner' | 'download' = 'owner') => {
    const pending = await store.create(OWNER, { source, name, expectedSize: bytes.length });
    return store.write(OWNER, pending.id, Readable.from([bytes]));
  };
  return { store, put };
}

/** The real fabric client, with every call it makes recorded, and a hook before each. */
function realFabric() {
  const client = new FabricClient({ getSecret: async (_purpose: string, name: string) => (name === FABRIC_URL_NAME ? FABRIC_URL : FABRIC_TOKEN) } as never);
  const calls: { method: string; path: string; status?: number; body?: unknown }[] = [];
  const hooks: { before?: (method: string, path: string) => void | Promise<void> } = {};
  const raw = async (method: string, path: string, opts: FabricRequest = {}): Promise<Response> => {
    const call: (typeof calls)[number] = { method, path };
    calls.push(call);
    await hooks.before?.(method, path);
    const res = await client.raw(method, path, opts);
    call.status = res.status;
    if (method === 'POST' && /\/transfers$/.test(path)) call.body = await res.clone().json();
    return res;
  };
  const act = async (action: Record<string, unknown>, timeoutMs = 60_000, signal?: AbortSignal) =>
    client.request<{ state: string; result?: { value?: unknown } & Record<string, unknown>; error?: string }>('POST', `/v1/sessions/${SESSION}/actions`, {
      body: { action: { ...action, tab_id: TAB }, timeout_ms: timeoutMs },
      timeoutMs: timeoutMs + 15_000,
      ...(signal ? { signal } : {}),
    });
  const evaluate = async (script: string): Promise<unknown> => {
    const op = await act({ type: 'evaluate', script, await_promise: true });
    if (op.state !== 'succeeded') throw new Error(`evaluate: ${JSON.stringify(op)}`);
    return op.result?.value;
  };
  return { client, calls, hooks, raw, act, evaluate };
}

interface Received {
  case: string;
  name: string;
  size: number;
  sha256: string;
}
const site = {
  received: async (): Promise<{ received: Received[]; requests: { case: string }[]; errors: string[] }> => (await fetch(`${RECEIVED}/received`)).json() as never,
  clear: async () => void (await fetch(`${RECEIVED}/clear`)),
  async waitFor(which: string, count: number, timeoutMs = 20_000): Promise<Received[]> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const r = await this.received();
      if (r.errors.length) throw new Error(`the site met errors: ${r.errors.join('; ')}`);
      const mine = r.received.filter((x) => x.case === which);
      if (mine.length >= count) return mine;
      if (Date.now() > end) throw new Error(`timed out waiting for ${count} file(s) for ${which}; got ${mine.length}`);
      await sleep(150);
    }
  },
};

/** The files on the node's staging directory of the session: what the node keeps for the page until the session ends. */
function staged(dir = STAGING): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((e) => (e.isDirectory() ? staged(join(dir, e.name)) : [join(dir, e.name)]));
}

interface Kit {
  run: FakeFilesRun;
  fabric: ReturnType<typeof realFabric>;
  files: ReturnType<typeof memoryStore>;
  uploads: FabricUploads;
  /** The `upload_file` actions the port sent. */
  acts: Record<string, unknown>[];
  /** Called when the port is about to send the action. */
  onAct?: () => void;
  call: (args: unknown) => Promise<string>;
}

/** A run with the files toolset, the host's real upload port over the real fabric, and the two gates an upload names. */
async function kit(): Promise<Kit> {
  const fabric = realFabric();
  const files = memoryStore();
  const acts: Record<string, unknown>[] = [];
  const k = {} as Kit;
  const uploads = new FabricUploads({
    session: {
      hasSession: () => true,
      id: async () => SESSION,
      actFabric: async (action, timeoutMs, opts) => {
        acts.push(action);
        k.onAct?.();
        return (await fabric.act(action, timeoutMs, opts.signal)) as never;
      },
    },
    fabric: { raw: fabric.raw } as never,
    files: files.store,
    owner: OWNER,
    runId: 'run-real-chrome',
    chatId: null,
    log,
  });
  // The page as the gates and the target read it, through the fabric (the browser toolset's own reader needs a whole browser context).
  const page: UploadPagePort = {
    open: () => true,
    url: async () => String(await fabric.evaluate('location.href')),
    resolve: (_ctx, target) => ('selector' in target ? { point: { selector: target.selector }, box: null, known: null } : 'mark' in target ? null : { point: { x: target.x, y: target.y }, box: { x: target.x, y: target.y }, known: null }),
    confirms: () => false,
    describe: async () => null,
    settled: async () => undefined,
  };
  const port: UploadPort = { page, stage: (r) => uploads.stage(r), act: (r) => uploads.act(r), release: (s) => uploads.release(s) };
  const run = fakeFilesRun({ upload: port, allowedHosts: [new URL(SITE).hostname], files: { store: storePort(files.store, OWNER) } });
  const siteGate: Gate = {
    name: UPLOAD_SITE_GATE,
    async check(ctx, request) {
      const r = request as UploadSiteRequest | null;
      const sites = (ctx.ext as { files?: { sites?: { allowed(u: string): boolean } | null } }).files?.sites;
      if (!r || !sites || sites.allowed(r.url)) return { kind: 'allow' };
      return { kind: 'refuse', text: r.refusal.text, step: r.refusal.step };
    },
  };
  const riskGate: Gate = { name: UPLOAD_RISK_GATE, check: async () => ({ kind: 'allow', data: { target: null, rule: null } }) };
  const pipeline = new GatePipeline([...filesGates, siteGate, riskGate] as never);
  Object.assign(k, { run, fabric, files, uploads, acts, call: (args: unknown) => executeTool(run.ctx, uploadFile as unknown as RunnerTool<never> as never, args, pipeline as never) });
  return k;
}

/** Every transfer the port opened was deleted again (success, failure and Stop alike), and the fabric no longer has it. */
async function assertReleased(k: Kit) {
  const created = k.fabric.calls.filter((c) => c.method === 'POST' && /\/transfers$/.test(c.path)).map((c) => (c.body as { transfer_id: string }).transfer_id);
  expect(created.length).toBeGreaterThan(0);
  const deleted = k.fabric.calls.filter((c) => c.method === 'DELETE').map((c) => c.path.split('/').pop());
  expect(deleted.sort()).toEqual([...created].sort());
  for (const id of created) {
    const r = await fetch(`${FABRIC_URL}/v1/transfers/${id}?owner_id=${encodeURIComponent(OWNER.userId)}`, { headers: { authorization: `Bearer ${FABRIC_TOKEN}` } });
    expect(r.status).toBe(404);
  }
}

async function openPage() {
  const fabric = realFabric();
  const op = await fabric.act({ type: 'navigate', url: `${SITE}/files/upload-matrix.html` });
  expect(op.state).toBe('succeeded');
  await fabric.act({ type: 'activate_tab' });
  await site.clear();
}

beforeEach(openPage);

describe('the console upload_file tool on real Chromium', () => {
  it('[9b] a site that sends the file the moment it is chosen gets it once; the intent was recorded before the browser was asked', async () => {
    const k = await kit();
    const bytes = Buffer.from(`sent on choose ${randomUUID()}\n`);
    const f = await k.files.put('on-choose.txt', bytes, 'download');
    let atAct: unknown[] = [];
    k.onAct = () => {
      atAct = k.run.store.rows().map((r) => ({ action: r.action, phase: r.phase, summary: r.summary }));
    };
    const text = await k.call({ files: [f.handle], target: { ...NO, selector: '#instant9' } });
    expect(text.split('\n')[0]).toBe(`The page's file field now holds 1 file. ${UPLOAD_SENTENCES_OK.input}`);
    expect(text).toContain(UPLOAD_TEXT.submit);
    expect(atAct).toEqual([{ action: 'upload_file', phase: 'intent', summary: 'about to upload 1 file to the page' }]);
    const [got] = await site.waitFor('instant', 1);
    expect(got).toMatchObject({ name: 'on-choose.txt', size: bytes.length, sha256: sha(bytes) });
    await sleep(1000);
    expect((await site.received()).received.filter((r) => r.case === 'instant')).toHaveLength(1);
    expect(k.acts).toHaveLength(1);
    const rows = k.run.store.rows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'upload_file', phase: 'done', ok: true, summary: `put 1 file on the page (${bytes.length} B, input): "on-choose.txt"` });
    expect(JSON.stringify(rows)).not.toContain(sha(bytes));
    await assertReleased(k);
  });

  it('[20] a file the owner added on the Files page reaches the site by its handle, under its name', async () => {
    const k = await kit();
    const bytes = Buffer.concat([Buffer.from('%PDF-1.7 owner upload\n'), Buffer.from(randomUUID())]);
    const f = await k.files.put('Owner résumé 2026.pdf', bytes, 'owner');
    expect(f.source).toBe('owner');
    const text = await k.call({ files: [f.handle], target: { ...NO, selector: '#names16' } });
    expect(text).toContain(`"Owner résumé 2026.pdf"`);
    const [got] = await site.waitFor('names', 1);
    expect(got).toMatchObject({ name: 'Owner résumé 2026.pdf', size: bytes.length, sha256: sha(bytes) });
    await assertReleased(k);
  });

  it('[21] Stop pressed while the file is staged: nothing is sent to the browser, nothing is set, the staging is removed', async () => {
    const k = await kit();
    const bytes = Buffer.alloc(40 * 1024 * 1024, 7);
    const f = await k.files.put('large-stopped.bin', bytes, 'download');
    const before = staged().length;
    // The owner presses Stop while the second part of the file is on its way to the fabric.
    let parts = 0;
    k.fabric.hooks.before = (method, path) => {
      if (method === 'PUT' && /\/parts\//.test(path) && ++parts === 2) k.run.stop.stop();
    };
    const text = await k.call({ files: [f.handle], target: { ...NO, selector: '#names16' } });
    expect(text).toBe(STOPPED_TEXT);
    expect(k.acts).toEqual([]);
    expect(k.run.store.rows().map((r) => [r.action, r.ok, r.summary])).toEqual([['upload_file', false, 'Stopped by the owner while this was running; nothing was put on the page.']]);
    await assertReleased(k);
    await sleep(800);
    expect((await site.received()).requests).toEqual([]);
    expect(await k.fabric.evaluate(`document.getElementById('names16').files.length`)).toBe(0);
    // Nothing new on the node: the port never sent the action, so the node staged nothing.
    expect(staged().length).toBe(before);
  });

  it('[T] upload_file puts two stored files on a `multiple` field of the real page, in order', async () => {
    const k = await kit();
    const a = Buffer.from(`first ${randomUUID()}\n`);
    const b = Buffer.from(`second ${randomUUID()}\n`);
    const fa = await k.files.put('first.txt', a, 'download');
    const fb = await k.files.put('second.txt', b, 'download');
    const text = await k.call({ files: [fa.handle, fb.handle], target: { ...NO, selector: '#multi' } });
    expect(text.split('\n')[0]).toBe(`The page's file field now holds 2 files. ${UPLOAD_SENTENCES_OK.input}`);
    const got = await site.waitFor('multi', 2);
    expect(got.map((g) => [g.name, g.sha256])).toEqual([
      ['first.txt', sha(a)],
      ['second.txt', sha(b)],
    ]);
    await assertReleased(k);
  });

  it('[T] a mail attachment the host keeps (mail_attachment_to_browser\'s path: keep, then the same upload) reaches a drop zone', async () => {
    const k = await kit();
    const bytes = Buffer.from(`attachment ${randomUUID()}\n`);
    // What mail_attachment_to_browser does once it fetched the attachment: keep it as a file of the run, then upload it.
    const kept = await k.uploads.keep({ source: 'mail', name: 'invoice-attachment.txt', bytes });
    const text = await k.call({ files: [kept.handle], target: { ...NO, selector: '#zone11' } });
    expect(text.split('\n')[0]).toBe(`The page's file field now holds 1 file. ${UPLOAD_SENTENCES_OK.drop}`);
    const [got] = await site.waitFor('zone-drop', 1);
    expect(got).toMatchObject({ name: 'invoice-attachment.txt', sha256: sha(bytes) });
    await assertReleased(k);
  });

  it('[T] a page on a site outside the allowed sites is refused before anything is staged', async () => {
    const k = await kit();
    const f = await k.files.put('never.txt', Buffer.from('never'), 'download');
    const other = new URL(SITE);
    other.hostname = other.hostname === '127.0.0.1' ? 'localhost' : '127.0.0.1';
    expect((await k.fabric.act({ type: 'navigate', url: `${other.origin}/files/upload-matrix.html` })).state).toBe('succeeded');
    const text = await k.call({ files: [f.handle], target: { ...NO, selector: '#names16' } });
    expect(text).toBe(UPLOAD_TEXT.siteRefused([new URL(SITE).hostname]));
    expect(k.fabric.calls.filter((c) => /transfers/.test(c.path))).toEqual([]);
    expect(k.acts).toEqual([]);
  });
});
