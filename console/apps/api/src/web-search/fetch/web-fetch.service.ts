// web_fetch in the host (E50.6, #976): the binding of `WebFetchPort`. It reads ONE public page from the console server and returns its
// readable text. A server that fetches any address it is given is the classic SSRF primitive, so these rules are the point:
//
//   * `https` only, no user name or password in the address, port 443 or 8443 only; `localhost`, a loopback, private, link-local,
//     carrier-grade NAT or cloud metadata address is refused at every hop, in every environment (the development conveniences of
//     `OutboundHttp` never apply here).
//   * Through `OutboundHttp`: every address the name resolves to is checked, and the connection goes to the address that was checked
//     (pinned: a second DNS answer cannot move it). `OutboundHttp` never follows a redirect: this service follows up to 5 itself and
//     runs every check on each hop, the run's allowed sites included (the callback of the tool's context). A hop that fails one ends
//     the call with `BLOCKED` (the address) or `NOT_ALLOWED` (the run's sites), before any byte is sent to it.
//   * A fixed User-Agent naming Hexactra and its version, nothing of the user. No cookie is sent or kept, no Authorization, no referrer.
//   * 15 s for the whole call, every hop included; the run's Stop (`signal`) cancels it. At most 5 MB read (`TOO_LARGE`).
//   * 401, 403, 429 and a known bot-check page (`challenge.ts`) are `BLOCKED`: the tool says to open the page in the browser.
//   * `robots.txt` is not read: one page read because the owner's agent asked for it is a user-initiated read, like the browser's; there
//     is no crawling (decision record docs/decisions/web-search.md, "Implementation notes (E50.6)").
//
// Keeping a file (E57.22, #1156): a request with `save` may end with the body in the agent file store instead of text. Every rule above
// holds unchanged, because it is the same loop: the hop checks run before any byte is asked for, the body is asked for only from the
// final hop, and no cookie or credential is sent. What differs: the body is read as a stream and handed to the request's sink (the
// file store, bound by the runner host), which counts the bytes against the save limit and stops at the first byte over it; the
// 15 s deadline covers the redirects and the headers, and the body then has `saveDeadlineMs` (10 minutes); a saved body is never
// cached and never parsed here. A body that is read as text (a page, text, JSON, a PDF without `save: true`) keeps the 5 MB cap.
//
// The text is data for the model, read only inside the tool's wrapper. Nothing fetched is kept beyond the 10-minute in-process cache
// (`fetch-cache.ts`); the step records the host and path, never the text. The span carries the content class and the size class and
// the host, never the path or the query.
import { Injectable, Logger, Optional } from '@nestjs/common';
import { cleanPageText, DEFAULT_WEB_LIMITS, WebToolError, isWebToolError, type WebFetchPort, type WebFetchRequest, type WebPage, type WebSavedFile, type WebSites, type WebToolErrorCode } from '@marinoscar/hexactra-web-agent';
import { isBlockedAddress } from '@marinoscar/platform-api/core';
import { AppMetricsService, resolveApiVersion } from '@marinoscar/platform-api/host';
import { SpanStatusCode, trace } from '@opentelemetry/api';
import { isIP } from 'node:net';
import type { Readable } from 'node:stream';

import { hostMatches } from '../../connections/mcp/mcp-url';
import { OutboundHttp, OutboundHttpError, type OutboundResponse, type OutboundStream } from '../../oauth-client/outbound-http';
import { WebSearchService } from '../web-search.service';
import type { ResolvedWebSearchSystemSettings } from '../web-search.settings';
import { challengeOf } from './challenge';
import { classify, decode, extractHtml, extractPdf, mediaTypeOf, type ContentClass, type Extracted } from './extract';
import { FetchCache, type CachedPage } from './fetch-cache';
import { announcedSize, saveName } from './save-name';
import { fetchOutcomeOf, sizeClassOf } from './web-fetch.metrics';
import './web-fetch.metrics';

