// A stored file into a provider's resumable upload session (E57.20, #1154): the one loop both drive adapters use for `putFile`
// (Google Drive's resumable upload, Microsoft Graph's `createUploadSession`). The adapter speaks its provider's protocol through
// `UploadSession`; this file owns the rules, so neither adapter can forget one:
//
//   * FLAT MEMORY. The source is read one part at a time (`readParts`): one part's buffer is held, never the file.
//   * A FAILED PART is sent again. A transient failure (the provider could not be reached, a 5xx, a rate limit) asks the session how
//     much it holds and resumes from there; at most `tries` failures in a row without progress, then the upload gives up.
//   * STOP between parts and during one: the caller's signal fails the upload with `ABORTED`.
//   * NO FILE BY HALVES. A session that did not take the last byte creates no file at the provider, so any failure before the last
//     part is CERTAIN: the session is cancelled (best effort) and the error says nothing happened. Only a last part sent with no
//     definite answer leaves the outcome open: that error carries `outcomeUnknown: true`, the session is left alone (cancelling could
//     not undo a file that was created), and the caller never repeats it blindly.
//   * CLOSED CODES. Everything thrown is a `CapabilityError`; the source's own error text is never read.
import type { Readable } from 'node:stream';

import { CapabilityError, isCapabilityError } from '../capabilities';
import { FILE_REASON } from './connection-file-port';

/** What the provider said after a part or a status query: it holds `next` bytes, or the file is complete. */
export type PartAnswer<T> = { next: number } | { done: T };

export interface UploadSession<T> {
  /** Sends `part`, the bytes from `from` (inclusive) of a file of `total` bytes. `last`: the part ends at `total`. */
  send(part: Buffer, from: number, total: number, last: boolean): Promise<PartAnswer<T>>;
  /** How much of the file the session holds now. A session that is gone (expired) throws. */
  status(total: number): Promise<PartAnswer<T>>;
  /** Cancels the session (best effort; with its own short deadline, since the caller's signal may already have fired). */
  cancel(): Promise<void>;
}

export interface ResumableUpload<T> {
  stream: Readable;
  size: number;
  partBytes: number;
  session: UploadSession<T>;
  signal?: AbortSignal;
  /** Failures in a row (with no progress) before the upload gives up. */
  tries?: number;
  /** Replaced by tests so a backoff costs no time. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** How long a part waits before it is sent again, per failure in a row. */
export const PART_RETRY_MS = 250;
export const PART_TRIES = 4;
/** The deadline of a cancel, which runs when the caller's signal may already have fired. */
export const CANCEL_TIMEOUT_MS = 10_000;

const interrupted = (): CapabilityError => new CapabilityError('PROVIDER_ERROR', { status: 0, reason: FILE_REASON.interrupted });

/** A failure a part can be sent again after: the provider could not be reached, answered a 5xx, or asked to slow down. */
export const transientPartError = (e: CapabilityError): boolean => e.code === 'RATE_LIMITED' || (e.code === 'PROVIDER_ERROR' && (e.details.status === 0 || (e.details.status ?? 0) >= 500));

const sleepFor = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
  });

/**
 * The source as parts of exactly `partBytes` (the last one shorter; one empty part for an empty file), checked against `size`: a source
 * that gives more is INVALID_INPUT, one that ends early or breaks is INTERRUPTED. One part's memory is held, reused for every part:
 * a part is valid until the next one is asked for.
 */
export async function* readParts(stream: Readable, size: number, partBytes: number): AsyncGenerator<Buffer> {
  if (size === 0) {
    for await (const chunk of stream) if ((chunk as Buffer).length > 0) throw new CapabilityError('INVALID_INPUT', { issues: ['size'] });
    yield Buffer.alloc(0);
    return;
  }
  let left = size;
  // One buffer for every part: a part is sent and answered before the next one is read, so it is reused (no garbage per part).
  const buffer = Buffer.allocUnsafe(Math.min(partBytes, left));
  let part = buffer.subarray(0, Math.min(partBytes, left));
  let filled = 0;
  try {
    for await (const raw of stream) {
      let chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array);
      while (chunk.length > 0) {
        if (left === 0) throw new CapabilityError('INVALID_INPUT', { issues: ['size'] });
        const n = Math.min(chunk.length, part.length - filled);
        chunk.copy(part, filled, 0, n);
        filled += n;
        chunk = chunk.subarray(n);
        if (filled === part.length) {
          left -= part.length;
          yield part;
          part = buffer.subarray(0, Math.min(partBytes, left));
          filled = 0;
        }
      }
    }
  } catch (e) {
    if (isCapabilityError(e) && e.code === 'INVALID_INPUT') throw e;
    // The source (the agent file store) broke off: its own text is never read.
    throw isCapabilityError(e) && e.code === 'ABORTED' ? e : interrupted();
  } finally {
    if (!stream.destroyed) stream.destroy();
  }
  if (left > 0) throw interrupted();
}

