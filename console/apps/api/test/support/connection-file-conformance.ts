// The conformance kit of the connection file port (E57.19, #1153). A provider that implements `ConnectionFilePort` calls
// `runConnectionFileConformance(harness)` from its own spec, with its adapter behind the capability hub and its fake provider; the
// kit owns the files, the assertions and the instruments. docs/connections.md, "Adding file transfer to a connection".
//
// What it proves of `getFile` (E57.19):
//   * the bytes arrive whole, with the declared size and a content type;
//   * STREAMING with flat memory: a large file (500 MB unless the harness says otherwise) passes without being held;
//   * the SIZE CAP: a file that declares more than the cap is refused before its content is asked for, and one that hides its
//     size is cut the moment it passes the cap;
//   * ABORTED STREAM CLEANUP: a consumer that gives up, the caller's signal and a provider that breaks off each close the
//     provider's stream, with a closed code;
//   * the TOKEN is in no result and no error;
//   * a PROVIDER'S ERROR TEXT is never passed through: closed codes only;
//   * the NAME is a clean file name;
//   * the hub's gate holds: a paused account and a switched-off capability make no request;
//   * no token, provider text or file name is in a span, a log line or a metric.
//
// And of `putFile` (E57.20, #1154), when the provider takes files (`limits().maxPutBytes > 0`):
//   * a stored file arrives whole (size and sha256 as the provider received them), under a clean name, into the folder asked;
//   * a LARGE file (300 MB unless the harness says otherwise) goes up in parts with flat memory, a part that fails before the
//     provider processed it and one whose answer is lost are each resumed, never sent twice and never leaving a gap;
//   * the size cap refuses before any request; Stop mid-upload fails ABORTED with nothing created and the session cancelled; a
//     source that breaks off is INTERRUPTED, nothing created, the session cancelled; neither says its outcome is unknown;
//   * the hub's gate holds: a paused account and a switched-off `docs_write` make no request;
//   * no token is in a result or an error, and no token or file name is in a span, a log line or a metric.
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import { Logger } from '@nestjs/common';

import { sanitiseFileName } from '../../src/agent-files/file-name';
import { CapabilityError } from '../../src/connections/capabilities';
import { CONNECTION_FILE_CODES, connectionFileCode, type ConnectionFileCode, type ConnectionFilePort, type FileRef } from '../../src/connections/files/connection-file-port';
import { installMemoryTracing } from '../helpers/otel-memory';

/** A file the kit puts at the fake provider. */
export interface SeedFile {
  name: string;
  contentType?: string;
  /** The size the provider declares in the file's details. null: it declares none. */
  declaredSize: number | null;
  /** Opens the content. The fake serves exactly this stream, so the kit sees when it is closed. */
  open: () => Readable;
}

/** One connection at the fake provider, as the kit drives it. */
export interface FileConformanceWorld {
  /** The port of the connection, THROUGH THE HUB (`hub.files(ctx)`), with this signal. */
  port(signal?: AbortSignal): ConnectionFilePort;
  /** Puts a file at the fake provider and returns how the port names it. */
  seed(file: SeedFile): FileRef;
  /** Every secret that must never be seen: the connection's access token(s). */
  secrets(): string[];
  /** The next request for a file's CONTENT (not its details) is answered with a provider error whose own text is `text`. */
  failContent(text: string): void;
  /** How many requests the fake provider has received. */
  requests(): number;
  /** What the adapter recorded as metrics so far (an adapter without metrics: an empty list). */
  metrics(): unknown[];
  // ---- putFile (E57.20). A provider that takes no files yet leaves these out; the kit then checks only that it refuses. ----
  /** What the provider holds of the file `putFile` created (by the id it answered): its name, size, sha256 and folder. Null: no such file. */
  stored?(id: string): { name: string; size: number; sha256: string; folderId: string | null } | null;
  /** Files the provider created through uploads so far. */
  created?(): number;
  /** Upload sessions still open at the provider. */
  openUploads?(): number;
  /** Upload sessions the client cancelled. */
  cancelledUploads?(): number;
  /** The next upload part fails: `before` the provider took it (a 503), or `after` (it took the part and the answer is lost). */
  failPart?(when: 'before' | 'after'): void;
  /** The byte counts of the upload parts the provider received, in order. */
  parts?(): number[];
  /** A folder the port can upload into, by its id. */
  folder?(): string;
}

