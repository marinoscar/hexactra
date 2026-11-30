// Reading a ZIP archive that claims to be a Word or Excel file (E57.18, #1152), without trusting anything it says about itself.
//
// Only the central directory is read up front; an entry is inflated only when a reader asks for it by name, as a stream, so a reader
// that has what it needs stops and the rest is never expanded. The guards, in the order they apply:
//   * before anything is inflated: the number of entries, the sizes the directory declares in total, an entry that says it is encrypted
//     (`PASSWORD_PROTECTED`), and an entry whose declared expansion ratio is that of a bomb;
//   * while inflating: an entry that produces more than it declared is refused at that byte (a directory that lies), and all entries
//     together may produce no more than a fixed number of bytes.
// Inflation is Node's zlib (raw deflate); stored entries are sliced. No other method is read. Nothing is written to disk, no path of an
// entry is ever used as a path, and an entry is never executed.
import { createInflateRaw } from 'node:zlib';

import { ExtractError, PARSE_LIMITS } from './types';

export interface ZipEntry {
  name: string;
  encrypted: boolean;
  method: number;
  compressedSize: number;
  size: number;
  offset: number;
}

const EOCD = 0x06054b50;
const EOCD64_LOCATOR = 0x07064b50;
const EOCD64 = 0x06064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const INFLATE_CHUNK = 64 * 1024;

const bad = (): never => {
  throw new ExtractError('PARSE_FAILED');
};

export class ZipArchive {
  readonly entries = new Map<string, ZipEntry>();
  /** The names inflated so far, in order (the tests read it: a macro or an external part is never among them). */
  readonly read: string[] = [];
  private inflated = 0;
  private readonly view: DataView;

  constructor(private readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.readDirectory();
  }

