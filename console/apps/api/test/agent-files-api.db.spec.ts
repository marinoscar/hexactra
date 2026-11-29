// The Files API (E57.4, #1137) against a real, migrated and seeded database and the whole app: owner scoping, the streamed upload
// and its limits, the signed download link (15 minutes, one file, one owner), how the bytes are served (always an attachment,
// never a type a browser renders), HTTP Range, FILE_EXPIRED on every route, FILES_OFF, paging and filters. The objects are kept by
// a fake of the storage port that writes files in a temporary directory, as in test/agent-files.db.spec.ts.
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { FILE_LINK_KIND, FILE_LINK_TTL_S, attachmentDisposition, sliceStream } from '../src/agent-files/agent-files.controller';
import type { AgentFileObjects } from '../src/agent-files/agent-files.objects';
import { redactedFileContentUrl } from '../src/agent-files/agent-files.paths';
import { AgentFilesService } from '../src/agent-files/agent-files.service';
import type { FilesSettings } from '../src/agent-files/agent-files.settings';
import { createApp } from '../src/main';
import { PrismaService } from '../src/prisma/prisma.service';
import { signToken, verifyToken } from '../src/tasks/signed-token';

const MB = 1024 * 1024;
const stamp = randomUUID().slice(0, 8);

let app: NestFastifyApplication;
let prisma: PrismaService;
let files: AgentFilesService;
let dir: string;
let settings: Partial<FilesSettings> = {};

const pathOf = (key: string) => join(dir, encodeURIComponent(key));
const stored = () => readdirSync(dir).map((f) => decodeURIComponent(f));
const disk: AgentFileObjects = {
  put: async (key, body) => {
    await pipeline(body, createWriteStream(pathOf(key)));
  },
  get: async (key) => {
    if (!existsSync(pathOf(key))) throw new Error('NoSuchKey');
    return createReadStream(pathOf(key));
  },
  delete: async (key) => {
    rmSync(pathOf(key), { force: true });
  },
};

async function login(name: string, role: 'contributor' | 'viewer' = 'contributor') {
  const email = `files-api-${name}-${stamp}@example.test`;
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email, role } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const id = (await prisma.user.findUniqueOrThrow({ where: { email }, select: { id: true } })).id;
  return { token, id };
}
type User = Awaited<ReturnType<typeof login>>;

const api = (u: User | null, method: 'GET' | 'POST' | 'DELETE', url: string, headers: Record<string, string> = {}) =>
  app.inject({ method, url: `/api${url}`, headers: { ...(u ? { authorization: `Bearer ${u.token}` } : {}), ...headers } });
const codeOf = (res: { json: () => { code?: string } }) => res.json().code;

/** A `multipart/form-data` body with one file part, as a browser or curl sends it. */
function multipart(name: string, content: Buffer | Readable, field = 'file'): { headers: Record<string, string>; payload: Buffer | Readable } {
  const boundary = `----files-api-${randomUUID()}`;
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  const headers = { 'content-type': `multipart/form-data; boundary=${boundary}` };
  if (Buffer.isBuffer(content)) return { headers, payload: Buffer.concat([head, content, tail]) };
  const body = async function* () {
    yield head;
    yield* content;
    yield tail;
  };
  // A stream has no declared length: the request is sent chunked.
  return { headers, payload: Readable.from(body()) };
}
async function upload(u: User, name: string, content: Buffer | Readable) {
  const m = multipart(name, content);
  return app.inject({ method: 'POST', url: '/api/files', headers: { authorization: `Bearer ${u.token}`, ...m.headers }, payload: m.payload });
}
async function uploaded(u: User, name: string, content: Buffer): Promise<{ id: string; handle: string; name: string; expiresAt: string }> {
  const res = await upload(u, name, content);
  expect(res.statusCode).toBe(201);
  return res.json().data;
}
async function linkOf(u: User, id: string): Promise<{ url: string; expiresAt: string }> {
  const res = await api(u, 'POST', `/files/${id}/link`);
  expect(res.statusCode).toBe(200);
  return res.json().data;
}