export const WEB_FETCH_DEADLINE_MS = 15_000;
export const WEB_FETCH_MAX_BYTES = 5 * 1024 * 1024;
export const WEB_FETCH_MAX_REDIRECTS = 5;
/** How long the body of a file being kept may take, after the headers (E57.22). */
export const WEB_SAVE_DEADLINE_MS = 10 * 60_000;
/** The first bytes read before deciding what a streamed body is (its class, a bot-check page). */
export const WEB_SAVE_HEAD_BYTES = 64 * 1024;
export const WEB_FETCH_PORTS: ReadonlySet<string> = new Set(['', '443', '8443']);
export const WEB_FETCH_ACCEPT = 'text/html, text/plain, application/pdf, application/json';
/** What a request that may keep the body as a file accepts: the readable types first, then anything. */
export const WEB_SAVE_ACCEPT = `${WEB_FETCH_ACCEPT}, */*;q=0.8`;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const REFUSED_STATUSES = new Set([401, 403, 429]);
/** The longest text kept (and cached): the most a caller may ask for. */
const TEXT_KEEP = DEFAULT_WEB_LIMITS.maxFetchChars;

/** The User-Agent: the product and its version, and where it comes from. Never a user's name, address or e-mail. */
export function webFetchUserAgent(version: string): string {
  return `Hexactra/${version} (web_fetch; +https://github.com/marinoscar/hexactra)`;
}

let cachedVersion: string | null = null;
function apiVersion(): string {
  if (cachedVersion === null) {
    try {
      cachedVersion = resolveApiVersion(__dirname) || '0.0.0';
    } catch {
      cachedVersion = '0.0.0';
    }
  }
  return cachedVersion;
}

const bareHost = (host: string): string => (host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host).toLowerCase();

/**
 * The checks of one hop that need no DNS: scheme, user name or password, port, a loopback name, a non-public literal address, the
 * administrator's blocked hosts (`BLOCKED`), then the run's allowed sites (`NOT_ALLOWED`). The address check after DNS is
 * `OutboundHttp`'s, at send time.
 */
export function hopRefusal(raw: string, blockedHosts: readonly string[], sites: WebSites | null): WebToolErrorCode | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return 'BLOCKED';
  }
  if (u.protocol !== 'https:') return 'BLOCKED';
  if (u.username !== '' || u.password !== '') return 'BLOCKED';
  if (!WEB_FETCH_PORTS.has(u.port)) return 'BLOCKED';
  const host = bareHost(u.hostname);
  if (host === '' || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return 'BLOCKED';
  if (isIP(host) !== 0 && isBlockedAddress(host)) return 'BLOCKED';
  if (isIP(host) === 0 && !host.includes('.')) return 'BLOCKED'; // a single-label name is an internal one
  if (blockedHosts.some((p) => hostMatches(host, p))) return 'BLOCKED';
  if (sites && !sites.allowed(u.href)) return 'NOT_ALLOWED';
  return null;
}

/** An `OutboundHttp` refusal or failure as a web tool code. */
function codeOfOutbound(e: OutboundHttpError, stopped: boolean): WebToolErrorCode {
  switch (e.code) {
    case 'invalid_url':
    case 'scheme_not_allowed':
    case 'userinfo_not_allowed':
    case 'port_not_allowed':
    case 'private_target':
      return 'BLOCKED';
    case 'too_large':
      return 'TOO_LARGE';
    case 'aborted':
      return stopped ? 'ABORTED' : 'UNAVAILABLE';
    default:
      // unresolvable, timeout, network
      return 'UNAVAILABLE';
  }
}

/** The options of one run's port. */
export interface WebFetchRunOptions {
  userId: string;
  /** The run's allowed sites (the tool context's `ext.web.sites`): every hop is checked against it. Null: no list. */
  sites: WebSites | null;
}

interface Outcome {
  page: CachedPage;
  /** The body was kept as a file: `page.text` is empty and nothing was cached. */
  file?: WebSavedFile;
  contentClass: ContentClass;
  bytes: number;
  redirects: number;
  cacheHit: boolean;
}

@Injectable()
export class WebFetchService {
  private readonly log = new Logger('WebFetch');
  readonly cache = new FetchCache();
  /** The whole call's deadline; a test shortens it. */
  deadlineMs = WEB_FETCH_DEADLINE_MS;
  /** The deadline of a kept file's body, after the headers; a test shortens it. */
  saveDeadlineMs = WEB_SAVE_DEADLINE_MS;

  constructor(
    private readonly http: OutboundHttp,
    private readonly webSearch: WebSearchService,
    @Optional() private readonly metrics?: AppMetricsService,
  ) {}

