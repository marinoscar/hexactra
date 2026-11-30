// Google Drive behind the connection file port (E57.19, #1153): the conformance kit, then what is Google's own: `alt=media` for a
// binary file, an export for a native document (PDF unless asked otherwise), the narrow `drive.file` permission
// (`NOT_SHARED_WITH_APP`), and the token, backoff and error rules of the Google HTTP layer on a streamed request.
// No real Google account is used: the adapter runs against the in-process fake (`connections/google/testing/fake-google.ts`).
import type { AppMetricsService } from '@marinoscar/platform-api/host';

import { CapabilityError } from '../src/connections/capabilities';
import { CapabilityHub } from '../src/connections/capability-hub';
import { CapabilityProviderRegistry } from '../src/connections/capability-provider.registry';
import { CAPABILITIES, type Capability } from '../src/connections/connections.constants';
import { connectionFileCode } from '../src/connections/files/connection-file-port';
import { GoogleCapabilityProvider } from '../src/connections/google/google.provider';
import { GOOGLE_UPLOAD_PART_BYTES } from '../src/connections/google/google-files';
import { GoogleHttp, type TokenSource } from '../src/connections/google/google-http';
import { FakeGoogle, type FakeGoogleAccount } from '../src/connections/google/testing';
import { InMemoryConnections } from '../src/connections/testing';
import { drain, patternSha256, patternSource, runConnectionFileConformance, type FileConformanceWorld } from './support/connection-file-conformance';

function build(opts: { maxGetBytes?: number; maxPutBytes?: number; docsRead?: boolean; docsWrite?: boolean; paused?: boolean; maxTries?: number } = {}) {
  const fake = new FakeGoogle();
  const account: FakeGoogleAccount = fake.addAccount();
  const connections = new InMemoryConnections();
  const metricCalls: unknown[] = [];
  const sleeps: number[] = [];
  const refreshes: string[] = [];
  const metrics = { add: (...a: unknown[]) => void metricCalls.push(a), record: (...a: unknown[]) => void metricCalls.push(a) } as unknown as AppMetricsService;
  const tokens: TokenSource = {
    getAccessToken: async (connectionId, _userId, o) => {
      if (o?.forceRefresh) {
        refreshes.push(connectionId);
        account.accessToken = `fake-access-refreshed-${refreshes.length}`;
      }
      return account.accessToken;
    },
  };
  const http = new GoogleHttp(fake, metrics, { sleep: async (ms) => void sleeps.push(ms), random: () => 0.5, maxTries: opts.maxTries });
  const registry = new CapabilityProviderRegistry();
  registry.register(new GoogleCapabilityProvider(http, tokens));
  const hub = new CapabilityHub({ lookup: connections.lookup, providers: registry, limits: { ...(opts.maxGetBytes ? { fileGetBytes: opts.maxGetBytes } : {}), ...(opts.maxPutBytes ? { fileUploadBytes: opts.maxPutBytes } : {}) } });
  const capabilities: Capability[] = opts.docsRead === false ? ['mail_read'] : opts.docsWrite === false ? CAPABILITIES.filter((c) => c !== 'docs_write') : [...CAPABILITIES];
  const row = connections.add({ capabilities, status: opts.paused ? 'paused' : 'active' });
  const ctx = (signal?: AbortSignal) => ({ connectionId: row.id, userId: row.userId, signal });
  return { fake, account, hub, ctx, sleeps, refreshes, metricCalls, port: (signal?: AbortSignal) => hub.files(ctx(signal)) };
}

