// An Outlook attachment behind the connection file port (E57.21, #1155): the conformance kit, then what is Microsoft's own: only a file
// attachment has bytes, its content is `/attachments/{id}/$value` streamed, and the most is Graph's 150 MB.
// No real Microsoft account is used: the adapter runs against the in-process fake Graph (`connections/microsoft/testing/fake-graph.ts`).
import { Readable } from 'node:stream';

import { CapabilityError } from '../../src/connections/capabilities';
import type { Capability } from '../../src/connections/connections.constants';
import { connectionFileCode } from '../../src/connections/files/connection-file-port';
import { GRAPH_ATTACHMENT_MAX_BYTES } from '../../src/connections/microsoft/microsoft.attachments';
import { drain, patternSha256, patternSource, runConnectionFileConformance, type FileConformanceWorld } from '../support/connection-file-conformance';
import { ALL_CAPS, createHarness } from './harness';

const MB = 1024 * 1024;

function build(opts: { maxGetBytes?: number; attachmentMax?: number; docsRead?: boolean; paused?: boolean; kind?: 'work' | 'personal' } = {}) {
  const h = createHarness({ limits: { ...(opts.maxGetBytes ? { fileGetBytes: opts.maxGetBytes } : {}), ...(opts.attachmentMax ? { mailAttachmentBytes: opts.attachmentMax } : {}) } });
  const account = h.addAccount({ email: 'person-a@example.test', kind: opts.kind ?? 'work' });
  // The kit's "capability switched off" is the one an attachment needs: mail_read.
  const caps: Capability[] = opts.docsRead === false ? ALL_CAPS.filter((c) => !c.startsWith('mail_')) : ALL_CAPS;
  const conn = h.connect(account, caps);
  if (opts.paused) h.connections.get(conn.id)!.status = 'paused';
  let n = 0;
  const seed = (f: { name: string; contentType?: string; declaredSize: number | null; open: () => Readable }) => {
    const id = `ATT-kit-${++n}`;
    const m = account.addMessage({ subject: `Attachment ${n}`, attachments: [{ id, name: f.name, contentType: f.contentType ?? 'application/octet-stream', bytes: Buffer.alloc(0), body: f.open, declaredSize: f.declaredSize }] });
    return { id, parent: m.id };
  };
  return { h, account, conn, seed, port: (signal?: AbortSignal) => h.hub.attachments(conn.ctx(signal)) };
}

runConnectionFileConformance({
  name: 'Outlook attachments',
  bigBytes: 200 * MB,
  world: (opts): FileConformanceWorld => {
    const w = build({ ...opts, attachmentMax: opts?.maxGetBytes ?? 500 * MB });
    return {
      port: w.port,
      seed: w.seed,
      secrets: () => w.h.tokens(),
      failContent: (text) => w.h.fake.answer((r) => r.path.endsWith('/$value'), () => new Response(JSON.stringify({ error: { code: 'accessDenied', message: text } }), { status: 403, headers: { 'content-type': 'application/json' } })),
      requests: () => w.h.fake.calls().length,
      metrics: () => w.h.telemetry,
    };
  },
});

describe('Outlook attachments', () => {
  const failure = async (p: Promise<unknown>): Promise<CapabilityError> => {
    try {
      await p;
    } catch (e) {
      if (e instanceof CapabilityError) return e;
      throw e;
    }
    throw new Error('expected a CapabilityError');
  };

  for (const kind of ['work', 'personal'] as const) {
    it(`streams a 20 MB attachment with the right sha256 from $value for a ${kind} account`, async () => {
      const w = build({ kind });
      const size = 20 * MB;
      const ref = w.seed({ name: 'invoice-march.pdf', contentType: 'application/pdf', declaredSize: size, open: patternSource(size).open });
      const file = await w.port().getFile(ref);
      expect({ name: file.name, contentType: file.contentType, size: file.size }).toEqual({ name: 'invoice-march.pdf', contentType: 'application/pdf', size });
      expect(await drain(file.stream)).toEqual({ bytes: size, sha256: patternSha256(size) });
      const content = w.h.fake.calls().find((r) => r.path.endsWith('/$value'))!;
      expect(content.path).toBe(`/me/messages/${ref.parent}/attachments/${ref.id}/$value`);
      expect(content.headers.authorization).toMatch(/^Bearer /);
    });
  }

  it('refuses more than 150 MB before asking for the content, and an attached message (it has no bytes)', async () => {
    const w = build({ maxGetBytes: 500 * MB });
    const src = patternSource(GRAPH_ATTACHMENT_MAX_BYTES + 1);
    const big = w.seed({ name: 'big.zip', declaredSize: GRAPH_ATTACHMENT_MAX_BYTES + 1, open: src.open });
    expect(connectionFileCode(await failure(w.port().getFile(big)))).toBe('TOO_LARGE');
    expect(src.opened).toBe(0);
    const m = w.account.addMessage({ subject: 'Forwarded', attachments: [{ id: 'ITEM-1', name: 'Original', contentType: 'message/rfc822', bytes: Buffer.alloc(0), kind: 'item' }] });
    expect(connectionFileCode(await failure(w.port().getFile({ id: 'ITEM-1', parent: m.id })))).toBe('NOT_SUPPORTED');
    expect(connectionFileCode(await failure(w.port().getFile({ id: 'ITEM-1' })))).toBe('NOT_FOUND');
  });
});
