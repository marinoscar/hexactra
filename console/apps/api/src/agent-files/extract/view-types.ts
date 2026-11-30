// The types of the file page renderer (E58.18, #1247): what the API process asks its render thread for (`file_view`), and what comes back.
// Imported by both sides; it holds no code that touches a file.

/** What a stored file is rendered as, decided from its sniffed content type (`viewKindOf`), never from its name. */
export type ViewSourceKind = 'pdf' | 'png' | 'jpeg' | 'gif' | 'webp';

const BY_TYPE: Readonly<Record<string, ViewSourceKind>> = {
  'application/pdf': 'pdf',
  'image/png': 'png',
  'image/apng': 'png',
  'image/jpeg': 'jpeg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

/** The renderer for a sniffed content type; null when nothing shows it (`NOT_VIEWABLE`). */
export function viewKindOf(contentType: string): ViewSourceKind | null {
  const t = String(contentType ?? '').toLowerCase().split(';')[0]!.trim();
  return Object.prototype.hasOwnProperty.call(BY_TYPE, t) ? BY_TYPE[t]! : null;
}

export interface ViewRequest {
  kind: ViewSourceKind;
  /** From 1, both included. */
  pageFrom: number;
  pageTo: number;
  /** False: no picture is made, only the text layer. */
  images: boolean;
  /** The longest edge of a picture, in pixels, and the most bytes one may have. */
  maxEdge: number;
  maxBytes: number;
  /** The most characters of one page's text layer. */
  pageChars: number;
}

export interface ViewImage {
  mime: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif';
  base64: string;
  width: number;
  height: number;
}

export interface ViewPage {
  page: number;
  image: ViewImage | null;
  text: string | null;
}

export interface ViewResult {
  kind: 'pdf' | 'image';
  total: number;
  pages: ViewPage[];
}

/** The closed codes a render ends on. `ABORTED` is the owner's Stop; `RENDERER_UNAVAILABLE` is ours, never the file's. */
export const VIEW_CODES = ['NOT_VIEWABLE', 'TOO_LARGE_TO_VIEW', 'VIEW_FAILED', 'PASSWORD_PROTECTED', 'RENDERER_UNAVAILABLE', 'ABORTED'] as const;
export type ViewCode = (typeof VIEW_CODES)[number];

/** What the renderer throws. The message is the code: no text of a file or of a renderer travels with it. */
export class ViewError extends Error {
  readonly code: ViewCode;
  /** With `RENDERER_UNAVAILABLE`: the internal error's name, for the log. Never a message. */
  readonly failure?: string;
  constructor(code: ViewCode, failure?: string) {
    super(code);
    this.name = 'ViewError';
    this.code = code;
    if (failure) this.failure = failure;
  }
}

export const isViewError = (e: unknown): e is ViewError =>
  e instanceof ViewError || (typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'ViewError' && VIEW_CODES.includes((e as { code?: ViewCode }).code as ViewCode));

/** What the thread did, for the tests: how many calls out of the thread it refused. */
export interface ViewDebug {
  blockedCalls: number;
  failure?: string;
}

export type ViewAnswer = { ok: true; result: ViewResult; debug: ViewDebug } | { ok: false; code: ViewCode; debug: ViewDebug };

/** The name of an internal error, safe to log: its `code` or its `name`, letters, digits and `_` only. Never its message. */
export function errorName(e: unknown): string {
  const o = (typeof e === 'object' && e !== null ? e : {}) as { code?: unknown; name?: unknown };
  const pick = typeof o.code === 'string' && o.code ? o.code : typeof o.name === 'string' && o.name ? o.name : 'unknown';
  return pick.replace(/[^A-Za-z0-9_]/g, '').slice(0, 64) || 'unknown';
}
