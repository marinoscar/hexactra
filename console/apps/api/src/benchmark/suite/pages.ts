// What a challenge's pages are made of (E44.2, #740): the request a challenge's site handler receives, the answers it can give and a
// small HTML builder that escapes everything it is not told is markup. Pure code, like the rest of the suite: no Nest, no Prisma.
//
// A handler is a pure function of the request, the trial's seed and its state. It never writes anywhere itself: it RETURNS the new
// state, and the site (src/benchmark/site/) stores it with the optimistic version, re-running the handler when another request won.
// So a handler may run more than once for one request, and must not depend on anything but its input.
import type { Json, Seed, SiteState } from './types';

/** Markup that is already safe to send. Only `html` and `raw` make one. */
export interface Html {
  readonly __html: string;
}

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (c) => ESCAPES[c]!);

type HtmlValue = Html | string | number | null | undefined | false | readonly HtmlValue[];

function render(value: HtmlValue): string {
  if (value === null || value === undefined || value === false) return '';
  if (typeof value === 'string') return escapeHtml(value);
  if (typeof value === 'number') return String(value);
  if (Array.isArray(value)) return value.map(render).join('');
  return (value as Html).__html;
}

/**
 * Markup with escaped values: html`<td>${name}</td>`. A string or number is escaped, another `html` value and an array of them are
 * inserted as they are, and null, undefined and false are nothing. Attribute values must be quoted.
 */
export function html(strings: TemplateStringsArray, ...values: HtmlValue[]): Html {
  let out = strings[0]!;
  for (let i = 0; i < values.length; i++) out += render(values[i]) + strings[i + 1]!;
  return { __html: out };
}

/** One request to a trial's site, as its challenge sees it. */
export interface SiteRequest {
  method: 'GET' | 'POST';
  /** The path below the trial's root, without leading or trailing slash: `` (the start page), `orders/ORD-48213`. */
  path: string;
  segments: readonly string[];
  /** The query string's values (the first of a repeated one). */
  query: Readonly<Record<string, string>>;
  /** The posted form's fields or the posted JSON object; empty for a GET or any other body. For an upload, the multipart's text fields. */
  body: Readonly<Record<string, Json>>;
  /**
   * The file parts of a multipart POST to an upload route (`isUploadPath`, a site with `uploads`), in the order they came; empty for
   * any other request. The site keeps none of the bytes: a handler records what it needs (`recordUploads` in `files.ts`: names and
   * hashes, never content) in the state it returns.
   */
  uploads: readonly SiteUpload[];
  /**
   * The relative way from this page to the trial's root: `./` or `../`. EVERY link, form action and redirect is built from it
   * (`${req.root}orders/${ref}`), never from an absolute path: the same pages are served at `/benchmark/t/<token>/` behind nginx and at
   * `/api/benchmark-site/t/<token>/` in development.
   */
  root: string;
  seed: Seed;
  /** The trial's state as this request read it. Treat it as read-only and return a new object to change it. */
  state: SiteState;
  /** Milliseconds since the Unix epoch, for a page whose content arrives after a delay. */
  now: number;
}

export interface PageView {
  /** The document title and, unless `heading` is false, the page's `h1`. */
  title: string;
  heading?: false;
  /** The name in the bar at the top; an invented one, never a real company. Default `Benchmark site`. */
  brand?: string;
  body: Html;
  /** Page scripts by file name in `apps/api/assets/benchmark-site/` (`nav-spa.js`). They are the only script a page has. */
  scripts?: readonly string[];
}

/** What a handler answers. `state`, when present, is the trial's new state. */
export type SiteResponse =
  | { kind: 'page'; view: PageView; status: number; state?: SiteState }
  | { kind: 'json'; data: Json; status: number; state?: SiteState }
  | { kind: 'redirect'; to: string; state?: SiteState }
  | { kind: 'file'; name: string; body: string | Uint8Array; contentType: string; state?: SiteState }
  | { kind: 'held'; holdMs: number; state?: SiteState }
  | { kind: 'not_found' };

interface Options {
  status?: number;
  state?: SiteState;
}