  private u16(at: number): number {
    if (at < 0 || at + 2 > this.bytes.length) return bad();
    return this.view.getUint16(at, true);
  }
  private u32(at: number): number {
    if (at < 0 || at + 4 > this.bytes.length) return bad();
    return this.view.getUint32(at, true);
  }
  private u64(at: number): number {
    if (at < 0 || at + 8 > this.bytes.length) return bad();
    const v = this.view.getBigUint64(at, true);
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) return bad();
    return Number(v);
  }

  private readDirectory(): void {
    const n = this.bytes.length;
    if (n < 22) bad();
    let eocd = -1;
    for (let at = n - 22; at >= Math.max(0, n - 22 - 0xffff); at--) {
      if (this.view.getUint32(at, true) === EOCD) {
        eocd = at;
        break;
      }
    }
    if (eocd < 0) bad();
    let count = this.u16(eocd + 10);
    let dirSize = this.u32(eocd + 12);
    let dirOffset = this.u32(eocd + 16);
    if (count === 0xffff || dirSize === 0xffffffff || dirOffset === 0xffffffff) {
      const locator = eocd - 20;
      if (locator < 0 || this.u32(locator) !== EOCD64_LOCATOR) bad();
      const at = this.u64(locator + 8);
      if (this.u32(at) !== EOCD64) bad();
      count = this.u64(at + 32);
      dirSize = this.u64(at + 40);
      dirOffset = this.u64(at + 48);
    }
    if (count > PARSE_LIMITS.zipMaxEntries) throw new ExtractError('TOO_LARGE_TO_READ');
    if (dirOffset + dirSize > n) bad();
    let at = dirOffset;
    let declared = 0;
    for (let i = 0; i < count; i++) {
      if (this.u32(at) !== CENTRAL) bad();
      const flags = this.u16(at + 8);
      const method = this.u16(at + 10);
      let compressedSize = this.u32(at + 20);
      let size = this.u32(at + 24);
      const nameLen = this.u16(at + 28);
      const extraLen = this.u16(at + 30);
      const commentLen = this.u16(at + 32);
      let offset = this.u32(at + 42);
      const nameStart = at + 46;
      if (nameStart + nameLen + extraLen + commentLen > n) bad();
      const name = Buffer.from(this.bytes.subarray(nameStart, nameStart + nameLen)).toString('utf8');
      // ZIP64: the real sizes are in the extra field, in this order, each present only when its 32-bit field is all ones.
      let x = nameStart + nameLen;
      const extraEnd = x + extraLen;
      while (x + 4 <= extraEnd) {
        const id = this.u16(x);
        const len = this.u16(x + 2);
        if (id === 0x0001) {
          let p = x + 4;
          if (size === 0xffffffff) {
            size = this.u64(p);
            p += 8;
          }
          if (compressedSize === 0xffffffff) {
            compressedSize = this.u64(p);
            p += 8;
          }
          if (offset === 0xffffffff) offset = this.u64(p);
        }
        x += 4 + len;
      }
      declared += size;
      if (declared > PARSE_LIMITS.zipMaxDeclaredBytes) throw new ExtractError('TOO_LARGE_TO_READ');
      // Two entries of one name: readers disagree on which one counts, so neither is read.
      if (this.entries.has(name)) bad();
      this.entries.set(name, { name, encrypted: (flags & 0x1) !== 0, method, compressedSize, size, offset });
      at = extraEnd + commentLen;
    }
    for (const e of this.entries.values()) if (e.encrypted) throw new ExtractError('PASSWORD_PROTECTED');
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  /** The bytes of one entry, inflated piece by piece. Stopping the iteration stops the inflation. */
  async *open(name: string): AsyncGenerator<Buffer> {
    const e = this.entries.get(name);
    if (!e) return bad();
    if (e.method !== 0 && e.method !== 8) bad();
    if (e.size >= PARSE_LIMITS.zipRatioFromBytes && e.size / Math.max(1, e.compressedSize) > PARSE_LIMITS.zipRatioMax) throw new ExtractError('TOO_LARGE_TO_READ');
    if (this.u32(e.offset) !== LOCAL) bad();
    const start = e.offset + 30 + this.u16(e.offset + 26) + this.u16(e.offset + 28);
    if (start + e.compressedSize > this.bytes.length) bad();
    const data = this.bytes.subarray(start, start + e.compressedSize);
    this.read.push(name);
    let produced = 0;
    const count = (len: number): void => {
      produced += len;
      this.inflated += len;
      if (produced > e.size) bad();
      if (this.inflated > PARSE_LIMITS.zipMaxInflatedBytes) throw new ExtractError('TOO_LARGE_TO_READ');
    };
    if (e.method === 0) {
      for (let at = 0; at < data.length; at += INFLATE_CHUNK) {
        const piece = Buffer.from(data.buffer, data.byteOffset + at, Math.min(INFLATE_CHUNK, data.length - at));
        count(piece.length);
        yield piece;
      }
      return;
    }
    const inflate = createInflateRaw({ chunkSize: INFLATE_CHUNK });
    // The compressed bytes are fed a piece at a time, only as the reader asks for more.
    let fed = 0;
    const feed = (): void => {
      while (fed < data.length) {
        const piece = Buffer.from(data.buffer, data.byteOffset + fed, Math.min(INFLATE_CHUNK, data.length - fed));
        fed += piece.length;
        if (!inflate.write(piece)) {
          inflate.once('drain', feed);
          return;
        }
      }
      inflate.end();
    };
    feed();
    try {
      for await (const chunk of inflate as AsyncIterable<Buffer>) {
        count(chunk.length);
        yield chunk;
      }
    } catch (err) {
      if (err instanceof ExtractError) throw err;
      return bad();
    } finally {
      inflate.destroy();
    }
  }
}

/** Opens `bytes` as an archive. Not a ZIP: `PARSE_FAILED`. */
export function openZip(bytes: Uint8Array): ZipArchive {
  if (bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) return bad();
  return new ZipArchive(bytes);
}
