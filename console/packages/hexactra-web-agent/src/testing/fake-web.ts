// Fakes of the two web ports and a web context over the harness fakes (E50.4): what the web tools' unit tests, and a host's, run on. They
// answer from tables the test fills, keep every call, and never touch a network.
import type { ControlPort } from '@marinoscar/hexactra-agent';
import { fakePolicy, fakeRun, type FakeRun, type FakeRunOptions } from '@marinoscar/hexactra-agent/testing';
import type { WebContext, WebExt, WebHostExt } from '../context';
import { webSiteGate } from '../gates/web-site-gate';
import { WebToolError, type WebFetchPort, type WebFetchRequest, type WebPage, type WebSaveBody, type WebSavedFile, type WebSavePort, type WebSearchHit, type WebSearchPort, type WebSearchRequest, type WebSearchResult, type WebToolErrorCode } from '../ports';

/** Waits `ms`, or rejects with `ABORTED` when the signal fires first. */
function wait(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new WebToolError('ABORTED'));
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new WebToolError('ABORTED'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** A search provider over canned results: by exact query, else `fallback` (no hits). */
export class FakeWebSearch implements WebSearchPort {
  provider = 'fake';
  /** What a query answers: hits (a result-type provider) or a whole result (an answer-type one). */
  results = new Map<string, WebSearchHit[] | WebSearchResult>();
  /** Every request, oldest first (without its signal). */
  calls: Omit<WebSearchRequest, 'signal'>[] = [];
  /** How long each search takes, in ms: an abort test sets it. */
  latencyMs = 0;
  private failures: { code: WebToolErrorCode; retryAfterMs?: number }[] = [];

  /** The next search throws this code. */
  failNext(code: WebToolErrorCode, retryAfterMs?: number): this {
    this.failures.push(retryAfterMs === undefined ? { code } : { code, retryAfterMs });
    return this;
  }

  async search(req: WebSearchRequest): Promise<WebSearchResult> {
    const { signal, ...rest } = req;
    this.calls.push(rest);
    await wait(this.latencyMs, signal);
    const fail = this.failures.shift();
    if (fail) throw new WebToolError(fail.code, fail.retryAfterMs === undefined ? {} : { retryAfterMs: fail.retryAfterMs });
    const canned = this.results.get(req.query);
    if (!canned) return { provider: this.provider, hits: [], answer: null };
    if (Array.isArray(canned)) return { provider: this.provider, hits: canned, answer: null };
    return canned;
  }
}

/** A page reader over a table of pages by address, with redirects and failures. An unknown address is `UNAVAILABLE`. */
export class FakeWebFetch implements WebFetchPort {
  pages = new Map<string, { title: string | null; text: string; contentType?: string }>();
  /** Bodies that cannot be read as text (a spreadsheet, an archive): kept as a file when the request allows it, else `UNSUPPORTED_TYPE`. */
  binaries = new Map<string, { name: string; content: Uint8Array | string }>();
  /** From one address to another, followed until a page is found. */
  redirects = new Map<string, string>();
  /** An address that fails with a code. */
  failures = new Map<string, WebToolErrorCode>();
  calls: Omit<WebFetchRequest, 'signal' | 'save'>[] = [];
  /** What each call asked about keeping the body: `always`, `not_text` or null. */
  saves: ('always' | 'not_text' | null)[] = [];
  latencyMs = 0;
  private next: WebToolErrorCode[] = [];

  failNext(code: WebToolErrorCode): this {
    this.next.push(code);
    return this;
  }

  async fetch(req: WebFetchRequest): Promise<WebPage> {
    const { signal, save, ...rest } = req;
    this.calls.push(rest);
    this.saves.push(save?.when ?? null);
    await wait(this.latencyMs, signal);
    const fail = this.next.shift();
    if (fail) throw new WebToolError(fail);
    let url = req.url;
    for (let hops = 0; this.redirects.has(url); hops++) {
      if (hops >= 10) throw new WebToolError('BLOCKED');
      url = this.redirects.get(url)!;
    }
    const code = this.failures.get(url);
    if (code) throw new WebToolError(code);
    const page = this.pages.get(url);
    const binary = this.binaries.get(url);
    if (binary || (page && save?.when === 'always')) {
      if (!save) throw new WebToolError('UNSUPPORTED_TYPE');
      const bytes = binary ? toBytes(binary.content) : toBytes(page!.text);
      const name = binary ? binary.name : (new URL(url).pathname.split('/').pop() || 'download');
      const file = await save.to.save({ name, url, expectedSize: bytes.length, body: chunks(bytes), signal });
      return { finalUrl: url, title: null, text: '', truncated: false, contentType: file.contentType, file };
    }
    if (!page) throw new WebToolError('UNAVAILABLE');
    const truncated = page.text.length > req.maxChars;
    return { finalUrl: url, title: page.title, text: truncated ? page.text.slice(0, req.maxChars) : page.text, truncated, contentType: page.contentType ?? 'text/html' };
  }
}

const toBytes = (content: Uint8Array | string): Uint8Array => (typeof content === 'string' ? new TextEncoder().encode(content) : content);

async function* chunks(bytes: Uint8Array, size = 1024): AsyncGenerator<Uint8Array> {
  for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size);
}

/** A stored file of the fake sink. `bytes` is for the test's own checks: the tools never see it. */
export interface FakeSavedFile extends WebSavedFile {
  bytes: Uint8Array;
  url: string;
}