export interface FileConformanceHarness {
  /** The provider's name, for the test titles. */
  name: string;
  world(opts?: { maxGetBytes?: number; maxPutBytes?: number; docsRead?: boolean; docsWrite?: boolean; paused?: boolean }): FileConformanceWorld;
  /** The size of the flat-memory file (default 500 MB). */
  bigBytes?: number;
  /** The size of the files the give-up and Stop cases stream (default 64 MB): a port whose most is smaller (a mail attachment, #1155) sets it. */
  midBytes?: number;
  /** The size of the flat-memory upload (default 300 MB; `FILE_KIT_PUT_MB` overrides). */
  bigPutBytes?: number;
  /** The provider's part size: every part but the last is exactly this. */
  partBytes?: number;
}

const MB = 1024 * 1024;
const CHUNK = 64 * 1024;
const PATTERN = Buffer.alloc(CHUNK);
for (let i = 0; i < CHUNK; i++) PATTERN[i] = (i * 31 + 7) & 0xff;

export interface Source {
  open: () => Readable;
  /** Streams opened, and of those, closed (ended or destroyed). */
  opened: number;
  closed: number;
  /** Bytes the provider handed out. */
  served: number;
}

/** A deterministic file of `size` bytes that allocates nothing per chunk, counts what it serves and knows when it was closed. */
export function patternSource(size: number, opts: { failAt?: number; hangAt?: number; onServe?: (served: number) => void } = {}): Source {
  const src: Source = {
    opened: 0,
    closed: 0,
    served: 0,
    open: () => {
      src.opened++;
      let sent = 0;
      return new Readable({
        highWaterMark: CHUNK,
        read() {
          if (opts.failAt !== undefined && sent >= opts.failAt) return void this.destroy(new Error('PROVIDER-SOCKET-TEXT the upstream reset the connection'));
          if (opts.hangAt !== undefined && sent >= opts.hangAt) return; // never another byte
          if (sent >= size) return void this.push(null);
          const n = Math.min(CHUNK, size - sent);
          sent += n;
          src.served += n;
          this.push(n === CHUNK ? PATTERN : PATTERN.subarray(0, n));
          opts.onServe?.(src.served);
        },
        destroy(err, cb) {
          src.closed++;
          cb(err);
        },
      });
    },
  };
  return src;
}

export function patternSha256(size: number): string {
  const hash = createHash('sha256');
  for (let left = size; left > 0; left -= CHUNK) hash.update(left >= CHUNK ? PATTERN : PATTERN.subarray(0, left));
  return hash.digest('hex');
}

/** Reads a stream to its end without keeping it: the byte count and the hash. */
export async function drain(stream: Readable, onChunk?: (bytes: number) => void): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += (chunk as Buffer).length;
    hash.update(chunk as Buffer);
    onChunk?.(bytes);
  }
  return { bytes, sha256: hash.digest('hex') };
}

setFlagsFromString('--expose-gc');
const collect = runInNewContext('gc') as () => void;
/**
 * What the process still holds after a full collection: the JavaScript heap and the bytes of every Buffer. Garbage the collector has
 * not swept yet (the decoder's spent strings, other files' leftovers) is not counted, so the figure is what a stream keeps, not when
 * the collector last ran (#1261).
 */
export const held = (): number => {
  collect();
  collect();
  const m = process.memoryUsage();
  return m.heapUsed + m.arrayBuffers;
};

/** The most a streamed file may keep at once: 256 chunks of 64 KB. Held whole, a 500 MB file keeps 500 MB. */
export const STREAM_HELD_MAX = 256 * CHUNK;

async function failure(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error('expected a failure');
}

const until = async (cond: () => boolean, ms = 3_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
};

/** Everything of an error a caller could see or log. */
const errorSurface = (e: unknown): string => [String(e), (e as Error)?.message, JSON.stringify(e instanceof CapabilityError ? e.toJSON() : e), JSON.stringify((e as { details?: unknown })?.details ?? null)].join('\n');

