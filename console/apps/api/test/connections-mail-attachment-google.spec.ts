// A Gmail attachment behind the connection file port (E57.21, #1155): the conformance kit, then what is Gmail's own: the attachment's
// details come from its message, its content is the `data` field of `attachments.get` (base64url JSON), decoded as it streams, and the
// most is Gmail's 25 MB. No real Google account is used: the adapter runs against the in-process fake (`connections/google/testing`).
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';

import type { AppMetricsService } from '@marinoscar/platform-api/host';

import { CapabilityError } from '../src/connections/capabilities';
import { CapabilityHub } from '../src/connections/capability-hub';
import { CapabilityProviderRegistry } from '../src/connections/capability-provider.registry';
import { CAPABILITIES, type Capability } from '../src/connections/connections.constants';
import { connectionFileCode } from '../src/connections/files/connection-file-port';
import { jsonBase64Field } from '../src/connections/files/json-base64-field';
import { GMAIL_ATTACHMENT_MAX_BYTES } from '../src/connections/google/gmail-attachments';
import { GoogleCapabilityProvider } from '../src/connections/google/google.provider';
import { GoogleHttp, type TokenSource } from '../src/connections/google/google-http';
import { FakeGoogle, type FakeGoogleAccount } from '../src/connections/google/testing';
import { InMemoryConnections } from '../src/connections/testing';
import { drain, patternSha256, patternSource, runConnectionFileConformance, type FileConformanceWorld } from './support/connection-file-conformance';

const MB = 1024 * 1024;

function build(opts: { maxGetBytes?: number; attachmentMax?: number; docsRead?: boolean; paused?: boolean } = {}) {
  const fake = new FakeGoogle();
  const account: FakeGoogleAccount = fake.addAccount();
  const connections = new InMemoryConnections();
  const metricCalls: unknown[] = [];
  const metrics = { add: (...a: unknown[]) => void metricCalls.push(a), record: (...a: unknown[]) => void metricCalls.push(a) } as unknown as AppMetricsService;
  const tokens: TokenSource = { getAccessToken: async () => account.accessToken };
  const http = new GoogleHttp(fake, metrics, { sleep: async () => undefined, random: () => 0.5 });
  const registry = new CapabilityProviderRegistry();
  registry.register(new GoogleCapabilityProvider(http, tokens));
  const hub = new CapabilityHub({ lookup: connections.lookup, providers: registry, limits: { ...(opts.maxGetBytes ? { fileGetBytes: opts.maxGetBytes } : {}), ...(opts.attachmentMax ? { mailAttachmentBytes: opts.attachmentMax } : {}) } });
  // The kit's "capability switched off" is the one an attachment needs: mail_read.
  const capabilities: Capability[] = opts.docsRead === false ? CAPABILITIES.filter((c) => !c.startsWith('mail_')) : [...CAPABILITIES];
  const row = connections.add({ capabilities, status: opts.paused ? 'paused' : 'active' });
  const ctx = (signal?: AbortSignal) => ({ connectionId: row.id, userId: row.userId, signal });
  let n = 0;
  const seed = (f: { name: string; contentType?: string; declaredSize: number | null; open: () => Readable }) => {
    const id = `att-kit-${++n}`;
    const m = account.addMessage({ subject: `Attachment ${n}`, attachments: [{ id, filename: f.name, mimeType: f.contentType, bytes: Buffer.alloc(0), body: f.open, size: f.declaredSize }] });
    return { id, parent: m.id };
  };
  return { fake, account, hub, seed, metricCalls, port: (signal?: AbortSignal) => hub.attachments(ctx(signal)) };
}

runConnectionFileConformance({
  name: 'Gmail attachments',
  // Gmail carries at most 25 MB; the kit's sizes are reached by raising the port's most (`mailAttachmentBytes`), never the decoding.
  bigBytes: 200 * MB,
  world: (opts): FileConformanceWorld => {
    const w = build({ ...opts, attachmentMax: opts?.maxGetBytes ?? 500 * MB });
    return {
      port: w.port,
      seed: w.seed,
      secrets: () => [w.account.accessToken, w.account.refreshToken],
      failContent: (text) => w.fake.failNextMedia({ status: 403, body: { error: { code: 403, message: text, status: 'PERMISSION_DENIED', errors: [{ reason: 'forbidden', message: text }] } } }),
      requests: () => w.fake.requests.length,
      metrics: () => w.metricCalls,
    };
  },
});