type Internals = { objects?: AgentFileObjects; systemSettings?: { getNamespace: (key: string) => Promise<unknown> } };

const workerMode = process.env.JOBS_WORKER_MODE;
beforeAll(async () => {
  process.env.JOBS_WORKER_MODE = 'off';
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  if (workerMode === undefined) delete process.env.JOBS_WORKER_MODE;
  else process.env.JOBS_WORKER_MODE = workerMode;
  prisma = app.get(PrismaService);
  files = app.get(AgentFilesService, { strict: false });
  dir = mkdtempSync(join(tmpdir(), 'agent-files-api-spec-'));
  (files as unknown as Internals).objects = disk;
  (files as unknown as Internals).systemSettings = { getNamespace: async (key) => (key === 'files' ? settings : undefined) };
}, 120_000);
afterAll(async () => {
  await app?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  settings = {};
});

describe('the Files API (E57.4)', () => {
  it('an upload is stored as it arrives: source owner, a sanitised name, the type read from the bytes, and nothing of the storage in the answer', async () => {
    const a = await login('upload');
    const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(2048, 0x20)]);
    const res = await upload(a, '../../etc/Quarterly <b>report</b>.pdf', pdf);
    expect(res.statusCode).toBe(201);
    const f = res.json().data;
    expect(f).toMatchObject({ source: 'owner', contentType: 'application/pdf', mismatch: false, size: pdf.length, state: 'ready', runId: null, chatId: null, originDomain: null, failureCode: null });
    expect(f.sha256).toBe(createHash('sha256').update(pdf).digest('hex'));
    expect(f.handle).toMatch(/^file_[0-9a-f]{10}$/);
    // The name is sanitised by the store: no path, no markup characters a shell or a page would act on.
    expect(f.name).not.toMatch(/[/\\<>]/);
    expect(f.name).toMatch(/\.pdf$/);
    expect(Object.keys(f).sort()).toEqual(['chatId', 'contentType', 'createdAt', 'expiresAt', 'failureCode', 'handle', 'id', 'mismatch', 'name', 'originDomain', 'runId', 'sha256', 'size', 'source', 'state']);
    expect(res.body).not.toContain('agent-files/');
    expect(res.body).not.toContain(a.id);
    // 24 hours by default, fixed at creation.
    expect(Math.round((Date.parse(f.expiresAt) - Date.parse(f.createdAt)) / 3_600_000)).toBe(24);
    // One file's details, by id and by handle.
    for (const ref of [f.id, f.handle]) {
      const one = await api(a, 'GET', `/files/${ref}`);
      expect([one.statusCode, one.json().data]).toEqual([200, f]);
    }
    const row = await prisma.agentFile.findUniqueOrThrow({ where: { id: f.id } });
    expect(stored()).toContain(row.storageKey);
  });

  it("every route is the caller's own: another user's id or handle is the same 404 as a missing one, and no session is a 401", async () => {
    const a = await login('owner');
    const b = await login('other');
    const f = await uploaded(a, 'mine.txt', Buffer.from('mine'));
    for (const ref of [f.id, f.handle, randomUUID(), 'file_0000000000', 'not-an-id']) {
      const who = ref === f.id || ref === f.handle ? b : a;
      for (const [method, url] of [['GET', `/files/${ref}`], ['POST', `/files/${ref}/link`], ['DELETE', `/files/${ref}`]] as const) {
        const res = await api(who, method, url);
        expect([method, ref, res.statusCode, codeOf(res)]).toEqual([method, ref, 404, 'FILE_NOT_FOUND']);
      }
    }
    expect((await api(b, 'GET', '/files')).json().data).toEqual({ items: [], nextCursor: null });
    expect((await api(b, 'GET', '/files/usage')).json().data).toMatchObject({ files: 0, bytes: 0 });
    // The owner still has it.
    expect((await api(a, 'GET', `/files/${f.id}`)).statusCode).toBe(200);
    for (const [method, url] of [['GET', '/files'], ['GET', '/files/usage'], ['GET', `/files/${f.id}`], ['POST', '/files'], ['POST', `/files/${f.id}/link`], ['DELETE', `/files/${f.id}`]] as const) {
      expect([method, url, (await api(null, method, url)).statusCode]).toEqual([method, url, 401]);
    }
  });

  it('a viewer sees and downloads their files but can neither add nor delete one', async () => {
    const v = await login('viewer', 'viewer');
    const stored = await files.put({ userId: v.id }, { source: 'download', name: 'report.csv', origin: 'https://shop.example.test/x' }, Readable.from([Buffer.from('a,b\n1,2\n')]));
    expect((await api(v, 'GET', '/files')).json().data.items.map((x: { id: string }) => x.id)).toEqual([stored.id]);
    expect((await api(v, 'POST', `/files/${stored.id}/link`)).statusCode).toBe(200);
    expect((await upload(v, 'x.txt', Buffer.from('x'))).statusCode).toBe(403);
    expect((await api(v, 'DELETE', `/files/${stored.id}`)).statusCode).toBe(403);
  });

  it('a request that is not multipart, or has no file part, is refused and stores nothing', async () => {
    const a = await login('invalid');
    const json = await app.inject({ method: 'POST', url: '/api/files', headers: { authorization: `Bearer ${a.token}`, 'content-type': 'application/json' }, payload: '{"name":"x"}' });
    expect([json.statusCode, codeOf(json)]).toEqual([400, 'FILE_UPLOAD_INVALID']);
    const boundary = 'only-a-field';
    const fieldOnly = await app.inject({
      method: 'POST',
      url: '/api/files',
      headers: { authorization: `Bearer ${a.token}`, 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: `--${boundary}\r\nContent-Disposition: form-data; name="note"\r\n\r\nhello\r\n--${boundary}--\r\n`,
    });
    expect([fieldOnly.statusCode, codeOf(fieldOnly)]).toEqual([400, 'FILE_UPLOAD_INVALID']);
    expect(await prisma.agentFile.count({ where: { userId: a.id } })).toBe(0);
  });

  it('the size cap is enforced while the body streams: FILE_TOO_LARGE, nothing kept; a declared length over the cap is refused before it is read', async () => {
    const a = await login('cap');
    settings = { maxFileMb: 1 };
    // Chunked, no declared length: the store refuses it the moment it passes the cap.
    let sent = 0;
    const endless = Readable.from(
      (async function* () {
        for (let i = 0; i < 64; i++) {
          sent += 64 * 1024;
          yield Buffer.alloc(64 * 1024, 0x61);
        }
      })(),
    );
    const streamed = await upload(a, 'big.bin', endless);
    expect([streamed.statusCode, codeOf(streamed)]).toEqual([413, 'FILE_TOO_LARGE']);
    expect(streamed.headers.connection).toBe('close');
    expect(sent).toBeGreaterThan(MB);
    const rows = await prisma.agentFile.findMany({ where: { userId: a.id } });
    expect(rows.map((r) => [r.state, r.failureCode, r.storageKey])).toEqual([['failed', 'FILE_TOO_LARGE', null]]);
    expect(stored().filter((k) => k.includes(a.id))).toEqual([]);
    // Declared: refused from the header, and no row is made at all.
    const declared = await upload(a, 'big2.bin', Buffer.alloc(3 * MB, 0x62));
    expect([declared.statusCode, codeOf(declared)]).toEqual([413, 'FILE_TOO_LARGE']);
    expect(await prisma.agentFile.count({ where: { userId: a.id } })).toBe(1);
    // Exactly at the cap: stored.
    const exact = await upload(a, 'exact.bin', Buffer.alloc(MB, 0x63));
    expect([exact.statusCode, exact.json().data.size]).toEqual([201, MB]);
  });

  it('the quota: QUOTA_EXCEEDED with no room left, and usage says how much is used and what the limits are', async () => {
    const a = await login('quota');
    settings = { ownerQuotaMb: 1, keepHours: 48 };
    expect((await upload(a, 'one.bin', Buffer.alloc(700 * 1024, 1))).statusCode).toBe(201);
    const second = await upload(a, 'two.bin', Buffer.alloc(700 * 1024, 2));
    expect([second.statusCode, codeOf(second)]).toEqual([409, 'QUOTA_EXCEEDED']);
    expect((await api(a, 'GET', '/files/usage')).json().data).toEqual({ enabled: true, files: 1, bytes: 700 * 1024, quotaUsedBytes: 700 * 1024, quotaBytes: MB, maxFileBytes: 500 * MB, keepHours: 48 });
    expect(stored().filter((k) => k.includes(a.id))).toHaveLength(1);
  });

  it('a link is a same-origin path that needs no session, lasts 15 minutes and serves the bytes as an attachment that no browser renders', async () => {
    const a = await login('link');
    const html = Buffer.from('<!doctype html><html><body><script>document.title = document.cookie</script></body></html>');
    const f = await uploaded(a, 'page "één".html', html);
    const before = Date.now();
    const link = await linkOf(a, f.id);
    expect(link.url).toMatch(/^\/api\/files\/content\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(FILE_LINK_TTL_S).toBe(900);
    expect(Date.parse(link.expiresAt) - before).toBeGreaterThan(899_000);
    expect(Date.parse(link.expiresAt) - Date.now()).toBeLessThanOrEqual(900_000);
    // The link names the file by its token only: there is no id in it to change.
    expect(link.url).not.toContain(f.id);

    const res = await app.inject({ method: 'GET', url: link.url });
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.equals(html)).toBe(true);
    expect(res.headers['content-type']).toBe('application/octet-stream');
    expect(String(res.headers['content-disposition'])).toMatch(/^attachment; filename="/);
    expect(String(res.headers['content-disposition'])).not.toMatch(/inline/);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toBe("sandbox; default-src 'none'");
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['accept-ranges']).toBe('bytes');
    expect(Number(res.headers['content-length'])).toBe(html.length);

    // The token: valid just under 15 minutes from now, not after.
    const token = link.url.split('/').pop()!;
    expect(verifyToken(FILE_LINK_KIND, token, Date.now() + 14 * 60_000)).toMatchObject({ f: f.id, u: a.id });
    expect(verifyToken(FILE_LINK_KIND, token, Date.now() + 15 * 60_000 + 1000)).toBeNull();
    const old = signToken(FILE_LINK_KIND, { f: f.id, u: a.id }, FILE_LINK_TTL_S, Date.now() - 16 * 60_000);
    const expired = await app.inject({ method: 'GET', url: `/api/files/content/${old}` });
    expect([expired.statusCode, codeOf(expired)]).toEqual([404, 'FILE_LINK_INVALID']);
  });

  it("a link cannot be turned into another file's: changed claims, another owner's file, a token made for something else and garbage are all refused", async () => {
    const a = await login('tamper-a');
    const b = await login('tamper-b');
    const mine = await uploaded(a, 'mine.txt', Buffer.from('mine'));
    const theirs = await uploaded(b, 'theirs.txt', Buffer.from('theirs, private'));
    const token = (await linkOf(a, mine.id)).url.split('/').pop()!;
    const [body, sig] = token.split('.') as [string, string];
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Record<string, unknown>;
    const reencode = (c: Record<string, unknown>) => `${Buffer.from(JSON.stringify(c)).toString('base64url')}.${sig}`;
    const attempts: Record<string, string> = {
      'the file id changed': reencode({ ...claims, f: theirs.id }),
      'the owner changed': reencode({ ...claims, f: theirs.id, u: b.id }),
      'the expiry extended': reencode({ ...claims, exp: Number(claims.exp) + 86_400 }),
      'a recording link': signToken('run-recording', { f: mine.id, u: a.id }, 900),
      'no signature': body,
      garbage: 'abc.def',
    };
    for (const [what, t] of Object.entries(attempts)) {
      const res = await app.inject({ method: 'GET', url: `/api/files/content/${t}` });
      expect([what, res.statusCode, codeOf(res)]).toEqual([what, 404, 'FILE_LINK_INVALID']);
      expect(res.body).not.toContain('private');
    }
    // A well-signed token that names another owner's file with this owner's id opens nothing.
    const crossed = signToken(FILE_LINK_KIND, { f: theirs.id, u: a.id }, 900);
    const res = await app.inject({ method: 'GET', url: `/api/files/content/${crossed}` });
    expect([res.statusCode, codeOf(res)]).toEqual([404, 'FILE_NOT_FOUND']);
  });

  it('range requests: 206 with the bytes asked for, a suffix range, an open range, and 416 for one that cannot be satisfied', async () => {
    const a = await login('range');
    const bytes = Buffer.from(Array.from({ length: 300_000 }, (_, i) => i % 251));
    const f = await uploaded(a, 'data.bin', bytes);
    const url = (await linkOf(a, f.id)).url;
    const get = (range: string) => app.inject({ method: 'GET', url, headers: { range } });
    const part = await get('bytes=100000-199999');
    expect([part.statusCode, part.headers['content-range'], Number(part.headers['content-length'])]).toEqual([206, 'bytes 100000-199999/300000', 100_000]);
    expect(part.rawPayload.equals(bytes.subarray(100_000, 200_000))).toBe(true);
    expect(String(part.headers['content-disposition'])).toMatch(/^attachment/);
    const suffix = await get('bytes=-10');
    expect([suffix.statusCode, suffix.headers['content-range']]).toEqual([206, 'bytes 299990-299999/300000']);
    expect(suffix.rawPayload.equals(bytes.subarray(299_990))).toBe(true);
    const open = await get('bytes=299000-');
    expect([open.statusCode, open.rawPayload.equals(bytes.subarray(299_000))]).toEqual([206, true]);
    const first = await get('bytes=0-0');
    expect([first.statusCode, first.rawPayload.length, first.rawPayload[0]]).toEqual([206, 1, 0]);
    const bad = await get('bytes=300000-');
    expect([bad.statusCode, bad.headers['content-range']]).toEqual([416, 'bytes */300000']);
  });

  it('a file that storage cannot open is an ordinary JSON error, never an attachment, and says nothing of the provider', async () => {
    const a = await login('storage');
    const f = await uploaded(a, 'there.txt', Buffer.from('there'));
    const link = await linkOf(a, f.id);
    const internals = files as unknown as Internals;
    internals.objects = { ...disk, get: async () => Promise.reject(new Error('AccessDenied: key AKIAPROVIDERSECRET0001 may not read s3://private-bucket')) };
    try {
      const res = await app.inject({ method: 'GET', url: link.url });
      expect([res.statusCode, codeOf(res)]).toEqual([503, 'STORAGE_UNAVAILABLE']);
      expect(String(res.headers['content-type'])).toMatch(/^application\/json/);
      expect(res.headers['content-disposition']).toBeUndefined();
      expect(res.body).not.toMatch(/AKIA|s3:|AccessDenied|there\.txt/);
    } finally {
      internals.objects = disk;
    }
  });

  it('an expired file answers FILE_EXPIRED on every route, is not listed, and its old link opens nothing', async () => {
    const a = await login('expired');
    const f = await uploaded(a, 'old.txt', Buffer.from('old'));
    const link = await linkOf(a, f.id);
    await prisma.agentFile.update({ where: { id: f.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    for (const [method, url] of [['GET', `/files/${f.id}`], ['GET', `/files/${f.handle}`], ['POST', `/files/${f.id}/link`], ['DELETE', `/files/${f.id}`]] as const) {
      const res = await api(a, method, url);
      expect([method, url, res.statusCode, codeOf(res)]).toEqual([method, url, 410, 'FILE_EXPIRED']);
    }
    // The link's token is still inside its 15 minutes; the file is not.
    const content = await app.inject({ method: 'GET', url: link.url });
    expect([content.statusCode, codeOf(content)]).toEqual([410, 'FILE_EXPIRED']);
    expect(content.body).not.toContain('old.txt');
    expect((await api(a, 'GET', '/files')).json().data.items).toEqual([]);
    expect((await api(a, 'GET', '/files/usage')).json().data).toMatchObject({ files: 0, bytes: 0 });
  });

  it('delete removes the file and its bytes now; afterwards it is a 404 everywhere, its link included', async () => {
    const a = await login('delete');
    const f = await uploaded(a, 'gone.txt', Buffer.from('gone'));
    const link = await linkOf(a, f.id);
    const key = (await prisma.agentFile.findUniqueOrThrow({ where: { id: f.id } })).storageKey!;
    expect(stored()).toContain(key);
    const del = await api(a, 'DELETE', `/files/${f.handle}`);
    expect([del.statusCode, del.body]).toEqual([204, '']);
    expect(stored()).not.toContain(key);
    for (const [method, url] of [['GET', `/files/${f.id}`], ['POST', `/files/${f.id}/link`], ['DELETE', `/files/${f.id}`]] as const) {
      const res = await api(a, method, url);
      expect([method, res.statusCode, codeOf(res)]).toEqual([method, 404, 'FILE_NOT_FOUND']);
    }
    const content = await app.inject({ method: 'GET', url: link.url });
    expect([content.statusCode, codeOf(content)]).toEqual([404, 'FILE_NOT_FOUND']);
    expect(await prisma.auditEvent.count({ where: { actorUserId: a.id, action: 'agent_file.deleted', targetId: f.id } })).toBe(1);
  });

  it('with agent files switched off every route answers FILES_OFF, and usage says so without an error', async () => {
    const a = await login('off');
    const f = await uploaded(a, 'kept.txt', Buffer.from('kept'));
    const link = await linkOf(a, f.id);
    settings = { enabled: false };
    for (const [method, url] of [['GET', '/files'], ['GET', `/files/${f.id}`], ['POST', `/files/${f.id}/link`], ['DELETE', `/files/${f.id}`]] as const) {
      const res = await api(a, method, url);
      expect([method, url, res.statusCode, codeOf(res)]).toEqual([method, url, 409, 'FILES_OFF']);
    }
    const up = await upload(a, 'no.txt', Buffer.from('no'));
    expect([up.statusCode, codeOf(up)]).toEqual([409, 'FILES_OFF']);
    const content = await app.inject({ method: 'GET', url: link.url });
    expect([content.statusCode, codeOf(content)]).toEqual([409, 'FILES_OFF']);
    expect((await api(a, 'GET', '/files/usage')).json().data).toMatchObject({ enabled: false, files: 0, bytes: 0, keepHours: 24 });
    expect(await prisma.agentFile.count({ where: { userId: a.id } })).toBe(1);
  });

  it('the list: newest first, stored files only, filtered by run and by source, in pages', async () => {
    const a = await login('list');
    const runA = randomUUID();
    const runB = randomUUID();
    const owner = { userId: a.id };
    const put = (input: Parameters<AgentFilesService['put']>[1]) => files.put(owner, input, Readable.from([Buffer.from(`content of ${input.name}`)]));
    const d1 = await put({ source: 'download', name: 'invoice-1.pdf', runId: runA, origin: 'https://billing.shop.example.co.uk/invoices/1' });
    const d2 = await put({ source: 'download', name: 'invoice-2.pdf', runId: runA, origin: 'shop.example.co.uk' });
    const m1 = await put({ source: 'mail', name: 'attachment.txt', runId: runB });
    const own = await uploaded(a, 'given.txt', Buffer.from('given'));
    // Never listed: a file still being written, a failed one, a deleted one, and a benchmark trial's.
    await files.create(owner, { source: 'download', name: 'pending.bin' });
    const gone = await put({ source: 'web', name: 'gone.txt' });
    await files.remove(owner, gone.id);
    await files.put({ userId: a.id, trialId: randomUUID() }, { source: 'benchmark', name: 'trial.txt' }, Readable.from([Buffer.from('trial')]));

    const all = (await api(a, 'GET', '/files')).json().data;
    expect(all.items.map((x: { id: string }) => x.id)).toEqual([own.id, m1.id, d2.id, d1.id]);
    expect(all.nextCursor).toBeNull();
    expect(all.items[3]).toMatchObject({ source: 'download', runId: runA, originDomain: 'example.co.uk', name: 'invoice-1.pdf', state: 'ready' });
    const ids = async (query: string) => ((await api(a, 'GET', `/files?${query}`)).json().data.items as Array<{ id: string }>).map((x) => x.id);
    expect(await ids(`runId=${runA}`)).toEqual([d2.id, d1.id]);
    expect(await ids('source=mail')).toEqual([m1.id]);
    expect(await ids(`runId=${runB}&source=download`)).toEqual([]);
    // Pages of two.
    const p1 = (await api(a, 'GET', '/files?limit=2')).json().data;
    expect([p1.items.map((x: { id: string }) => x.id), p1.nextCursor]).toEqual([[own.id, m1.id], m1.id]);
    const p2 = (await api(a, 'GET', `/files?limit=2&cursor=${p1.nextCursor}`)).json().data;
    expect([p2.items.map((x: { id: string }) => x.id), p2.nextCursor]).toEqual([[d2.id, d1.id], null]);
    // Invalid filters are a 400, never a guess.
    for (const q of ['runId=nope', 'source=secret', 'limit=0', 'limit=201', 'cursor=x']) expect([q, (await api(a, 'GET', `/files?${q}`)).statusCode]).toEqual([q, 400]);
    expect((await api(a, 'GET', '/files/usage')).json().data).toMatchObject({ enabled: true, files: 4 });
  });

  it('the name in Content-Disposition can never break out of the header or become a path', () => {
    const d = attachmentDisposition('a"b\\c\r\nSet-Cookie: x=1; ünï.pdf');
    expect(d).not.toMatch(/[\r\n]/);
    expect(d.startsWith('attachment; filename="a_b_c__Set-Cookie: x=1; _n_.pdf"; filename*=UTF-8\'\'')).toBe(true);
    expect(d.split("UTF-8''")[1]).toMatch(/^[A-Za-z0-9%._~!$&+:;=@-]+$/);
  });

  it('sliceStream passes exactly the bytes asked for, whatever the chunking', async () => {
    const bytes = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 256));
    for (const [start, end, chunk] of [[0, 999, 7], [0, 0, 1000], [10, 19, 3], [990, 999, 64], [500, 500, 1]] as const) {
      const chunks: Buffer[] = [];
      for (let i = 0; i < bytes.length; i += chunk) chunks.push(bytes.subarray(i, i + chunk));
      const out: Buffer[] = [];
      for await (const c of Readable.from(chunks).pipe(sliceStream(start, end))) out.push(c as Buffer);
      expect([start, end, chunk, Buffer.concat(out).equals(bytes.subarray(start, end + 1))]).toEqual([start, end, chunk, true]);
    }
  });

  it('the token of a link stays out of the request log', () => {
    expect(redactedFileContentUrl('/api/files/content/abc.def')).toBe('/api/files/content/redacted');
    expect(redactedFileContentUrl('/api/files/content/abc.def?x=1')).toBe('/api/files/content/redacted');
    for (const url of ['/api/files', '/api/files/usage', '/api/files/0b0e7a5e-0000-4000-8000-000000000000/link', undefined]) expect(redactedFileContentUrl(url)).toBe(url);
  });
});
