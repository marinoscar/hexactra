// Reading a stored file's text (E57.18, #1152): the one entry the rest of the API uses. It decides the extractor from the file's sniffed
// content type, reads at most the input limit of bytes out of storage, and hands them to a thread of its own (`worker-host.ts`), which
// is bounded in time and memory and has no network. The file is never opened by a program that could run it, and never written to disk.
//
// A file longer than the input limit: a text file is read up to the limit and the result says it was cut; a document (PDF, Word, Excel,
// HTML) cannot be parsed from its head alone and is refused (`TOO_LARGE_TO_READ`).
//
// At most `MAX_CONCURRENT` extractions run at a time in one API process; another waits its turn (and hears Stop while it waits), so many
// reads at once cannot hold many files in memory.
import type { Readable } from 'node:stream';

import { isTextLike, sourceKindOf } from './kinds';
import { DEFAULT_EXTRACT_LIMITS, ExtractError, type ExtractDebug, type ExtractLimits, type ExtractRange, type ExtractResult } from './types';
import { runExtraction } from './worker-host';

export const MAX_CONCURRENT = 2;

export interface FileToRead {
  /** The type the store sniffed from the file's bytes (#1135). */
  contentType: string;
  size: number;
  stream: Readable;
}

export interface ExtractFileTextInput {
  /** Opens the stored file. Called once, after a slot is free. What it throws is rethrown as it is (the store's own errors). */
  open: () => Promise<FileToRead>;
  range: ExtractRange;
  limits?: Partial<ExtractLimits>;
  signal: AbortSignal;
  /** For the tests: what the thread did. */
  onDebug?: (debug: ExtractDebug) => void;
}

let running = 0;
const waiting: (() => void)[] = [];

/** A turn among the parser threads of this process (`file_view`'s render thread takes the same turns). */
export async function slot(signal: AbortSignal): Promise<() => void> {
  if (signal.aborted) throw new ExtractError('ABORTED');
  if (running >= MAX_CONCURRENT) {
    await new Promise<void>((resolve, reject) => {
      const turn = () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = () => {
        const i = waiting.indexOf(turn);
        if (i >= 0) waiting.splice(i, 1);
        reject(new ExtractError('ABORTED'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      waiting.push(turn);
    });
  } else running += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    // The slot passes straight to the next in line, so the count never exceeds the limit.
    const next = waiting.shift();
    if (next) next();
    else running -= 1;
  };
}

/** The first `max` bytes of a stream; the stream is destroyed as soon as they are in (or it ends). */
export async function head(stream: Readable, max: number, signal: AbortSignal): Promise<{ bytes: Uint8Array; cut: boolean }> {
  const chunks: Buffer[] = [];
  let total = 0;
  let cut = false;
  const onAbort = () => stream.destroy();
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      const room = max - total;
      if (chunk.length > room) {
        if (room > 0) chunks.push(chunk.subarray(0, room));
        total = max;
        cut = true;
        break;
      }
      chunks.push(chunk);
      total += chunk.length;
    }
  } catch (e) {
    if (signal.aborted) throw new ExtractError('ABORTED');
    throw e;
  } finally {
    signal.removeEventListener('abort', onAbort);
    stream.destroy();
  }
  if (signal.aborted) throw new ExtractError('ABORTED');
  // One buffer of its own, so it can be handed to the thread without a copy there.
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.length;
  }
  return { bytes, cut };
}

/** The text of a part of a stored file. Throws `ExtractError` with a closed code; a store error from `open` is rethrown. */
export async function extractFileText(input: ExtractFileTextInput): Promise<ExtractResult> {
  const limits: ExtractLimits = { ...DEFAULT_EXTRACT_LIMITS, ...input.limits };
  const release = await slot(input.signal);
  try {
    const file = await input.open();
    const kind = sourceKindOf(file.contentType);
    if (!kind) {
      file.stream.destroy();
      throw new ExtractError('UNSUPPORTED_TYPE');
    }
    if (file.size > limits.maxInputBytes && !isTextLike(kind)) {
      file.stream.destroy();
      throw new ExtractError('TOO_LARGE_TO_READ');
    }
    const { bytes, cut } = await head(file.stream, limits.maxInputBytes, input.signal);
    if (cut && !isTextLike(kind)) throw new ExtractError('TOO_LARGE_TO_READ');
    return await runExtraction(bytes, { kind, range: input.range, truncated: cut }, limits, input.signal, input.onDebug);
  } finally {
    release();
  }
}