const closed = (e: unknown): ConnectionFileCode => {
  expect(e).toBeInstanceOf(CapabilityError);
  const code = connectionFileCode(e);
  expect(CONNECTION_FILE_CODES).toContain(code);
  return code;
};

export function runConnectionFileConformance(h: FileConformanceHarness): void {
  const bigBytes = Number(process.env.FILE_KIT_BIG_MB ?? 0) * MB || (h.bigBytes ?? 500 * MB);
  const midBytes = h.midBytes ?? 64 * MB;

  describe(`connection file port conformance: ${h.name}`, () => {
    it('getFile streams the file whole, with its size, a content type and a clean name', async () => {
      const w = h.world();
      const size = 3 * MB + 123;
      const src = patternSource(size);
      const ref = w.seed({ name: 'report-march.pdf', contentType: 'application/pdf', declaredSize: size, open: src.open });
      const file = await w.port().getFile(ref);
      expect(file.name).toBe('report-march.pdf');
      expect(file.contentType).toBe('application/pdf');
      expect(file.size).toBe(size);
      expect(file.stream).toBeInstanceOf(Readable);
      expect(await drain(file.stream)).toEqual({ bytes: size, sha256: patternSha256(size) });
      await until(() => src.closed === src.opened);
      expect({ opened: src.opened, closed: src.closed }).toEqual({ opened: 1, closed: 1 });
    });

    it(`streams ${Math.round(bigBytes / MB)} MB with flat memory`, async () => {
      const w = h.world({ maxGetBytes: bigBytes });
      const src = patternSource(bigBytes);
      const ref = w.seed({ name: 'large.bin', declaredSize: bigBytes, open: src.open });
      // Measured after a full collection before the file is asked for, once it is open and every 32 MB: what the port keeps, whatever
      // the worker's other tests or the collector's timing do (#1261). Held whole, the file would keep its own size.
      const before = held();
      const file = await w.port().getFile(ref);
      let peak = held() - before;
      let next = 0;
      const got = await drain(file.stream, (bytes) => {
        if (bytes < next) return;
        next = bytes + 32 * MB;
        peak = Math.max(peak, held() - before);
      });
      expect(got.bytes).toBe(bigBytes);
      expect(got.sha256).toBe(patternSha256(bigBytes));
      if (process.env.FILE_KIT_REPORT) process.stdout.write(`${h.name}: get peak held ${(peak / MB).toFixed(2)} MB\n`);
      expect(peak).toBeLessThan(Math.min(STREAM_HELD_MAX, bigBytes / 4));
    }, 180_000);

    it('refuses a file that declares more than the cap before asking for its content', async () => {
      const w = h.world({ maxGetBytes: 1 * MB });
      const src = patternSource(2 * MB);
      const ref = w.seed({ name: 'too-big.bin', declaredSize: 2 * MB, open: src.open });
      const e = await failure(w.port().getFile(ref));
      expect(closed(e)).toBe('TOO_LARGE');
      expect(src.opened).toBe(0);
    });

    it('cuts a file that hides its size the moment it passes the cap, and closes the provider\'s stream', async () => {
      const w = h.world({ maxGetBytes: 1 * MB });
      const src = patternSource(64 * MB);
      const ref = w.seed({ name: 'undeclared.bin', declaredSize: null, open: src.open });
      const file = await w.port().getFile(ref);
      let passed = 0;
      const e = await failure(drain(file.stream, (bytes) => (passed = bytes)));
      expect(closed(e)).toBe('TOO_LARGE');
      expect(passed).toBeLessThanOrEqual(1 * MB);
      await until(() => src.closed === 1);
      expect(src.closed).toBe(1);
      // The provider was not read to the end for nobody.
      expect(src.served).toBeLessThan(16 * MB);
    });

    it('closes the provider\'s stream when the consumer gives up', async () => {
      const w = h.world();
      const src = patternSource(midBytes);
      const ref = w.seed({ name: 'abandoned.bin', declaredSize: midBytes, open: src.open });
      const file = await w.port().getFile(ref);
      await new Promise<void>((resolve) => file.stream.once('readable', () => resolve()));
      file.stream.destroy();
      await until(() => src.closed === 1);
      expect(src.closed).toBe(1);
      expect(src.served).toBeLessThan(midBytes);
    });

    it('fails with ABORTED and closes the provider\'s stream when the caller\'s signal fires mid-stream', async () => {
      const w = h.world();
      const src = patternSource(midBytes, { hangAt: 1 * MB });
      const ref = w.seed({ name: 'stopped.bin', declaredSize: midBytes, open: src.open });
      const stop = new AbortController();
      const file = await w.port(stop.signal).getFile(ref);
      const reading = failure(drain(file.stream));
      await until(() => src.served >= 1 * MB);
      stop.abort();
      expect(closed(await reading)).toBe('ABORTED');
      await until(() => src.closed === 1);
      expect(src.closed).toBe(1);
    });

    it('makes no request when the signal has already fired', async () => {
      const w = h.world();
      const src = patternSource(1 * MB);
      const ref = w.seed({ name: 'never.bin', declaredSize: 1 * MB, open: src.open });
      const stop = new AbortController();
      stop.abort();
      const before = w.requests();
      expect(closed(await failure(w.port(stop.signal).getFile(ref)))).toBe('ABORTED');
      expect(w.requests()).toBe(before);
      expect(src.opened).toBe(0);
    });

    it('a provider that breaks off mid-file is INTERRUPTED: a closed code, never its socket\'s text', async () => {
      const w = h.world();
      const src = patternSource(8 * MB, { failAt: 2 * MB });
      const ref = w.seed({ name: 'broken.bin', declaredSize: 8 * MB, open: src.open });
      const file = await w.port().getFile(ref);
      const e = await failure(drain(file.stream));
      expect(closed(e)).toBe('INTERRUPTED');
      expect(errorSurface(e)).not.toContain('PROVIDER-SOCKET-TEXT');
      await until(() => src.closed === 1);
      expect(src.closed).toBe(1);
    });

    it("never passes a provider's error text through, and never shows the token", async () => {
      const w = h.world();
      const marker = 'MARKER-provider-text-4c1d "quarterly numbers.pdf"';
      const src = patternSource(1 * MB);
      const ref = w.seed({ name: 'refused.bin', declaredSize: 1 * MB, open: src.open });
      w.failContent(marker);
      const refusedByProvider = await failure(w.port().getFile(ref));
      const missing = await failure(w.port().getFile({ id: 'no-such-file-0000000000' }));
      expect(['NOT_FOUND', 'NOT_SHARED_WITH_APP']).toContain(closed(missing));
      closed(refusedByProvider);
      // A result too: nothing of it holds the token.
      const ok = await w.port().getFile(w.seed({ name: 'fine.txt', contentType: 'text/plain', declaredSize: 10, open: patternSource(10).open }));
      await drain(ok.stream);
      const surface = [errorSurface(refusedByProvider), errorSurface(missing), JSON.stringify({ name: ok.name, contentType: ok.contentType, size: ok.size })].join('\n');
      expect(surface).not.toContain('MARKER-provider-text-4c1d');
      expect(surface).not.toContain('quarterly numbers');
      const secrets = w.secrets();
      expect(secrets.length).toBeGreaterThan(0);
      for (const secret of secrets) expect(surface.includes(secret)).toBe(false);
    });

    it('answers a clean file name, whatever the provider holds', async () => {
      const w = h.world();
      for (const raw of ['../../etc/passwd', 'invoice‮fdp.exe', 'a\r\nb\u0000c.pdf', '   ', 'CON.txt', `${'n'.repeat(400)}.pdf`]) {
        const file = await w.port().getFile(w.seed({ name: raw, declaredSize: 4, open: patternSource(4).open }));
        await drain(file.stream);
        expect(file.name).toBe(sanitiseFileName(raw));
        // eslint-disable-next-line no-control-regex
        expect(file.name).not.toMatch(/[\\/\u0000-\u001f\u007f‪-‮⁦-⁩]/);
        expect(file.name.length).toBeGreaterThan(0);
        expect(file.name.length).toBeLessThanOrEqual(200);
      }
    });

    it('goes through the hub: a paused account and a switched-off capability make no request', async () => {
      const paused = h.world({ paused: true });
      const ref = paused.seed({ name: 'a.bin', declaredSize: 4, open: patternSource(4).open });
      let before = paused.requests();
      expect(closed(await failure(paused.port().getFile(ref)))).toBe('CONNECTION_PAUSED');
      expect(paused.requests()).toBe(before);

      const off = h.world({ docsRead: false });
      const ref2 = off.seed({ name: 'a.bin', declaredSize: 4, open: patternSource(4).open });
      before = off.requests();
      expect(closed(await failure(off.port().getFile(ref2)))).toBe('CAPABILITY_OFF');
      expect(off.requests()).toBe(before);

      const w = h.world();
      before = w.requests();
      expect(closed(await failure(w.port().getFile({ id: '' })))).toBe('INVALID_INPUT');
      expect(closed(await failure(w.port().getFile(ref, { exportAs: 'exe' })))).toBe('INVALID_INPUT');
      expect(w.requests()).toBe(before);
    });

    it('states its limits', async () => {
      const w = h.world({ maxGetBytes: 7 * MB, maxPutBytes: 5 * MB });
      const limits = w.port().limits();
      expect(limits.maxGetBytes).toBe(7 * MB);
      expect(typeof limits.resumable).toBe('boolean');
      if (w.stored) expect(limits.maxPutBytes).toBe(5 * MB);
      else {
        const body = patternSource(4).open();
        expect(closed(await failure(w.port().putFile({ name: 'x.bin', contentType: 'application/octet-stream', size: 4, stream: body })))).toMatch(/^(NOT_SUPPORTED|CAPABILITY_OFF|PERMISSION_MISSING)$/);
        body.destroy();
      }
    });

    describe('putFile', () => {
      const putWorld = (opts?: Parameters<FileConformanceHarness['world']>[0]): Required<FileConformanceWorld> => {
        const w = h.world(opts);
        if (!w.stored || !w.created || !w.openUploads || !w.cancelledUploads || !w.failPart || !w.parts || !w.folder) throw new Error(`${h.name}: a provider that takes files gives the kit every putFile hook`);
        return w as Required<FileConformanceWorld>;
      };
      const takesFiles = h.world().stored !== undefined;
      const maybe = takesFiles ? it : it.skip;
      const bigPut = Number(process.env.FILE_KIT_PUT_MB ?? 0) * MB || (h.bigPutBytes ?? 300 * MB);

      maybe('puts a stored file whole, under a clean name, and leaves no session open', async () => {
        const w = putWorld();
        const size = 3 * MB + 123;
        const src = patternSource(size);
        const put = await w.port().putFile({ name: 'invoice-march.pdf', contentType: 'application/pdf', size, stream: src.open() });
        expect(put.id.length).toBeGreaterThan(0);
        expect(put.name).toBe('invoice-march.pdf');
        expect(w.stored(put.id)).toEqual({ name: 'invoice-march.pdf', size, sha256: patternSha256(size), folderId: null });
        expect(w.openUploads()).toBe(0);
        await until(() => src.closed === src.opened);
        expect(src.closed).toBe(1);
        // Every part but the last is the provider's part size.
        const parts = w.parts();
        if (h.partBytes) for (const p of parts.slice(0, -1)) expect(p).toBe(h.partBytes);
        expect(parts.reduce((n, p) => n + p, 0)).toBe(size);
      });

      maybe('puts a file into the folder asked, and an empty file too', async () => {
        const w = putWorld();
        const folderId = w.folder();
        const put = await w.port().putFile({ name: 'a.txt', contentType: 'text/plain', size: 10, stream: patternSource(10).open(), folderId });
        expect(w.stored(put.id)?.folderId).toBe(folderId);
        const empty = await w.port().putFile({ name: 'empty.txt', contentType: 'text/plain', size: 0, stream: patternSource(0).open() });
        expect(w.stored(empty.id)).toMatchObject({ size: 0 });
      });

      maybe(`puts ${Math.round(bigPut / MB)} MB in parts with flat memory, resuming a part that failed and one whose answer was lost`, async () => {
        const w = putWorld({ maxPutBytes: bigPut });
        const part = h.partBytes ?? 8 * MB;
        let failed = 0;
        let before: NodeJS.MemoryUsage | null = null;
        let peak = 0;
        let next = 0;
        const src = patternSource(bigPut, {
          onServe: (served) => {
            // Two failures in the middle of the file: one the provider never saw, one it took and whose answer was lost.
            if (failed === 0 && served > 3 * part) (w.failPart('before'), (failed = 1));
            else if (failed === 1 && served > 7 * part) (w.failPart('after'), (failed = 2));
            if (served < next) return;
            next = served + 8 * MB;
            const m = process.memoryUsage();
            before ??= m;
            peak = Math.max(peak, m.heapUsed + m.arrayBuffers - (before.heapUsed + before.arrayBuffers));
          },
        });
        const put = await w.port().putFile({ name: 'large.bin', contentType: 'application/octet-stream', size: bigPut, stream: src.open() });
        expect(failed).toBe(2);
        expect(w.stored(put.id)).toEqual({ name: 'large.bin', size: bigPut, sha256: patternSha256(bigPut), folderId: null });
        // Nothing is sent twice but the part the provider refused: the one whose answer was lost was not sent again.
        const parts = w.parts();
        expect(parts.reduce((n, p) => n + p, 0)).toBeLessThanOrEqual(bigPut + (h.partBytes ?? 16 * MB));
        expect(parts.reduce((n, p) => n + p, 0)).toBeGreaterThan(bigPut);
        expect(w.created()).toBe(1);
        expect(w.openUploads()).toBe(0);
        // Held whole, the file would add its own size; one part (and the collector's lag) is what a stream adds.
        expect(peak).toBeLessThan(Math.min(256 * MB, bigPut / 2));
      }, 300_000);

      maybe('refuses a file larger than the cap before any request', async () => {
        const w = putWorld({ maxPutBytes: 1 * MB });
        const before = w.requests();
        const body = patternSource(2 * MB).open();
        expect(closed(await failure(w.port().putFile({ name: 'big.bin', contentType: 'application/octet-stream', size: 2 * MB, stream: body })))).toBe('TOO_LARGE');
        body.destroy();
        expect(w.requests()).toBe(before);
      });

      maybe('Stop mid-upload fails ABORTED with nothing created, the session cancelled and the source closed', async () => {
        const w = putWorld();
        const stop = new AbortController();
        const size = 64 * MB;
        const part = h.partBytes ?? 8 * MB;
        // Stop once two parts have been read: the provider holds some of the file.
        const src = patternSource(size, { onServe: (served) => served > 2 * part && stop.abort() });
        const putting = failure(w.port(stop.signal).putFile({ name: 'stopped.bin', contentType: 'application/octet-stream', size, stream: src.open() }));
        const e = await putting;
        expect(closed(e)).toBe('ABORTED');
        expect((e as CapabilityError).details.outcomeUnknown).toBeFalsy();
        expect(w.created()).toBe(0);
        expect(w.openUploads()).toBe(0);
        expect(w.cancelledUploads()).toBe(1);
        await until(() => src.closed === 1);
        expect(src.closed).toBe(1);
        expect(src.served).toBeLessThan(size);
      });

      maybe('a source that breaks off is INTERRUPTED: nothing created, the session cancelled, no unknown outcome', async () => {
        const w = putWorld();
        const size = 40 * MB;
        const src = patternSource(size, { failAt: 20 * MB });
        const e = await failure(w.port().putFile({ name: 'broken.bin', contentType: 'application/octet-stream', size, stream: src.open() }));
        expect(closed(e)).toBe('INTERRUPTED');
        expect(errorSurface(e)).not.toContain('PROVIDER-SOCKET-TEXT');
        expect((e as CapabilityError).details.outcomeUnknown).toBeFalsy();
        expect(w.created()).toBe(0);
        expect(w.openUploads()).toBe(0);
      });

      maybe('goes through the hub: a paused account and docs_write off make no request; the token is in no result or error', async () => {
        for (const [opts, code] of [[{ paused: true }, 'CONNECTION_PAUSED'], [{ docsWrite: false }, 'CAPABILITY_OFF']] as const) {
          const w = putWorld(opts);
          const before = w.requests();
          const body = patternSource(4).open();
          expect(closed(await failure(w.port().putFile({ name: 'a.bin', contentType: 'application/octet-stream', size: 4, stream: body })))).toBe(code);
          body.destroy();
          expect(w.requests()).toBe(before);
        }
        const w = putWorld();
        const put = await w.port().putFile({ name: 'fine.txt', contentType: 'text/plain', size: 10, stream: patternSource(10).open() });
        const surface = JSON.stringify(put);
        for (const secret of w.secrets()) expect(surface.includes(secret)).toBe(false);
        expect(surface).not.toMatch(/upload_id|uploadSession|\/up\//);
      });
    });

    describe('telemetry', () => {
      const tracing = installMemoryTracing();
      afterAll(() => tracing.uninstall());

      it('keeps the token, the provider\'s text and the file name out of spans, logs and metrics', async () => {
        const logged: string[] = [];
        const out = jest.spyOn(process.stdout, 'write').mockImplementation(((c: unknown) => (logged.push(String(c)), true)) as never);
        const err = jest.spyOn(process.stderr, 'write').mockImplementation(((c: unknown) => (logged.push(String(c)), true)) as never);
        const loggers = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map((m) => jest.spyOn(Logger.prototype, m).mockImplementation(((...a: unknown[]) => void logged.push(a.map(String).join(' '))) as never));
        const NAME = 'MARKER-file-name-9e2b.pdf';
        const TEXT = 'MARKER-provider-message-9e2b';
        let w: FileConformanceWorld;
        try {
          w = h.world({ maxGetBytes: 1 * MB });
          const ok = await w.port().getFile(w.seed({ name: NAME, contentType: 'application/pdf', declaredSize: 1000, open: patternSource(1000).open }));
          await drain(ok.stream);
          const refused = w.seed({ name: NAME, declaredSize: 1000, open: patternSource(1000).open });
          w.failContent(`${TEXT} ${NAME}`);
          await failure(w.port().getFile(refused));
          await failure(w.port().getFile({ id: 'no-such-file-0000000000' }));
          const broken = await w.port().getFile(w.seed({ name: NAME, declaredSize: 1000, open: patternSource(1000, { failAt: 100 }).open }));
          await failure(drain(broken.stream));
          const over = await w.port().getFile(w.seed({ name: NAME, declaredSize: null, open: patternSource(2 * MB).open }));
          await failure(drain(over.stream));
          if (w.stored) {
            await w.port().putFile({ name: NAME, contentType: 'application/pdf', size: 1000, stream: patternSource(1000).open() });
            await failure(w.port().putFile({ name: NAME, contentType: 'application/pdf', size: 1000, stream: patternSource(1000, { failAt: 100 }).open() }));
          }
        } finally {
          out.mockRestore();
          err.mockRestore();
          loggers.forEach((l) => l.mockRestore());
        }
        const spans = tracing.spans();
        const surfaces: Record<string, string> = {
          spans: spans.map((s) => JSON.stringify({ name: s.name, attributes: s.attributes, status: s.status, events: s.events.map((e) => ({ name: e.name, attributes: e.attributes })) })).join('\n'),
          logs: logged.join('\n'),
          metrics: JSON.stringify(w.metrics()),
        };
        for (const [surface, text] of Object.entries(surfaces)) {
          for (const marker of ['MARKER-file-name-9e2b', TEXT, 'PROVIDER-SOCKET-TEXT', ...w.secrets()]) expect({ surface, leaked: text.includes(marker) }).toEqual({ surface, leaked: false });
        }
        // No address either: ids and pre-authenticated links travel in addresses.
        for (const s of spans) for (const v of Object.values(s.attributes)) expect(String(v)).not.toMatch(/^https?:\/\//);
      });
    });
  });
}
