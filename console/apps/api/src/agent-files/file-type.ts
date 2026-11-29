// The content type of a file the agent holds (E57.2, #1135), sniffed from its first bytes. What a page, a provider or a
// sender says the type is, and the name's extension, are hints at most: the bytes decide. The file is never opened, parsed or
// run for this; only its first bytes are compared with known signatures (`magic-bytes.js`, a small table of signatures with no
// dependency).
//
// The rules:
//   1. The signatures the bytes match are the candidates. One container can hold several formats (a ZIP is also a `.docx`,
//      an `.xlsx`, a `.jar`): the name's extension may choose AMONG the candidates, never outside them.
//   2. No signature, but the bytes are text (valid UTF-8 or UTF-16 with a byte order mark, no control bytes): a text type.
//      Text has no signature, so the extension chooses among the text types (`.csv`, `.json`, `.md` ...); otherwise `text/plain`.
//      Bytes that begin like an HTML document are `text/html` whatever the name says.
//   3. Anything else, and an empty file, is `application/octet-stream`.
//   4. `mismatch` is true when the name's extension is one we know and the sniffed type is not one that extension stands for
//      (a PNG named `report.pdf`), so the UI and the agent can say so. A name with no extension, or one we do not know, is
//      never a mismatch.
import { filetypeinfo } from 'magic-bytes.js';

import { fileExtension } from './file-name';

/** How many leading bytes are sniffed. */
export const SNIFF_BYTES = 4100;
export const OCTET_STREAM = 'application/octet-stream';
export const TEXT_PLAIN = 'text/plain';

export interface SniffedType {
  /** The type the bytes say. */
  contentType: string;
  /** The name's extension stands for another type. */
  mismatch: boolean;
}

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const EXE = 'application/vnd.microsoft.portable-executable';

/** Types for signatures the library names without a media type. */
const TYPENAME_TYPES: Readonly<Record<string, string>> = {
  exe: EXE,
  crx: 'application/x-chrome-extension',
  msg: 'application/vnd.ms-outlook',
};

/** The text types an extension may choose when the bytes are text. */
const TEXT_EXTENSION_TYPES: Readonly<Record<string, string>> = {
  txt: TEXT_PLAIN,
  text: TEXT_PLAIN,
  log: TEXT_PLAIN,
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  json: 'application/json',
  html: 'text/html',
  htm: 'text/html',
  xml: 'application/xml',
  md: 'text/markdown',
  markdown: 'text/markdown',
  yaml: 'application/yaml',
  yml: 'application/yaml',
  ics: 'text/calendar',
  vcf: 'text/vcard',
  css: 'text/css',
  js: 'text/javascript',
  svg: 'image/svg+xml',
  eml: 'message/rfc822',
};

/**
 * What a known extension stands for. Used only for `mismatch` and to choose among the candidates the bytes allow; never to
 * set a type the bytes do not support.
 */
const EXTENSION_TYPES: Readonly<Record<string, readonly string[]>> = {
  ...Object.fromEntries(Object.entries(TEXT_EXTENSION_TYPES).map(([ext, type]) => [ext, [type]])),
  xml: ['application/xml', 'text/xml'],
  svg: ['image/svg+xml', 'application/xml'],
  html: ['text/html'],
  pdf: ['application/pdf'],
  png: ['image/png', 'image/apng'],
  apng: ['image/apng', 'image/png'],
  jpg: ['image/jpeg'],
  jpeg: ['image/jpeg'],
  gif: ['image/gif'],
  webp: ['image/webp'],
  bmp: ['image/bmp'],
  tif: ['image/tiff'],
  tiff: ['image/tiff'],
  ico: ['image/x-icon', 'image/vnd.microsoft.icon'],
  heic: ['image/heic', 'image/heif'],
  avif: ['image/avif'],
  zip: ['application/zip'],
  docx: [DOCX],
  xlsx: [XLSX],
  pptx: [PPTX],
  doc: ['application/msword'],
  xls: ['application/vnd.ms-excel'],
  ppt: ['application/vnd.ms-powerpoint'],
  msg: ['application/vnd.ms-outlook'],
  odt: ['application/vnd.oasis.opendocument.text'],
  ods: ['application/vnd.oasis.opendocument.spreadsheet'],
  odp: ['application/vnd.oasis.opendocument.presentation'],
  rtf: ['application/rtf', 'text/rtf'],
  epub: ['application/epub+zip'],
  jar: ['application/java-archive'],
  apk: ['application/vnd.android.package-archive'],
  gz: ['application/gzip'],
  tgz: ['application/gzip'],
  bz2: ['application/x-bzip2'],
  xz: ['application/x-xz'],
  '7z': ['application/x-7z-compressed'],
  rar: ['application/x-rar-compressed', 'application/vnd.rar'],
  tar: ['application/x-tar'],
  mp3: ['audio/mpeg'],
  wav: ['audio/wav', 'audio/x-wav'],
  ogg: ['audio/ogg', 'application/ogg', 'video/ogg'],
  flac: ['audio/flac', 'audio/x-flac'],
  m4a: ['audio/mp4', 'video/mp4', 'audio/x-m4a'],
  mp4: ['video/mp4'],
  mov: ['video/quicktime', 'video/mp4'],
  webm: ['video/webm'],
  mkv: ['video/x-matroska', 'video/webm'],
  avi: ['video/x-msvideo', 'video/avi'],
  exe: [EXE],
  dll: [EXE],
  msi: ['application/x-msi', 'application/msword'],
  crx: ['application/x-chrome-extension'],
  wasm: ['application/wasm'],
  sqlite: ['application/x-sqlite3', 'application/vnd.sqlite3'],
};

