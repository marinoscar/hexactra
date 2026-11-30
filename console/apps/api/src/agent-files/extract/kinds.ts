// Which extractor reads a stored file (E57.18, #1152): decided from the content type the store sniffed from the file's bytes (#1135),
// never from its name. (A ZIP is a Word or Excel type only when its bytes are a ZIP and its extension says so; the extractor then checks
// that the archive really holds a document.)
import type { ResultKind, SourceKind } from './types';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const BY_TYPE: Readonly<Record<string, SourceKind>> = {
  'text/plain': 'text',
  'text/csv': 'csv',
  'text/tab-separated-values': 'csv',
  'application/json': 'json',
  'application/xml': 'xml',
  'text/xml': 'xml',
  'text/markdown': 'markdown',
  'application/yaml': 'text',
  'text/calendar': 'text',
  'text/vcard': 'text',
  'message/rfc822': 'text',
  'text/html': 'html',
  'application/pdf': 'pdf',
  [DOCX]: 'docx',
  [XLSX]: 'xlsx',
  // The old binary Office formats: not read. They are looked at only to tell a password-protected document from an old one.
  'application/msword': 'legacy_office',
  'application/vnd.ms-excel': 'legacy_office',
  'application/vnd.ms-powerpoint': 'legacy_office',
  'application/x-msi': 'legacy_office',
  'application/x-cfb': 'legacy_office',
  // Bytes with no signature that are not UTF-8: the extractor decides whether they are text in an older encoding.
  'application/octet-stream': 'unknown',
};

/** The extractor for a sniffed content type; null when nothing reads it (`UNSUPPORTED_TYPE`). */
export function sourceKindOf(contentType: string): SourceKind | null {
  const t = String(contentType ?? '').toLowerCase().split(';')[0]!.trim();
  return Object.prototype.hasOwnProperty.call(BY_TYPE, t) ? BY_TYPE[t]! : null;
}

/** Kinds whose head can be read alone: a longer file is cut at the input limit instead of refused. */
export const isTextLike = (kind: SourceKind): boolean => kind === 'text' || kind === 'csv' || kind === 'json' || kind === 'xml' || kind === 'markdown' || kind === 'unknown';

export function resultKindOf(kind: SourceKind): ResultKind {
  if (kind === 'docx') return 'word';
  if (kind === 'xlsx') return 'excel';
  if (kind === 'legacy_office' || kind === 'unknown') return 'text';
  return kind;
}