  /**
   * The port the agent's `web_fetch` tool is bound to (E50.7), or null when the administrator switched web_fetch off. One port counts
   * its own reads against `limits.fetchPerRun`: bind one per run.
   */
  async forRun(opts: WebFetchRunOptions): Promise<WebFetchPort | null> {
    if (!(await this.webSearch.system()).fetch.enabled) return null;
    let used = 0;
    return {
      fetch: async (req: WebFetchRequest): Promise<WebPage> => {
        const s = await this.webSearch.system();
        if (!s.fetch.enabled) throw new WebToolError('NOT_CONFIGURED');
        const limit = s.limits.fetchPerRun;
        if (limit !== null && used >= limit) throw new WebToolError('LIMIT_REACHED');
        used += 1;
        return this.fetch(opts.userId, req, opts.sites, s);
      },
    };
  }

  /** One read for `userId`. Throws `WebToolError` only. */
  async fetch(userId: string, req: WebFetchRequest, sites: WebSites | null, settings?: ResolvedWebSearchSystemSettings): Promise<WebPage> {
    const s = settings ?? (await this.webSearch.system());
    const started = Date.now();
    return trace.getTracer('hexactra-console.web-fetch').startActiveSpan('web_fetch', async (span) => {
      let code: WebToolErrorCode | null = null;
      try {
        span.setAttribute('server.address', hostOf(req.url));
        const out = await this.read(userId, req, sites, s);
        span.setAttribute('web_fetch.content_class', out.contentClass);
        span.setAttribute('web_fetch.size_class', sizeClassOf(out.bytes));
        span.setAttribute('web_fetch.redirects', out.redirects);
        span.setAttribute('web_fetch.cache_hit', out.cacheHit);
        span.setAttribute('web_fetch.saved', out.file !== undefined);
        if (out.file) return { finalUrl: out.page.finalUrl, title: null, text: '', truncated: false, contentType: out.page.contentType, file: out.file };
        const max = Math.max(1, Math.min(req.maxChars, TEXT_KEEP));
        const cut = out.page.text.length > max;
        return { finalUrl: out.page.finalUrl, title: out.page.title, text: cut ? out.page.text.slice(0, max) : out.page.text, truncated: cut || out.page.cut, contentType: out.page.contentType };
      } catch (e) {
        const err = isWebToolError(e) ? e : new WebToolError('UNAVAILABLE');
        if (!isWebToolError(e)) this.log.warn(`web_fetch: unexpected failure (${e instanceof Error ? e.name : 'error'})`);
        code = err.code;
        span.setAttribute('error.code', code);
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw err;
      } finally {
        span.setAttribute('web_fetch.outcome', fetchOutcomeOf(code));
        if (code !== 'ABORTED') {
          this.metrics?.add('webFetchCalls', 1, { outcome: fetchOutcomeOf(code) });
          this.metrics?.record('webFetchDuration', (Date.now() - started) / 1000, {});
        }
        span.end();
      }
    });
  }