interface Candidate {
  type: string;
  extension: string;
}

function candidatesOf(head: Uint8Array): Candidate[] {
  let found: ReturnType<typeof filetypeinfo>;
  try {
    found = filetypeinfo(head);
  } catch {
    return [];
  }
  const out: Candidate[] = [];
  for (const f of found) {
    const type = f.mime ?? TYPENAME_TYPES[f.typename];
    if (type) out.push({ type, extension: (f.extension ?? f.typename).replace(/^\./, '').toLowerCase() });
  }
  return out;
}

const UTF8_BOM = [0xef, 0xbb, 0xbf];
const startsWith = (head: Uint8Array, bytes: number[]): boolean => bytes.every((b, i) => head[i] === b);

/** Whether the first bytes are text: UTF-16 with a byte order mark, or valid UTF-8 with no control byte but tab, line breaks, form feed and escape. */
export function looksLikeText(head: Uint8Array): boolean {
  if (head.length === 0) return false;
  if (startsWith(head, [0xff, 0xfe]) || startsWith(head, [0xfe, 0xff])) return head.length % 2 === 0 || head.length >= SNIFF_BYTES;
  for (const b of head) {
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d && b !== 0x0c && b !== 0x1b) return false;
    if (b === 0x7f) return false;
  }
  // The head may end inside a multi-byte character: up to three trailing bytes are left out before decoding.
  for (let trim = 0; trim <= 3 && trim < head.length; trim++) {
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(head.subarray(0, head.length - trim));
      return true;
    } catch {
      // try a shorter head
    }
    if (head.length < SNIFF_BYTES) break; // the whole file was read: it must decode as it is
  }
  return false;
}

function beginsLikeHtml(head: Uint8Array): boolean {
  const from = startsWith(head, UTF8_BOM) ? 3 : 0;
  const text = Buffer.from(head.subarray(from, from + 256)).toString('latin1').trimStart().toLowerCase();
  return text.startsWith('<!doctype html') || text.startsWith('<html');
}

/** Whether `contentType` is one the extension `ext` (lowercase, no dot) stands for; null when the extension is not one we know. */
export function extensionAllows(ext: string, contentType: string): boolean | null {
  const types = EXTENSION_TYPES[ext];
  return types ? types.includes(contentType) : null;
}

/** The type of a file from its first bytes (at most `SNIFF_BYTES` are looked at) and whether the name's extension disagrees. */
export function sniffFileType(head: Uint8Array, name: string): SniffedType {
  const bytes = head.length > SNIFF_BYTES ? head.subarray(0, SNIFF_BYTES) : head;
  const ext = fileExtension(name);
  let contentType = OCTET_STREAM;
  const candidates = candidatesOf(bytes);
  if (candidates.length > 0) {
    const allowed = EXTENSION_TYPES[ext] ?? [];
    contentType = (candidates.find((c) => c.extension === ext) ?? candidates.find((c) => allowed.includes(c.type)) ?? candidates[0]!).type;
  } else if (looksLikeText(bytes)) {
    contentType = beginsLikeHtml(bytes) ? 'text/html' : (TEXT_EXTENSION_TYPES[ext] ?? TEXT_PLAIN);
  }
  if (bytes.length === 0) return { contentType: OCTET_STREAM, mismatch: false };
  return { contentType, mismatch: extensionAllows(ext, contentType) === false };
}