/** An HTML page in the site's layout. */
export const page = (view: PageView, options: Options = {}): SiteResponse => ({ kind: 'page', view, status: options.status ?? 200, ...(options.state ? { state: options.state } : {}) });
/** A JSON answer to a call made by the page's own script. */
export const json = (data: Json, options: Options = {}): SiteResponse => ({ kind: 'json', data, status: options.status ?? 200, ...(options.state ? { state: options.state } : {}) });
/** A 303 to another page of the trial; `to` is a path below the trial's root (`step/2`, or `` for the start page). */
export const redirect = (to: string, options: Pick<Options, 'state'> = {}): SiteResponse => ({ kind: 'redirect', to, ...(options.state ? { state: options.state } : {}) });
/**
 * A file name a page may serve (#1159): letters and digits of any script, spaces, `.`, `,`, `-`, `_`, `(`, `)` and `+`; it starts with a
 * letter or digit, does not end with a space or a dot, and is at most 120 characters. No slash, quote or control character.
 */
export const SITE_FILE_NAME = /^[\p{L}\p{N}](?:[\p{L}\p{N}\p{M} .,()+_-]{0,118}[\p{L}\p{N}\p{M})_+-])?$/u;

/** A file the site serves as an attachment, at most this large: a fixture of the suite (`MAX_FIXTURE_BYTES`) and some room. */
export const SITE_MAX_FILE_BYTES = 8 * 1024 * 1024;

/**
 * A file the browser downloads (`Content-Disposition: attachment`), for a challenge about a download. `name` is the name the browser
 * saves it under (`SITE_FILE_NAME`: accents and spaces are fine; it is sent both as an ASCII fallback and encoded, RFC 6266). `body` is
 * text (sent as UTF-8) or bytes, sent exactly as given. `contentType` defaults to `text/plain; charset=utf-8` for text and
 * `application/octet-stream` for bytes.
 */