  private async read(userId: string, req: WebFetchRequest, sites: WebSites | null, s: ResolvedWebSearchSystemSettings): Promise<Outcome> {
    if (req.signal.aborted) throw new WebToolError('ABORTED');
    const first = hopRefusal(req.url, s.fetch.blockedHosts, sites);
    if (first) throw new WebToolError(first);
    const href = new URL(req.url).href;

    // A request that keeps the body whatever it is never answers from the cache of texts.
    const hit = req.save?.when === 'always' ? undefined : this.cache.get(userId, href);
    if (hit) {
      // Checked again as a fresh read would be: this run's sites and the blocked hosts, at every hop that led to it.
      for (const hop of hit.hops) {
        const refused = hopRefusal(hop, s.fetch.blockedHosts, sites);
        if (refused) throw new WebToolError(refused);
      }
      return { page: hit, contentClass: 'other', bytes: 0, redirects: hit.hops.length - 1, cacheHit: true };
    }

    // One deadline for the whole call; the run's Stop cancels it too.
    const deadline = new AbortController();
    let timer = setTimeout(() => deadline.abort(), this.deadlineMs);
    timer.unref?.();
    const signal = AbortSignal.any([req.signal, deadline.signal]);
    const endsAt = Date.now() + this.deadlineMs;
    const fail = (): never => {
      throw new WebToolError(req.signal.aborted ? 'ABORTED' : 'UNAVAILABLE');
    };
    try {
      const hops: string[] = [href];
      let url = href;
      for (;;) {
        // With `save`, the answer is opened as a stream: its body is asked for only once this hop is known to be the last.
        const opened = req.save ? await this.open(url, signal, Math.max(1, endsAt - Date.now()), () => req.signal.aborted) : null;
        const res = opened ?? (await this.send(url, signal, Math.max(1, endsAt - Date.now()), () => req.signal.aborted));
        if (signal.aborted) {
          opened?.body.destroy();
          fail();
        }
        if (REDIRECTS.has(res.status)) {
          opened?.body.destroy();
          const location = res.headers.location;
          if (!location) throw new WebToolError('UNAVAILABLE');
          if (hops.length > WEB_FETCH_MAX_REDIRECTS) throw new WebToolError('BLOCKED');
          let next: string;
          try {
            next = new URL(location, url).href;
          } catch {
            throw new WebToolError('BLOCKED');
          }
          const refused = hopRefusal(next, s.fetch.blockedHosts, sites);
          if (refused) throw new WebToolError(refused);
          hops.push(next);
          url = next;
          continue;
        }
        const mediaType = mediaTypeOf(res.headers['content-type']);
        let bytes: Buffer;
        if (opened && req.save) {
          const stream = new BodyReader(opened.body, signal, () => new WebToolError(req.signal.aborted ? 'ABORTED' : 'UNAVAILABLE'));
          try {
            if (REFUSED_STATUSES.has(res.status)) throw new WebToolError('BLOCKED');
            const head = await stream.head(WEB_SAVE_HEAD_BYTES);
            const headClass = classify(mediaType, head);
            const ok = res.status >= 200 && res.status <= 299;
            if (ok && (req.save.when === 'always' || headClass === 'other')) {
              // A bot-check page is not the file that was asked for.
              if (headClass === 'html' && challengeOf(decode(head, res.headers['content-type'], true))) throw new WebToolError('BLOCKED');
              // The headers arrived within the call's deadline; the body has its own.
              clearTimeout(timer);
              timer = setTimeout(() => deadline.abort(), this.saveDeadlineMs);
              timer.unref?.();
              const file = await req.save.to.save({ name: saveName(res.headers['content-disposition'], url), url, expectedSize: announcedSize(res.headers['content-length']), body: stream.all(), signal });
              if (signal.aborted) {
                await req.save.to.discard(file.id).catch(() => undefined);
                fail();
              }
              const page: CachedPage = { hops, finalUrl: url, title: null, text: '', cut: false, contentType: file.contentType };
              return { page, file, contentClass: headClass, bytes: file.size, redirects: hops.length - 1, cacheHit: false };
            }
            // Read as text, as a request without `save`: the same 5 MB cap.
            bytes = await stream.collect(WEB_FETCH_MAX_BYTES);
          } finally {
            stream.close();
          }
        } else {
          const buffered = res as OutboundResponse;
          bytes = buffered.bytes ?? Buffer.from(buffered.body, 'utf8');
        }
        const contentClass = classify(mediaType, bytes);
        if (REFUSED_STATUSES.has(res.status)) throw new WebToolError('BLOCKED');
        if (res.status < 200 || res.status > 299) {
          if (contentClass === 'html' && challengeOf(decode(bytes, res.headers['content-type'], true))) throw new WebToolError('BLOCKED');
          throw new WebToolError('UNAVAILABLE');
        }
        const extracted = await this.extract(contentClass, bytes, res.headers['content-type'], url, signal);
        if (signal.aborted) fail();
        const clean = cleanPageText(extracted.text, TEXT_KEEP);
        const page: CachedPage = { hops, finalUrl: url, title: extracted.title, text: clean.text, cut: clean.cut, contentType: contentTypeOf(contentClass, mediaType) };
        this.cache.put(userId, page);
        return { page, contentClass, bytes: bytes.length, redirects: hops.length - 1, cacheHit: false };
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /** One request, no redirect followed: no cookie, no Authorization, no referrer. Rejects with `WebToolError` only. */
  private send(url: string, signal: AbortSignal, timeoutMs: number, stopped: () => boolean): Promise<OutboundResponse> {
    return this.exchange(
      this.http.send({ method: 'GET', url, headers: { 'user-agent': webFetchUserAgent(apiVersion()), accept: WEB_FETCH_ACCEPT, 'accept-encoding': 'identity' }, timeoutMs, maxBytes: WEB_FETCH_MAX_BYTES, signal }),
      signal,
      stopped,
    );
  }

  /**
   * As `send`, with the body as a stream (a request that may keep it as a file): the same headers, and `Accept` says any type. A body
   * that arrives after the caller gave up is destroyed.
   */
  private open(url: string, signal: AbortSignal, timeoutMs: number, stopped: () => boolean): Promise<OutboundStream> {
    const request = this.http.open({ method: 'GET', url, headers: { 'user-agent': webFetchUserAgent(apiVersion()), accept: WEB_SAVE_ACCEPT, 'accept-encoding': 'identity' }, timeoutMs, signal });
    return this.exchange(request, signal, stopped).catch((e: unknown) => {
      void request.then((late) => late.body.destroy()).catch(() => undefined);
      throw e;
    });
  }

  private async exchange<T>(request: Promise<T>, signal: AbortSignal, stopped: () => boolean): Promise<T> {
    // The name's lookup is not cancellable: the race makes a Stop take effect at once all the same.
    const aborted = new Promise<never>((_, reject) => {
      const onAbort = () => reject(new OutboundHttpError('aborted', 'The request was cancelled.'));
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
      void request.finally(() => signal.removeEventListener('abort', onAbort)).catch(() => undefined);
    });
    try {
      return await Promise.race([request, aborted]);
    } catch (e) {
      if (e instanceof OutboundHttpError) throw new WebToolError(codeOfOutbound(e, stopped()));
      throw new WebToolError(stopped() ? 'ABORTED' : 'UNAVAILABLE');
    } finally {
      request.catch(() => undefined);
    }
  }

  private async extract(contentClass: ContentClass, bytes: Buffer, contentType: string | undefined, url: string, signal: AbortSignal): Promise<Extracted> {
    switch (contentClass) {
      case 'html': {
        const html = decode(bytes, contentType, true);
        if (challengeOf(html)) throw new WebToolError('BLOCKED');
        return extractHtml(html, url);
      }
      case 'text':
      case 'json':
        return { title: null, text: decode(bytes, contentType, false) };
      case 'pdf':
        return extractPdf(bytes, signal);
      default:
        throw new WebToolError('UNSUPPORTED_TYPE');
    }
  }
}

function contentTypeOf(c: ContentClass, mediaType: string): string {
  if (mediaType) return mediaType;
  return c === 'pdf' ? 'application/pdf' : c === 'html' ? 'text/html' : 'application/octet-stream';
}

function hostOf(raw: string): string {
  try {
    return new URL(raw).host;
  } catch {
    return 'invalid';
  }
}

/**
 * The body of a streamed answer, read in two steps: `head` (the first bytes, to decide what it is), then either `all` (every byte in
 * order, the head included, for the file store) or `collect` (the whole body in memory, up to a cap, for the text path). Any error of the
 * stream becomes the `WebToolError` the owner gives.
 */
class BodyReader {
  private readonly iterator: AsyncIterator<Buffer>;
  private readonly held: Buffer[] = [];
  private done = false;

  constructor(
    private readonly body: Readable,
    /** The owner's Stop and the call's deadline: checked before every chunk, whatever the transport does with it. */
    private readonly signal: AbortSignal,
    private readonly failure: () => WebToolError,
  ) {
    this.iterator = body[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  }

  private async next(): Promise<Buffer | null> {
    if (this.done) return null;
    if (this.signal.aborted) {
      this.close();
      throw this.failure();
    }
    try {
      const r = await this.iterator.next();
      if (r.done) {
        this.done = true;
        return null;
      }
      return Buffer.isBuffer(r.value) ? r.value : Buffer.from(r.value as Uint8Array);
    } catch {
      this.done = true;
      throw this.failure();
    }
  }

  /** The first bytes, at most `max` of them looked at (the chunks read stay whole and are replayed by `all` and `collect`). */
  async head(max: number): Promise<Buffer> {
    let size = 0;
    while (size < max) {
      const chunk = await this.next();
      if (!chunk) break;
      this.held.push(chunk);
      size += chunk.length;
    }
    return Buffer.concat(this.held).subarray(0, max);
  }

  async *all(): AsyncGenerator<Buffer> {
    while (this.held.length > 0) yield this.held.shift()!;
    for (;;) {
      const chunk = await this.next();
      if (!chunk) return;
      yield chunk;
    }
  }

  /** The whole body; `TOO_LARGE` at the first byte over `maxBytes`. */
  async collect(maxBytes: number): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of this.all()) {
      size += chunk.length;
      if (size > maxBytes) throw new WebToolError('TOO_LARGE');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  /** Ends the connection: a no-op once the body was read to its end. */
  close(): void {
    this.done = true;
    if (!this.body.destroyed) this.body.destroy();
  }
}