/** The same error, certain: nothing was created (a failure before the last part). */
const certain = (e: CapabilityError): CapabilityError => {
  if (!e.details.outcomeUnknown) return e;
  const { outcomeUnknown: _unknown, ...details } = e.details;
  return new CapabilityError(e.code, details);
};

/** The same error, open: the last part was sent and no definite answer came. */
const open = (e: CapabilityError): CapabilityError => (e.details.outcomeUnknown ? e : new CapabilityError(e.code, { ...e.details, outcomeUnknown: true }));

/** Drives one upload session to its end. Returns what the provider answered for the complete file. */
export async function resumableUpload<T>(u: ResumableUpload<T>): Promise<T> {
  const tries = u.tries ?? PART_TRIES;
  const sleep = u.sleep ?? sleepFor;
  const aborted = (): boolean => u.signal?.aborted === true;
  /** The bytes the provider confirmed. */
  let held = 0;
  let start = 0;
  let result: { value: T } | null = null;
  /** The last part was sent and its answer is not known. */
  let lastOpen = false;
  try {
    for await (const part of readParts(u.stream, u.size, u.partBytes)) {
      const end = start + part.length;
      const last = end === u.size;
      let failures = 0;
      while (result === null && (held < end || (part.length === 0 && last))) {
        if (aborted()) throw new CapabilityError('ABORTED');
        // The provider lost bytes this side no longer holds: the upload cannot go on.
        if (held < start) throw interrupted();
        let answer: PartAnswer<T>;
        try {
          answer = await u.session.send(part.subarray(held - start), held, u.size, last);
          lastOpen = false;
        } catch (raw) {
          const e = isCapabilityError(raw) ? raw : new CapabilityError('PROVIDER_ERROR', { status: 0 });
          if (last) lastOpen = true;
          if (aborted() || e.code === 'ABORTED') throw new CapabilityError('ABORTED');
          if (!transientPartError(e)) {
            // A definite refusal of the last part (a 4xx) created nothing; a 5xx with no idempotency is open.
            if (last && !e.details.outcomeUnknown) lastOpen = false;
            throw e;
          }
          failures += 1;
          await sleep(PART_RETRY_MS * failures, u.signal);
          if (aborted()) throw new CapabilityError('ABORTED');
          // How much did it take? The answer decides where to resume (or that the file is complete).
          try {
            answer = await u.session.status(u.size);
            lastOpen = false;
          } catch (s) {
            const se = isCapabilityError(s) ? s : new CapabilityError('PROVIDER_ERROR', { status: 0 });
            if (aborted() || se.code === 'ABORTED') throw new CapabilityError('ABORTED');
            // A session that is gone (expired, refused) cannot be resumed.
            if (!transientPartError(se)) throw interrupted();
            if (failures >= tries) throw e;
            continue;
          }
          // The session holds no more than before, again and again: the upload gives up (certain: the file is not complete).
          if (failures >= tries && !('done' in answer) && answer.next <= held) throw e;
        }
        if ('done' in answer) {
          result = { value: answer.done };
          held = u.size;
          break;
        }
        if (answer.next > held) failures = 0;
        held = Math.max(0, Math.min(answer.next, u.size));
        // Every byte was taken and the provider did not say the file is complete: ask once more.
        if (held === u.size && last) {
          // The provider holds every byte: whatever this answers, the file may exist.
          lastOpen = true;
          const s = await u.session.status(u.size);
          if ('done' in s) result = { value: s.done };
          else throw new CapabilityError('PROVIDER_ERROR', { status: 502, reason: 'BAD_RESPONSE', outcomeUnknown: true });
        }
      }
      start = end;
    }
    if (!result) throw new CapabilityError('PROVIDER_ERROR', { status: 502, reason: 'BAD_RESPONSE', outcomeUnknown: true });
    return result.value;
  } catch (raw) {
    const e = isCapabilityError(raw) ? raw : new CapabilityError('PROVIDER_ERROR', { status: 0 });
    if (lastOpen || (e.details.outcomeUnknown && e.details.reason === 'BAD_RESPONSE')) throw open(e);
    // Nothing was created: the session is cancelled so it does not linger at the provider.
    await u.session.cancel().catch(() => undefined);
    throw certain(e);
  } finally {
    if (!u.stream.destroyed) u.stream.destroy();
  }
}