runConnectionFileConformance({
  name: 'Google Drive',
  world: (opts): FileConformanceWorld => {
    const w = build(opts);
    const seen = new Set<string>([w.account.accessToken]);
    return {
      port: w.port,
      seed: (f) => ({ id: w.account.addFile({ name: f.name, mimeType: f.contentType, body: f.open, size: f.declaredSize }) }),
      secrets: () => [...seen, w.account.accessToken, w.account.refreshToken],
      failContent: (text) => w.fake.failNextMedia({ status: 403, body: { error: { code: 403, message: text, status: 'PERMISSION_DENIED', errors: [{ reason: 'forbidden', message: text }] } } }),
      requests: () => w.fake.requests.length,
      metrics: () => w.metricCalls,
      ...googlePutHooks(w),
    };
  },
  partBytes: GOOGLE_UPLOAD_PART_BYTES,
});

/** The kit's putFile hooks over the fake Drive's resumable sessions (E57.20). */
function googlePutHooks(w: ReturnType<typeof build>): Partial<FileConformanceWorld> {
  const UPLOAD = /^PUT www\.googleapis\.com\/upload\/drive\/v3\/files$/;
  return {
    stored: (id) => {
      const f = w.account.files.find((x) => x.id === id);
      const d = w.account.uploadDigests.get(id);
      return f && d ? { name: f.name, size: d.size, sha256: d.sha256, folderId: f.parents[0] ?? null } : null;
    },
    created: () => w.account.uploadDigests.size,
    openUploads: () => w.account.uploadSessions.size,
    cancelledUploads: () => w.account.uploadsCancelled,
    failPart: (when) => (when === 'before' ? w.fake.failNext(UPLOAD, { status: 503, body: { error: { code: 503, message: 'backend error', errors: [{ reason: 'backendError' }] } } }) : w.fake.loseAnswer(UPLOAD)),
    parts: () => w.fake.requests.filter((r) => r.method === 'PUT' && r.path === '/upload/drive/v3/files' && r.size !== undefined && !/^bytes \*/.test(r.headers['content-range'] ?? '')).map((r) => r.size!),
    folder: () => {
      const id = `folder-${w.account.files.length}-0123456789`;
      w.account.files.push({ id, name: 'Receipts', mimeType: 'application/vnd.google-apps.folder', parents: [], modifiedTime: new Date().toISOString(), visible: true });
      return id;
    },
  };
}

const failure = async (p: Promise<unknown>): Promise<CapabilityError> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof CapabilityError) return e;
    throw e;
  }
  throw new Error('expected a CapabilityError');
};
const text = async (p: Promise<{ stream: AsyncIterable<Buffer> }>): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const c of (await p).stream) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
};