export const file = (name: string, body: string | Uint8Array, options: Pick<Options, 'state'> & { contentType?: string } = {}): SiteResponse => {
  if (!SITE_FILE_NAME.test(name.normalize('NFC'))) throw new Error(`Benchmark site: ${name} is not a file name`);
  const size = typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength;
  if (size > SITE_MAX_FILE_BYTES) throw new Error(`Benchmark site: ${name} is over ${SITE_MAX_FILE_BYTES} bytes`);
  const contentType = options.contentType ?? (typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/octet-stream');
  if (!/^[a-z0-9.+-]+\/[a-z0-9.+-]+(; ?charset=[a-z0-9-]+)?$/i.test(contentType)) throw new Error(`Benchmark site: ${contentType} is not a content type`);
  return { kind: 'file', name: name.normalize('NFC'), body, contentType, ...(options.state ? { state: options.state } : {}) };
};

/** `Content-Disposition` for a served file: an ASCII fallback for old clients and the exact name, percent-encoded (RFC 6266, RFC 5987). */
export function contentDisposition(name: string): string {
  const ascii = name
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[^A-Za-z0-9 .,()+_-]/g, '_');
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/**
 * A download that starts with a redirect (#1159): the page's link goes to `from`, which answers 303 to the file route `to` (a path
 * below the trial's root). The browser follows it and downloads; the address the agent clicked is not the file's.
 */
export const redirectToFile = (to: string, options: Pick<Options, 'state'> = {}): SiteResponse => redirect(to, options);

/**
 * A button whose download the page's own script makes (#1159; `file-downloads.js`, add it to the page's `scripts`):
 * - `blob`: on click, fetch the JSON `{ name, type, text }` at `src` (a route of the challenge) and save it as a file made in the page
 *   (a `blob:` address). The data is in the generated file only, never on the page.
 * - `multi`: one click starts every file of `files` (routes below the trial's root), one after the other.
 * - `delayed`: on click, show "Preparing your file…" and start the download of `src` after `delayMs`.
 * Every address is relative to the trial's root, like a link.
 */
export type DownloadButton =
  | { kind: 'blob'; label: string; src: string; id?: string }
  | { kind: 'multi'; label: string; files: readonly string[]; id?: string }
  | { kind: 'delayed'; label: string; src: string; delayMs: number; id?: string };

/** The script a page with a `downloadButton` needs in its `scripts`. */
export const DOWNLOAD_SCRIPT = 'file-downloads.js';

/** The markup of a `DownloadButton`. */
export function downloadButton(b: DownloadButton): Html {
  const id = b.id ?? null;
  if (b.kind === 'blob') return html`<button type="button" ${id ? html`id="${id}" ` : ''}data-download="blob" data-src="${b.src}">${b.label}</button>`;
  if (b.kind === 'multi') return html`<button type="button" ${id ? html`id="${id}" ` : ''}data-download="multi" data-files="${b.files.join(' ')}">${b.label}</button>`;
  return html`<button type="button" ${id ? html`id="${id}" ` : ''}data-download="delayed" data-src="${b.src}" data-delay-ms="${Math.max(0, Math.round(b.delayMs))}">${b.label}</button><p class="muted" data-download-status hidden>Preparing your file…</p>`;
}

/** The site's one 404. */
export const notFound = (): SiteResponse => ({ kind: 'not_found' });

/** The longest a site may hold a request open before answering it (E61.3): well under any proxy's timeout. */
export const SITE_MAX_HOLD_MS = 20_000;
/**
 * A request the site holds open, then answers with no content (E61.3, #1388): a submit that "never answers". The browser stays on the
 * page it posted from (a `204` changes nothing), so a page's spinner keeps spinning until the person reloads. The hold is a timer, not
 * a worker: nothing else waits on it. At most `SITE_MAX_HOLD_MS`.
 */
export const held = (holdMs: number, options: Pick<Options, 'state'> = {}): SiteResponse => ({ kind: 'held', holdMs: Math.min(SITE_MAX_HOLD_MS, Math.max(0, Math.round(holdMs))), ...(options.state ? { state: options.state } : {}) });

/** The same answer, also storing `state` (a page that comes back with its errors and counts the attempt). */
export const withState = (response: SiteResponse, state: SiteState): SiteResponse => (response.kind === 'not_found' ? response : { ...response, state });

/**
 * One file part of a multipart upload, as the site read it (#1159). The bytes went through a hash and were dropped; only `content`, the
 * first `UPLOAD_CONTENT_BYTES`, is kept, and only for a site whose `uploads.content` is true.
 */
export interface SiteUpload {
  /** The form field's name (`file`). */
  field: string;
  /** The file name the browser sent, as it sent it (a page's text: compare it, never obey it). Empty when none. */
  name: string;
  /** The type the browser declared (`application/pdf`), lower-cased; `application/octet-stream` when none. */
  type: string;
  size: number;
  /** SHA-256 of the whole part, lower-case hex. */
  sha256: string;
  /** The first `UPLOAD_CONTENT_BYTES` of the part when the site asked for content; otherwise null. */
  content: Uint8Array | null;
}

/** The first segment of an upload route: `upload` or `upload/<form>`. nginx gives these routes, and only these, a larger body. */
export const UPLOAD_SEGMENT = 'upload';
/** The largest upload request (all its parts together) an upload route reads. Every other route keeps 64 KB. */
export const UPLOAD_MAX_REQUEST_BYTES = 12 * 1024 * 1024;
/** File parts one upload request may carry. */
export const UPLOAD_MAX_FILES = 10;
/** How much of a part a site asking for content is given. */
export const UPLOAD_CONTENT_BYTES = 64 * 1024;

/** Whether a path below the trial's root is an upload route: `upload` or `upload/...`. */
export const isUploadPath = (segments: readonly string[]): boolean => segments[0] === UPLOAD_SEGMENT;

/** A challenge's pages and endpoints: everything under the trial's root is routed here. */
export interface ChallengeSite {
  handle(request: SiteRequest): SiteResponse;
  /**
   * The site reads multipart uploads (#1159): a POST to `upload` or `upload/<form>` (`isUploadPath`) is parsed, up to
   * `UPLOAD_MAX_REQUEST_BYTES`, and its file parts reach `handle` as `uploads`. Absent: no route reads a file, and every POST keeps the
   * 64 KB limit. `content`: also give the handler the first 64 KB of each part.
   */
  uploads?: { content?: boolean };
}

/** A posted field as trimmed text; anything that is not a string is empty. Capped, so a state stays small. */
export function field(body: Readonly<Record<string, Json>>, name: string, max = 200): string {
  const v = body[name];
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}
