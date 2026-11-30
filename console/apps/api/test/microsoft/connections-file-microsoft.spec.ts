// OneDrive behind the connection file port (E57.19, #1153): the conformance kit, then what is Microsoft's own: the pre-authenticated
// download address is followed without the bearer token and never returned, nothing is exported, and a missing file is NOT_FOUND.
// No real Microsoft account is used: the adapter runs against the in-process fake Graph (`connections/microsoft/testing/fake-graph.ts`).
import { CapabilityError } from '../../src/connections/capabilities';
import type { Capability } from '../../src/connections/connections.constants';
import { connectionFileCode } from '../../src/connections/files/connection-file-port';
import { FAKE_HOSTS } from '../../src/connections/microsoft/testing/fake-graph';
import { drain, patternSha256, patternSource, runConnectionFileConformance, type FileConformanceWorld } from '../support/connection-file-conformance';
import { ALL_CAPS, createHarness } from './harness';

function build(opts: { maxGetBytes?: number; docsRead?: boolean; paused?: boolean; kind?: 'work' | 'personal' } = {}) {
  const h = createHarness({ limits: opts.maxGetBytes ? { fileGetBytes: opts.maxGetBytes } : undefined });
  const account = h.addAccount({ email: 'person-a@example.test', kind: opts.kind ?? 'work' });
  const caps: Capability[] = opts.docsRead === false ? ['mail_read'] : ALL_CAPS;
  const conn = h.connect(account, caps);
  if (opts.paused) h.connections.get(conn.id)!.status = 'paused';
  return { h, account, conn, port: (signal?: AbortSignal) => h.hub.files(conn.ctx(signal)) };
}

runConnectionFileConformance({
  name: 'Microsoft OneDrive',
  world: (opts): FileConformanceWorld => {
    const w = build(opts);
    return {
      port: w.port,
      seed: (f) => ({ id: w.account.addFile({ name: f.name, mimeType: f.contentType ?? 'application/octet-stream', body: f.open, declaredSize: f.declaredSize }).id }),
      secrets: () => w.h.tokens(),
      failContent: (text) => w.h.fake.answer((r) => r.host === FAKE_HOSTS.download, () => new Response(JSON.stringify({ error: { code: 'accessDenied', message: text } }), { status: 403, headers: { 'content-type': 'application/json' } })),
      requests: () => w.h.fake.calls().length,
      metrics: () => w.h.telemetry,
    };
  },
});

const failure = async (p: Promise<unknown>): Promise<CapabilityError> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof CapabilityError) return e;
    throw e;
  }
  throw new Error('expected a CapabilityError');
};

describe('Microsoft OneDrive files', () => {
  for (const kind of ['work', 'personal'] as const) {
    it(`reads a file's bytes through /content for a ${kind} account, following the download address without the token`, async () => {
      const w = build({ kind });
      const item = w.account.addFile({ name: 'statement.pdf', mimeType: 'application/pdf', bytes: Buffer.from('%PDF-1.7 the statement') });
      const file = await w.port().getFile({ id: item.id });
      expect({ name: file.name, contentType: file.contentType, size: file.size }).toEqual({ name: 'statement.pdf', contentType: 'application/pdf', size: 22 });
      const chunks: Buffer[] = [];
      for await (const c of file.stream) chunks.push(c as Buffer);
      expect(Buffer.concat(chunks).toString()).toBe('%PDF-1.7 the statement');
      const calls = w.h.fake.calls();
      const content = calls.find((r) => r.path === `/me/drive/items/${item.id}/content`)!;
      expect(content.headers.authorization).toMatch(/^Bearer /);
      const download = calls.find((r) => r.host === FAKE_HOSTS.download)!;
      expect(download.headers.authorization).toBeUndefined();
      // The pre-authenticated address is in nothing the port returned.
      expect(JSON.stringify({ name: file.name, contentType: file.contentType, size: file.size })).not.toContain(FAKE_HOSTS.download);
    });
  }

  it('refuses a download address that is not https', async () => {
    const w = build();
    const item = w.account.addFile({ name: 'a.bin', bytes: Buffer.from('abc') });
    w.h.fake.answer((r) => r.path.endsWith('/content'), () => new Response(null, { status: 302, headers: { location: 'http://plain.example.test/a.bin' } }));
    const e = await failure(w.port().getFile({ id: item.id }));
    expect({ code: e.code, reason: e.details.reason }).toEqual({ code: 'PROVIDER_ERROR', reason: 'BAD_RESPONSE' });
    expect(w.h.fake.calls().some((r) => r.host === 'plain.example.test')).toBe(false);
  });

  it('a missing file is NOT_FOUND and a folder is NOT_A_FILE', async () => {
    const w = build();
    expect(connectionFileCode(await failure(w.port().getFile({ id: 'ITEM-none' })))).toBe('NOT_FOUND');
    const folder = w.account.addFile({ name: 'Receipts', folder: true });
    expect(connectionFileCode(await failure(w.port().getFile({ id: folder.id })))).toBe('NOT_A_FILE');
  });

  it('exports nothing: export_as is accepted only for a file that already has that extension', async () => {
    const w = build();
    const docx = w.account.addFile({ name: 'Plan.docx', bytes: Buffer.from('docx-bytes') });
    const before = w.h.fake.calls().length;
    expect(connectionFileCode(await failure(w.port().getFile({ id: docx.id }, { exportAs: 'pdf' })))).toBe('EXPORT_NOT_AVAILABLE');
    // Only the file's details were read: no content request.
    expect(w.h.fake.calls().slice(before).some((r) => r.path.endsWith('/content'))).toBe(false);
    const same = await w.port().getFile({ id: docx.id }, { exportAs: 'docx' });
    expect(same.name).toBe('Plan.docx');
    await drain(same.stream);
  });

  it('refreshes the token once on a 401 and retries a throttled content request before the first byte', async () => {
    const w = build();
    const item = w.account.addFile({ name: 'a.bin', bytes: Buffer.from('abc') });
    await w.port().getFile({ id: item.id }).then((f) => drain(f.stream));
    w.h.fake.expireAllTokens();
    w.h.fake.fail((r) => r.host === FAKE_HOSTS.download, 503, 'serviceNotAvailable');
    const file = await w.port().getFile({ id: item.id });
    expect((await drain(file.stream)).bytes).toBe(3);
    expect(w.h.tokens().length).toBeGreaterThan(1);
    expect(w.h.sleeps.length).toBeGreaterThan(0);
  });

  it("a second connection never reads the first one's file", async () => {
    const w = build();
    const other = w.h.addAccount({ email: 'person-b@example.test' });
    const theirs = other.addFile({ name: 'theirs.pdf', bytes: Buffer.from('theirs') });
    expect(connectionFileCode(await failure(w.port().getFile({ id: theirs.id })))).toBe('NOT_FOUND');
  });

  it("the sha256 of a 5 MB file is the provider's", async () => {
    const w = build();
    const size = 5 * 1024 * 1024 + 17;
    const src = patternSource(size);
    const item = w.account.addFile({ name: 'five.bin', body: src.open, declaredSize: size });
    expect((await drain((await w.port().getFile({ id: item.id })).stream)).sha256).toBe(patternSha256(size));
  });
});
