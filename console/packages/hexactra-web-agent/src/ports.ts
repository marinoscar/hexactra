// The web as two ports (E50.4, epic E50 #970, decision record docs/decisions/web-search.md §1). The host binds them: a search provider
// registry (E50.5) and a server-side page reader over OutboundHttp (E50.6). This package never makes a request of its own.

/** One search result. `snippet` may be empty (an answer-type provider's citation). */
export interface WebSearchHit {
  title: string;
  url: string;
  snippet: string;
  publishedAt: string | null;
}

export interface WebSearchResult {
  /** A bounded id ('brave', 'tavily', 'exa', 'searxng', 'openai'), for the step and the span. Never a URL. */
  provider: string;
  /** Always present; may be empty. */
  hits: WebSearchHit[];
  /** Answer-type providers only (OpenAI, Perplexity): the answer, and the URLs it cites in the provider's order. */
  answer: { text: string; citations: string[] } | null;
}

export type WebFreshness = 'day' | 'week' | 'month' | 'year';

export interface WebSearchRequest {
  query: string;
  count: number;
  freshness: WebFreshness | null;
  site: string | null;
  signal: AbortSignal;
}

/** Searches the public web. Throws `WebToolError`, never an error carrying a provider's own text. */
export interface WebSearchPort {
  search(req: WebSearchRequest): Promise<WebSearchResult>;
}

export interface WebFetchRequest {
  url: string;
  maxChars: number;
  signal: AbortSignal;
  /** Absent or null: the answer is read as text, as before E57.22. Set: the answer may be kept as a file instead (see {@link WebSaveRequest}). */
  save?: WebSaveRequest | null;
}

/**
 * Keeping the answer of a read as a file (E57.22, #1156). `always`: the body is kept whatever it is. `not_text`: only a body that cannot
 * be read as text is kept; a page, a text file, JSON and a PDF are read as before. The reader streams the body into `to` after it ran
 * every one of its own checks (https, the address of every hop, the run's allowed sites): the sink never fetches anything.
 */
export interface WebSaveRequest {
  when: 'always' | 'not_text';
  to: WebSavePort;
}

/** One body on its way into storage. */
export interface WebSaveBody {
  /** The name the server gave (`Content-Disposition`) or the last part of the path. Third-party text: the sink sanitises it. */
  name: string;
  /** The address the body came from, after redirects: the file's origin. */
  url: string;
  /** The length the server announced; null when it announced none. */
  expectedSize: number | null;
  /** The bytes, in order. It throws a `WebToolError` when the connection breaks or the owner's Stop cancels the read. */
  body: AsyncIterable<Uint8Array>;
  signal: AbortSignal;
}

/** A stored file as the tool reports it: a handle, never a byte, a hash or a storage key. */
export interface WebSavedFile {
  id: string;
  /** What the model calls the file by in the file tools. */
  handle: string;
  /** The stored (sanitised) name. */
  name: string;
  size: number;
  /** The type the store sniffed from the content. */
  contentType: string;
  /** The one line that describes the file to the model, in the words every file tool uses (name, type, size, time left, origin). */
  line: string;
}

/**
 * Where a saved body goes (E57.22): the host binds it to its file store. This package does not import the files toolset. `save` throws a
 * `WebToolError`: `SAVE_TOO_LARGE`, `SAVE_NO_ROOM`, `SAVE_LIMIT_REACHED` or `SAVE_UNAVAILABLE` (nothing is stored then), or the error the
 * body itself threw.
 */
export interface WebSavePort {
  save(file: WebSaveBody): Promise<WebSavedFile>;
  /** Removes a file `save` stored in this run. Never throws. */
  discard(id: string): Promise<void>;
}

export interface WebPage {
  /** The address after redirects; the port checked every hop against the run's allowed sites (E50.6). */
  finalUrl: string;
  title: string | null;
  text: string;
  /** The text was cut at `maxChars`. */
  truncated: boolean;
  contentType: string;
  /** The body was kept as a file (`save` of the request) instead of being read: `text` is then empty. */
  file?: WebSavedFile | null;
}

/** Reads one public page as text, on the server: no sign-in, no scripts. Throws `WebToolError`. */
export interface WebFetchPort {
  fetch(req: WebFetchRequest): Promise<WebPage>;
}

export const WEB_TOOL_ERROR_CODES = [
  'NOT_CONFIGURED',
  'AUTH_REFUSED',
  'RATE_LIMITED',
  'QUOTA_EXCEEDED',
  'UNAVAILABLE',
  'BLOCKED',
  'NOT_ALLOWED',
  'UNSUPPORTED_TYPE',
  'TOO_LARGE',
  'LIMIT_REACHED',
  'ABORTED',
  // Keeping a body as a file (E57.22). Nothing is stored when one of these is thrown.
  'SAVE_TOO_LARGE',
  'SAVE_NO_ROOM',
  'SAVE_LIMIT_REACHED',
  'SAVE_UNAVAILABLE',
] as const;

export type WebToolErrorCode = (typeof WEB_TOOL_ERROR_CODES)[number];

/**
 * What a port throws. The code is a closed vocabulary; the tools turn it into a fixed sentence, so no provider text ever reaches the model.
 * The message is the code itself, on purpose.
 */
/**
 * Why a provider refused or failed, for diagnostics only (#1111): a closed list, never a provider's own words. The tools never show it to
 * the model; the Test report shows it so the owner can tell a refused key from a provider that is down.
 */
export const WEB_TOOL_ERROR_REASONS = ['invalid_key', 'not_in_plan', 'bad_request', 'server_error', 'bad_answer'] as const;
export type WebToolErrorReason = (typeof WEB_TOOL_ERROR_REASONS)[number];

export interface WebToolErrorOptions {
  retryAfterMs?: number;
  /** The provider's HTTP status, when it answered (100 to 599). */
  httpStatus?: number;
  reason?: WebToolErrorReason;
}

export class WebToolError extends Error {
  readonly code: WebToolErrorCode;
  readonly retryAfterMs?: number;
  readonly httpStatus?: number;
  readonly reason?: WebToolErrorReason;

  constructor(code: WebToolErrorCode, options: WebToolErrorOptions = {}) {
    super(code);
    this.name = 'WebToolError';
    this.code = code;
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
    if (options.httpStatus !== undefined && Number.isInteger(options.httpStatus) && options.httpStatus >= 100 && options.httpStatus <= 599) this.httpStatus = options.httpStatus;
    if (options.reason !== undefined && (WEB_TOOL_ERROR_REASONS as readonly string[]).includes(options.reason)) this.reason = options.reason;
  }
}

export function isWebToolError(e: unknown): e is WebToolError {
  return e instanceof WebToolError || (typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'WebToolError' && WEB_TOOL_ERROR_CODES.includes((e as { code?: unknown }).code as WebToolErrorCode));
}