describe('Google Drive files', () => {
  it('reads a binary file with alt=media, with the token only in the Authorization header', async () => {
    const w = build();
    const id = w.account.addFile({ name: 'statement.pdf', mimeType: 'application/pdf', bytes: Buffer.from('%PDF-1.7 the statement') });
    const file = await w.port().getFile({ id });
    expect({ name: file.name, contentType: file.contentType, size: file.size }).toEqual({ name: 'statement.pdf', contentType: 'application/pdf', size: 22 });
    expect(await text(Promise.resolve(file))).toBe('%PDF-1.7 the statement');
    const media = w.fake.requests.at(-1)!;
    expect({ method: media.method, host: media.host, path: media.path, alt: media.query.alt }).toEqual({ method: 'GET', host: 'www.googleapis.com', path: `/drive/v3/files/${id}`, alt: ['media'] });
    expect(media.bearer).toBe(w.account.accessToken);
    for (const r of w.fake.requests) expect(JSON.stringify({ path: r.path, query: r.query })).not.toContain(w.account.accessToken);
  });

  it('takes a link the owner pasted as the file id', async () => {
    const w = build();
    const id = w.account.addFile({ name: 'a.txt', mimeType: 'text/plain', bytes: Buffer.from('hello'), id: 'abcDEF_123-456789' });
    expect(await text(w.port().getFile({ id: `https://drive.google.com/file/d/${id}/view` }))).toBe('hello');
  });

  it('exports a native Google Doc as PDF by default, and as docx when asked', async () => {
    const w = build();
    const id = w.account.addDoc('Trip plan', 'Day one: the museum.');
    const pdf = await w.port().getFile({ id });
    expect({ name: pdf.name, contentType: pdf.contentType, size: pdf.size }).toEqual({ name: 'Trip plan.pdf', contentType: 'application/pdf', size: undefined });
    expect(await text(Promise.resolve(pdf))).toBe('EXPORT(application/pdf)\nDay one: the museum.');
    const exportCall = w.fake.requests.at(-1)!;
    expect({ path: exportCall.path, mimeType: exportCall.query.mimeType }).toEqual({ path: `/drive/v3/files/${id}/export`, mimeType: ['application/pdf'] });

    const docx = await w.port().getFile({ id }, { exportAs: 'docx' });
    expect({ name: docx.name, contentType: docx.contentType }).toEqual({ name: 'Trip plan.docx', contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
    expect(await text(Promise.resolve(docx))).toContain('EXPORT(application/vnd.openxmlformats-officedocument.wordprocessingml.document)');
  });

  it('exports a spreadsheet as PDF, xlsx or csv, and refuses a format the kind does not have', async () => {
    const w = build();
    const sheet = w.account.addSheet('Budget', ['Item', 'Cost']);
    expect((await w.port().getFile({ id: sheet })).name).toBe('Budget.pdf');
    for (const format of ['xlsx', 'csv'] as const) {
      const f = await w.port().getFile({ id: sheet }, { exportAs: format });
      expect(f.name).toBe(`Budget.${format}`);
      await drain(f.stream);
    }
    const before = w.fake.requestsTo(/export$/).length;
    expect(connectionFileCode(await failure(w.port().getFile({ id: sheet }, { exportAs: 'docx' })))).toBe('EXPORT_NOT_AVAILABLE');
    const doc = w.account.addDoc('Notes', 'x');
    expect(connectionFileCode(await failure(w.port().getFile({ id: doc }, { exportAs: 'xlsx' })))).toBe('EXPORT_NOT_AVAILABLE');
    expect(w.fake.requestsTo(/export$/).length).toBe(before);
  });

  it('a binary file is not converted: export_as is refused unless the file already is that format', async () => {
    const w = build();
    const pdf = w.account.addFile({ name: 'scan.pdf', mimeType: 'application/pdf', bytes: Buffer.from('%PDF') });
    expect(connectionFileCode(await failure(w.port().getFile({ id: pdf }, { exportAs: 'docx' })))).toBe('EXPORT_NOT_AVAILABLE');
    expect(await text(w.port().getFile({ id: pdf }, { exportAs: 'pdf' }))).toBe('%PDF');
  });

  it('a document larger than Google exports is TOO_LARGE, with no provider text', async () => {
    const w = build();
    const id = w.account.addDoc('Huge', 'x');
    w.account.files.find((f) => f.id === id)!.exportTooLarge = true;
    const e = await failure(w.port().getFile({ id }));
    expect(e.code).toBe('TOO_LARGE');
    expect(e.details.reason).toBe('EXPORT_LIMIT');
    expect(JSON.stringify(e.toJSON())).not.toContain('Huge');
  });

  it('NOT_SHARED_WITH_APP for a file outside drive.file: one the owner did not pick, and one that does not exist', async () => {
    const w = build();
    const hidden = w.account.addFile({ name: 'tax-return-2025.pdf', mimeType: 'application/pdf', bytes: Buffer.from('%PDF'), visible: false });
    const e = await failure(w.port().getFile({ id: hidden }));
    expect(connectionFileCode(e)).toBe('NOT_SHARED_WITH_APP');
    expect(e.code).toBe('NOT_FOUND');
    expect(JSON.stringify(e.toJSON())).not.toContain('tax-return');
    // Not one byte of it was asked for.
    expect(w.fake.requests.filter((r) => r.query.alt?.[0] === 'media')).toHaveLength(0);
    expect(connectionFileCode(await failure(w.port().getFile({ id: 'does-not-exist-0000' })))).toBe('NOT_SHARED_WITH_APP');
    // Google's "the app is not authorized to this file" (a file reached by id through another API) is the same answer.
    w.fake.failNext(/GET www\.googleapis\.com\/drive\/v3\/files\//, { status: 403, body: { error: { code: 403, message: 'The user has not granted the app access to the file tax-return-2025.pdf', errors: [{ reason: 'appNotAuthorizedToFile' }] } } });
    expect(connectionFileCode(await failure(w.port().getFile({ id: hidden })))).toBe('NOT_SHARED_WITH_APP');
    // Once the owner picks it, it is read.
    w.account.pick(hidden);
    expect(await text(w.port().getFile({ id: hidden }))).toBe('%PDF');
  });

  it('a folder is NOT_A_FILE', async () => {
    const w = build();
    w.account.files.push({ id: 'folder-1234567890', name: 'Receipts', mimeType: 'application/vnd.google-apps.folder', parents: [], modifiedTime: new Date().toISOString(), visible: true });
    expect(connectionFileCode(await failure(w.port().getFile({ id: 'folder-1234567890' })))).toBe('NOT_A_FILE');
  });

  it('refreshes the token once on a 401 for the content, and waits out a rate limit before the first byte', async () => {
    const w = build({ maxTries: 4 });
    const id = w.account.addFile({ name: 'a.bin', bytes: Buffer.from('abc') });
    w.fake.failNextMedia({ status: 401, body: { error: { code: 401, message: 'Invalid Credentials' } } });
    w.fake.failNextMedia({ status: 429, headers: { 'retry-after': '2' }, body: { error: { code: 429, errors: [{ reason: 'rateLimitExceeded' }] } } });
    w.fake.failNextMedia({ status: 503, body: {} });
    expect(await text(w.port().getFile({ id }))).toBe('abc');
    expect(w.refreshes).toHaveLength(1);
    expect(w.sleeps[0]).toBe(2000);
    expect(w.sleeps).toHaveLength(2);
  });

  it('gives up with a closed code when the provider keeps failing, and never follows a redirect', async () => {
    const w = build({ maxTries: 2 });
    const id = w.account.addFile({ name: 'a.bin', bytes: Buffer.from('abc') });
    w.fake.failNextMedia({ status: 500, body: { error: { message: 'backend said: a.bin' } } }, 2);
    const e = await failure(w.port().getFile({ id }));
    expect({ code: e.code, status: e.details.status }).toEqual({ code: 'PROVIDER_ERROR', status: 500 });
    w.fake.failNextMedia({ status: 302, headers: { location: 'https://elsewhere.example.test/a.bin' } });
    const redirected = await failure(w.port().getFile({ id }));
    expect(redirected.code).toBe('PROVIDER_ERROR');
    expect(w.fake.requests.some((r) => r.host === 'elsewhere.example.test')).toBe(false);
  });

  it('a second connection never reads the first one\'s file', async () => {
    const w = build();
    const other = w.fake.addAccount({ email: 'person-b@example.test' });
    const theirs = other.addFile({ name: 'theirs.pdf', bytes: Buffer.from('theirs') });
    expect(connectionFileCode(await failure(w.port().getFile({ id: theirs })))).toBe('NOT_SHARED_WITH_APP');
  });

  it('the sha256 of a 5 MB file is the provider\'s', async () => {
    const w = build();
    const size = 5 * 1024 * 1024 + 17;
    const src = patternSource(size);
    const id = w.account.addFile({ name: 'five.bin', body: src.open, size });
    expect((await drain((await w.port().getFile({ id })).stream)).sha256).toBe(patternSha256(size));
  });
});

describe('Google Drive: a stored file into Drive (E57.20)', () => {
  it('opens a resumable session, sends 8 MiB parts with the token, and never returns or records the session address', async () => {
    const w = build();
    const size = 2 * GOOGLE_UPLOAD_PART_BYTES + 5;
    const put = await w.port().putFile({ name: 'scan.pdf', contentType: 'application/pdf', size, stream: patternSource(size).open() });
    const open = w.fake.requests.find((r) => r.method === 'POST' && r.path === '/upload/drive/v3/files')!;
    expect({ type: open.query.uploadType, json: open.json, length: open.headers['x-upload-content-length'] }).toEqual({ type: ['resumable'], json: { name: 'scan.pdf', mimeType: 'application/pdf' }, length: String(size) });
    const parts = w.fake.requests.filter((r) => r.method === 'PUT' && r.size !== undefined);
    expect(parts.map((r) => [r.headers['content-range'], r.bearer === w.account.accessToken])).toEqual([
      [`bytes 0-${GOOGLE_UPLOAD_PART_BYTES - 1}/${size}`, true],
      [`bytes ${GOOGLE_UPLOAD_PART_BYTES}-${2 * GOOGLE_UPLOAD_PART_BYTES - 1}/${size}`, true],
      [`bytes ${2 * GOOGLE_UPLOAD_PART_BYTES}-${size - 1}/${size}`, true],
    ]);
    expect(put).toEqual({ id: expect.any(String), name: 'scan.pdf', webUrl: `https://drive.example.test/${put.id}` });
    expect(JSON.stringify(put)).not.toContain('upload_id');
  });

  it('a folder the owner did not share with the app is NOT_SHARED_WITH_APP, and no session is left', async () => {
    const w = build();
    const e = await failure(w.port().putFile({ name: 'a.pdf', contentType: 'application/pdf', size: 4, stream: patternSource(4).open(), folderId: 'folder-not-picked-0000' }));
    expect(connectionFileCode(e)).toBe('NOT_SHARED_WITH_APP');
    expect(w.account.uploadSessions.size).toBe(0);
  });
});

describe('the guarded stream', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { Readable } = require('node:stream') as typeof import('node:stream');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { guardFileStream, connectionFileCode: codeOf } = require('../src/connections/files/connection-file-port') as typeof import('../src/connections/files/connection-file-port');

  it('fails when the provider sends nothing for the idle time, and closes it', async () => {
    let closed = false;
    const silent = new Readable({ read() {}, destroy: (e: Error | null, cb: (e: Error | null) => void) => ((closed = true), cb(e)) });
    silent.push(Buffer.from('abc'));
    const guarded = guardFileStream(silent, { maxBytes: 100, idleMs: 30 });
    let error: unknown;
    try {
      for await (const _ of guarded) void _;
    } catch (e) {
      error = e;
    }
    expect(codeOf(error)).toBe('INTERRUPTED');
    expect((error as { details: { reason?: string } }).details.reason).toBe('IDLE');
    expect(closed).toBe(true);
  });

  it('does not count a slow consumer as the provider being silent', async () => {
    const src = patternSource(4 * 1024 * 1024);
    const guarded = guardFileStream(src.open(), { maxBytes: 8 * 1024 * 1024, idleMs: 30 });
    let bytes = 0;
    let first = true;
    for await (const chunk of guarded) {
      bytes += (chunk as Buffer).length;
      // The consumer stops reading for longer than the idle time while this side's buffer is full.
      if (first) await new Promise((r) => setTimeout(r, 120));
      first = false;
    }
    expect(bytes).toBe(4 * 1024 * 1024);
  });

  it('reports how it ended, with a closed code and never content', async () => {
    const ended: [number, string | null][] = [];
    await drain(guardFileStream(patternSource(1000).open(), { maxBytes: 2000, onDone: (bytes, code) => void ended.push([bytes, code]) }));
    const over = guardFileStream(patternSource(200_000).open(), { maxBytes: 1000, onDone: (bytes, code) => void ended.push([bytes > 1000 ? 1001 : bytes, code]) });
    await drain(over).catch(() => undefined);
    expect(ended).toEqual([[1000, null], [1001, 'TOO_LARGE']]);
  });
});