/**
 * A file store over a list (E57.22): the sink `web_fetch` keeps a body in. It reads the whole body, enforces `maxBytes` while it reads
 * (`SAVE_TOO_LARGE`, nothing stored), and describes a file in one line as a host would.
 */
export class FakeWebSave implements WebSavePort {
  files: FakeSavedFile[] = [];
  discarded: string[] = [];
  /** The largest body kept, in bytes. */
  maxBytes = 1024 * 1024;
  private next: WebToolErrorCode[] = [];

  failNext(code: WebToolErrorCode): this {
    this.next.push(code);
    return this;
  }

  async save(file: WebSaveBody): Promise<WebSavedFile> {
    const fail = this.next.shift();
    if (fail) throw new WebToolError(fail);
    if (file.expectedSize !== null && file.expectedSize > this.maxBytes) throw new WebToolError('SAVE_TOO_LARGE');
    const parts: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of file.body) {
      size += chunk.length;
      if (size > this.maxBytes) throw new WebToolError('SAVE_TOO_LARGE');
      parts.push(chunk);
    }
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const p of parts) {
      bytes.set(p, at);
      at += p.length;
    }
    const n = this.files.length + 1;
    const handle = `file_${n.toString(16).padStart(10, '0')}`;
    const name = file.name.replace(/[\\/]/g, '_');
    const host = new URL(file.url).hostname;
    const stored: FakeSavedFile = { id: `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`, handle, name, size, contentType: 'application/octet-stream', line: `${handle} "${name}" — file, ${size} B, deleted in 24 h, from ${host}`, bytes, url: file.url };
    this.files.push(stored);
    const { bytes: _bytes, url: _url, ...view } = stored;
    return view;
  }

  async discard(id: string): Promise<void> {
    this.discarded.push(id);
    this.files = this.files.filter((f) => f.id !== id);
  }
}

/** A Stop the test can press while a call is in flight: `abortSignal` fires when `stop()` is called. */
export class AbortableControl implements ControlPort {
  requested = false;
  pauseRequested = false;
  private readonly abort = new AbortController();
  private readonly halt = new AbortController();
  get abortSignal() {
    return this.abort.signal;
  }
  get haltSignal() {
    return this.halt.signal;
  }
  stop(): void {
    this.requested = true;
    this.abort.abort();
    this.halt.abort();
  }
  async readFlags() {
    return { cancelRequested: this.requested, pauseRequested: this.pauseRequested };
  }
}

/** A host or a subdomain of it, as the console's allowed-sites rule matches (exact host, or `*.` for subdomains). */
export function fakeSites(hosts: readonly string[]): WebExt['sites'] {
  const allowed = (raw: string): boolean => {
    let host: string;
    try {
      host = new URL(raw).hostname.toLowerCase();
    } catch {
      return false;
    }
    return hosts.some((h) => {
      const bare = h.replace(/^\*\./, '').toLowerCase();
      return host === bare || host.endsWith(`.${bare}`);
    });
  };
  return { allowed, hosts: () => hosts };
}

/**
 * A stand-in for the host's sensitive patterns (the console binds its pattern table to `PolicyPort.mask`): token-like strings
 * (`sk-…`, `ghp_…`) and runs of 13 to 19 digits are masked.
 */
export const FAKE_MASK = (text: string): string => text.replace(/\b(?:sk-|ghp_)[A-Za-z0-9_-]{8,}/g, '[masked]').replace(/\b\d(?:[ -]?\d){12,18}\b/g, '[masked]');

export interface FakeWebRunOptions extends FakeRunOptions<WebHostExt> {
  search?: FakeWebSearch | null;
  fetch?: FakeWebFetch | null;
  /** The file sink of `web_fetch`. Absent or null: saving is not offered (the default, as a host without a file store). */
  save?: FakeWebSave | null;
  /** The run's allowed sites. Absent or null: no list. */
  allowedHosts?: readonly string[] | null;
  limits?: Partial<WebExt['limits']>;
  /** The sensitive-pattern mask. Default: `FAKE_MASK`. */
  mask?: (text: string) => string;
}

/** A web context over the harness fakes: a fake search and page reader, the site list, an abortable Stop and the web site gate ready. */
export function fakeWebRun(options: FakeWebRunOptions = {}): FakeRun<WebHostExt> & { ctx: WebContext; search: FakeWebSearch; fetch: FakeWebFetch; stop: AbortableControl; gates: [typeof webSiteGate] } {
  const search = options.search === undefined ? new FakeWebSearch() : options.search;
  const fetch = options.fetch === undefined ? new FakeWebFetch() : options.fetch;
  const web: WebExt = {
    search,
    fetch,
    ...(options.save ? { save: options.save } : {}),
    sites: options.allowedHosts ? fakeSites(options.allowedHosts) : null,
    limits: { maxResults: 10, maxFetchChars: 50_000, ...options.limits },
  };
  const stop = new AbortableControl();
  const policy = { ...fakePolicy(options.policy), mask: options.mask ?? FAKE_MASK };
  const run = fakeRun<WebHostExt>({ ...options, ext: { web }, ports: { control: stop, policy, ...options.ports } });
  return { ...run, ctx: run.ctx as WebContext, search: search ?? new FakeWebSearch(), fetch: fetch ?? new FakeWebFetch(), stop, gates: [webSiteGate] };
}
