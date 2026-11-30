// Plain text out of bytes (E57.18, #1152): text, CSV, TSV, JSON, XML, Markdown, logs. The text is returned as it is written (a CSV keeps
// its rows, JSON and XML keep their marks); nothing is parsed, so nothing in it is resolved or fetched.
//
// The encoding is detected from the bytes: a byte order mark; else valid UTF-8; else UTF-16 without a mark (every other byte is zero);
// else Windows-1252, the usual encoding of an older export. Decoding is streamed and stops as soon as the caller's window is full.
import { TextWindow } from './window';

const CHUNK = 64 * 1024;
const PROBE = 256 * 1024;

export type TextEncoding = 'utf-8' | 'utf-16le' | 'utf-16be' | 'windows-1252';

function validUtf8(bytes: Uint8Array, whole: boolean): boolean {
  // A probe may end inside a character: up to three trailing bytes are left out.
  for (let trim = 0; trim <= (whole ? 0 : 3) && trim <= bytes.length; trim++) {
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytes.length - trim));
      return true;
    } catch {
      // try a shorter probe
    }
  }
  return false;
}

/** The encoding of `bytes` and how many leading bytes are its byte order mark. */
export function detectEncoding(bytes: Uint8Array): { encoding: TextEncoding; bom: number } {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return { encoding: 'utf-8', bom: 3 };
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return { encoding: 'utf-16le', bom: 2 };
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return { encoding: 'utf-16be', bom: 2 };
  const probe = bytes.subarray(0, PROBE);
  if (validUtf8(probe, probe.length === bytes.length) && !probe.includes(0)) return { encoding: 'utf-8', bom: 0 };
  const head = bytes.subarray(0, 4096);
  let even = 0;
  let odd = 0;
  for (let i = 0; i < head.length; i++) {
    if (head[i] === 0) {
      if (i % 2 === 0) even += 1;
      else odd += 1;
    }
  }
  if (head.length >= 4 && odd > head.length / 4 && even < head.length / 32) return { encoding: 'utf-16le', bom: 0 };
  if (head.length >= 4 && even > head.length / 4 && odd < head.length / 32) return { encoding: 'utf-16be', bom: 0 };
  return { encoding: 'windows-1252', bom: 0 };
}

/**
 * Whether bytes with no known signature are text in an older encoding: no control byte but tab, line ends, form feed and escape in the
 * first bytes (UTF-16 without a mark is recognised by its zero bytes). A binary file fails this within a few bytes.
 */
export function looksLikeLegacyText(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false;
  const { encoding } = detectEncoding(bytes);
  if (encoding === 'utf-16le' || encoding === 'utf-16be') return bytes.length % 2 === 0 || bytes.length > 8192;
  const head = bytes.subarray(0, 8192);
  for (const b of head) {
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d && b !== 0x0c && b !== 0x1b) return false;
    if (b === 0x7f) return false;
  }
  return true;
}

/** Decodes `bytes` piece by piece into `emit`, until `done()` says enough. */
export function decodeInto(bytes: Uint8Array, encoding: string, bom: number, emit: (text: string) => void, done: () => boolean): void {
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(encoding, { ignoreBOM: false });
  } catch {
    decoder = new TextDecoder('utf-8');
  }
  for (let at = bom; at < bytes.length && !done(); at += CHUNK) {
    const end = Math.min(at + CHUNK, bytes.length);
    emit(decoder.decode(bytes.subarray(at, end), { stream: end < bytes.length }));
  }
}

export function extractPlainText(bytes: Uint8Array, window: TextWindow): void {
  const { encoding, bom } = detectEncoding(bytes);
  decodeInto(bytes, encoding, bom, (t) => window.push(t), () => window.full);
}
