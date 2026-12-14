// Call audio as streams (E64.19, #1522): the finished WAV file is assembled from the stored parts without ever holding more than one
// chunk of one part, and played back (with an HTTP Range) without reading the whole file. Bytes are streamed, never buffered.
import { Readable } from 'node:stream';

import { CALL_RECORDING_PART_BYTES, storedParts, wavHeader } from './call-recording-keys';

/** Silence written for a part that is missing, in chunks of this size. */
const SILENCE_CHUNK = 64 * 1024;

const asBuffer = (c: unknown): Buffer => (Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array));

/** The size part `n` of a recording holding `total` bytes of parts has. */
export function partSize(total: number, n: number): number {
  return Math.max(0, Math.min(CALL_RECORDING_PART_BYTES, total - n * CALL_RECORDING_PART_BYTES));
}

/**
 * The WAV file of a recording whose parts hold `total` bytes: the 44-byte header with the final sizes first, then each part in order,
 * opened only when the one before it has been read to its end (a pull stream: the consumer's pace is the backpressure). A part is cut
 * or padded with silence to its known size, and a missing part is silence, so the header always matches the bytes that follow.
 */
export async function* wavFromParts(total: number, openPart: (n: number) => Promise<Readable | null>): AsyncGenerator<Buffer> {
  yield wavHeader(total);
  for (let n = 0; n < storedParts(total); n++) {
    const want = partSize(total, n);
    let sent = 0;
    const part = await openPart(n).catch(() => null);
    if (part) {
      try {
        for await (const raw of part) {
          if (sent >= want) break;
          const chunk = asBuffer(raw);
          const piece = chunk.length > want - sent ? chunk.subarray(0, want - sent) : chunk;
          sent += piece.length;
          yield piece;
        }
      } finally {
        part.destroy();
      }
    }
    while (sent < want) {
      const n2 = Math.min(SILENCE_CHUNK, want - sent);
      sent += n2;
      yield Buffer.alloc(n2);
    }
  }
}

/** The bytes `start`..`end` (inclusive) of a stream, read as it arrives. */
export async function* sliceStream(src: Readable, start: number, end: number): AsyncGenerator<Buffer> {
  let pos = 0;
  try {
    for await (const raw of src) {
      const chunk = asBuffer(raw);
      const from = Math.max(0, start - pos);
      const to = Math.min(chunk.length, end + 1 - pos);
      pos += chunk.length;
      if (to > from) yield chunk.subarray(from, to);
      if (pos > end) break;
    }
  } finally {
    src.destroy();
  }
}

/** What the stream holds ahead of its reader, at most (bytes): the storage write pulls, the parts are read at its pace. */
export const WAV_STREAM_HIGH_WATER = 64 * 1024;

/** `wavFromParts` as a byte stream with a small buffer, for the storage write. */
export function wavStream(total: number, openPart: (n: number) => Promise<Readable | null>): Readable {
  return Readable.from(wavFromParts(total, openPart), { objectMode: false, highWaterMark: WAV_STREAM_HIGH_WATER });
}