describe('Gmail attachments', () => {
  const failure = async (p: Promise<unknown>): Promise<CapabilityError> => {
    try {
      await p;
    } catch (e) {
      if (e instanceof CapabilityError) return e;
      throw e;
    }
    throw new Error('expected a CapabilityError');
  };

  it('streams a 20 MB attachment with the right sha256, asking attachments.get with the token in the header only', async () => {
    const w = build();
    const size = 20 * MB;
    const ref = w.seed({ name: 'invoice-march.pdf', contentType: 'application/pdf', declaredSize: size, open: patternSource(size).open });
    const file = await w.port().getFile(ref);
    expect({ name: file.name, contentType: file.contentType, size: file.size }).toEqual({ name: 'invoice-march.pdf', contentType: 'application/pdf', size });
    expect(await drain(file.stream)).toEqual({ bytes: size, sha256: patternSha256(size) });
    const content = w.fake.requests.at(-1)!;
    expect({ method: content.method, path: content.path }).toEqual({ method: 'GET', path: `/gmail/v1/users/me/messages/${ref.parent}/attachments/${ref.id}` });
    expect(content.bearer).toBe(w.account.accessToken);
    for (const r of w.fake.requests) expect(JSON.stringify({ path: r.path, query: r.query })).not.toContain(w.account.accessToken);
  });

  it('refuses more than 25 MB before asking for the content, whatever the hub allows', async () => {
    const w = build({ maxGetBytes: 500 * MB });
    expect(w.port().limits().maxGetBytes).toBe(500 * MB);
    const src = patternSource(GMAIL_ATTACHMENT_MAX_BYTES + 1);
    const ref = w.seed({ name: 'big.zip', declaredSize: GMAIL_ATTACHMENT_MAX_BYTES + 1, open: src.open });
    expect(connectionFileCode(await failure(w.port().getFile(ref)))).toBe('TOO_LARGE');
    expect(src.opened).toBe(0);
  });

  it('needs the message: an attachment id alone, another message or an export format is refused', async () => {
    const w = build();
    const ref = w.seed({ name: 'a.txt', declaredSize: 4, open: patternSource(4).open });
    expect(connectionFileCode(await failure(w.port().getFile({ id: ref.id })))).toBe('NOT_FOUND');
    const other = w.account.addMessage({ subject: 'Other' });
    expect(connectionFileCode(await failure(w.port().getFile({ id: ref.id, parent: other.id })))).toBe('NOT_FOUND');
    expect(connectionFileCode(await failure(w.port().getFile(ref, { exportAs: 'pdf' })))).toBe('EXPORT_NOT_AVAILABLE');
    // There is no put: an attachment is sent with a message.
    expect(connectionFileCode(await failure(w.port().putFile({ name: 'x', contentType: 'text/plain', size: 1, stream: Readable.from([Buffer.from('x')]) })))).toBe('NOT_SUPPORTED');
  });
});

describe('jsonBase64Field', () => {
  const decode = async (chunks: string[], field = 'data'): Promise<Buffer> => {
    const out: Buffer[] = [];
    for await (const c of jsonBase64Field(Readable.from(chunks.map((x) => Buffer.from(x, 'latin1'))), field)) out.push(c as Buffer);
    return Buffer.concat(out);
  };
  const bytes = Buffer.from(Array.from({ length: 1000 }, (_, i) => (i * 37) & 0xff));

  it('decodes the field wherever it is and however the document is cut', async () => {
    const doc = `{ "attachmentId": "ANGjdJ_data", "size" : 1000, "data" : "${bytes.toString('base64url')}" }`;
    for (const cut of [1, 3, 7, 64, doc.length]) {
      const chunks: string[] = [];
      for (let i = 0; i < doc.length; i += cut) chunks.push(doc.slice(i, i + cut));
      expect(createHash('sha256').update(await decode(chunks)).digest('hex')).toBe(createHash('sha256').update(bytes).digest('hex'));
    }
    // Standard base64 with padding is read as well.
    expect((await decode([`{"data":"${bytes.toString('base64')}"}`])).equals(bytes)).toBe(true);
    // "data" as a value is not the key.
    expect((await decode([`{"kind":"data","data":"${bytes.toString('base64url')}"}`])).equals(bytes)).toBe(true);
  });

  it('fails a document without the field, or one that ends inside it', async () => {
    await expect(decode(['{"size":3}'])).rejects.toBeInstanceOf(CapabilityError);
    await expect(decode(['{"data":"AAAA'])).rejects.toBeInstanceOf(CapabilityError);
  });
});
