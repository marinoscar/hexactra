// Call audio is assembled and played as streams (E64.19, #1522): never more than one part's chunk at a time, a part opened only when
// the one before it ended, the reader's pace is the writer's (backpressure), and no `Buffer.concat` over the parts.
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { CALL_RECORDING_PART_BYTES, WAV_HEADER_BYTES } from './call-recording-keys';
import { partSize, sliceStream, wavFromParts, wavStream, WAV_STREAM_HIGH_WATER } from './call-audio-stream';

const CHUNK = 16 * 1024;
const PART = CALL_RECORDING_PART_BYTES;

/** A fake store's part reads: streams of CHUNK-sized chunks, tracking how many are open at once. */
function parts(total: number, opts: { missing?: number[] } = {}) {
  const track = { open: 0, maxOpen: 0, opened: [] as number[], produced: 0 };
  const openPart = async (n: number): Promise<Readable | null> => {
    if (opts.missing?.includes(n)) return null;
    track.opened.push(n);
    const size = partSize(total, n);
    async function* gen() {
      track.open++;
      track.maxOpen = Math.max(track.maxOpen, track.open);
      try {
        for (let sent = 0; sent < size; sent += CHUNK) {
          const len = Math.min(CHUNK, size - sent);
          track.produced += len;
          yield Buffer.alloc(len, (n % 250) + 1);
        }
      } finally {
        track.open--;
      }
    }
    return Readable.from(gen(), { objectMode: false, highWaterMark: CHUNK });
  };
  return { openPart, track };
}

/** A slow storage write that records the biggest chunk it got and how far the source ran ahead of it. */
function slowSink(track: { produced: number }) {
  const seen = { bytes: 0, maxChunk: 0, maxAhead: 0, out: [] as Buffer[] };
  const sink = new Writable({
    highWaterMark: CHUNK,
    write(chunk: Buffer, _enc, done) {
      seen.bytes += chunk.length;
      seen.maxChunk = Math.max(seen.maxChunk, chunk.length);
      seen.maxAhead = Math.max(seen.maxAhead, track.produced - seen.bytes);
      seen.out.push(chunk.subarray(0, Math.min(chunk.length, 64)));
      setImmediate(done);
    },
  });
  return { sink, seen };
}

describe('the WAV file is streamed from the parts (E64.19)', () => {
  it('holds at most one part chunk at a time, opens a part only after the last one ended, and never concatenates the parts', async () => {
    const total = PART * 6 + 1000;
    const { openPart, track } = parts(total);
    const concat = jest.spyOn(Buffer, 'concat');
    const { sink, seen } = slowSink(track);
    await pipeline(wavStream(total, openPart), sink);
    expect(seen.bytes).toBe(WAV_HEADER_BYTES + total);
    expect(track.opened).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(track.maxOpen).toBe(1);
    // The reader's pace is the writer's: the parts never ran far ahead of the storage write (far less than one part).
    expect(seen.maxAhead).toBeLessThanOrEqual(WAV_STREAM_HIGH_WATER + 4 * CHUNK);
    expect(seen.maxAhead).toBeLessThan(PART);
    expect(seen.maxChunk).toBeLessThanOrEqual(WAV_STREAM_HIGH_WATER);
    // No Buffer.concat of the audio (a concat over parts would be at least one part long).
    expect(concat.mock.calls.every(([list]) => (list as Buffer[]).reduce((n, b) => n + b.length, 0) < PART)).toBe(true);
    concat.mockRestore();
  });

  it('writes the header with the final sizes first; a missing part is silence, so the sizes still match', async () => {
    const total = PART * 2 + 640;
    const { openPart } = parts(total, { missing: [1] });
    const chunks: Buffer[] = [];
    for await (const c of wavFromParts(total, openPart)) chunks.push(c);
    const header = chunks[0]!;
    expect(header.length).toBe(WAV_HEADER_BYTES);
    expect(header.readUInt32LE(4)).toBe(36 + total);
    expect(header.readUInt32LE(40)).toBe(total);
    expect(chunks.slice(1).reduce((n, c) => n + c.length, 0)).toBe(total);
    // Part 1 is silence.
    let pos = 0;
    for (const c of chunks.slice(1)) {
      if (pos >= PART && pos < PART * 2) expect(c.every((b) => b === 0)).toBe(true);
      pos += c.length;
    }
  });

  it('a part longer than its size is cut; a shorter one is padded', async () => {
    const total = PART + 100;
    const openPart = async (n: number) => Readable.from([Buffer.alloc(n === 0 ? PART + 50 : 10, 7)]);
    let n = 0;
    for await (const c of wavFromParts(total, openPart)) n += c.length;
    expect(n).toBe(WAV_HEADER_BYTES + total);
  });
});

describe('sliceStream', () => {
  it('reads a range as it arrives', async () => {
    const src = Readable.from([Buffer.from('abcd'), Buffer.from('efgh'), Buffer.from('ijkl')]);
    const out: Buffer[] = [];
    for await (const c of sliceStream(src, 3, 8)) out.push(c);
    expect(out.map((b) => b.toString()).join('')).toBe('defghi');
  });
});
