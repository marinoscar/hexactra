// An in-process fake of the OpenAI Decisions endpoint (E62.5, #1400), behind the console's `OutboundHttp` port: the adapter's real code
// runs, only the socket is replaced. Its default reply is the RECORDED one (`test/fixtures/openai-decisions.recorded.json`, a real
// request/response pair from 2026-12-06 with a synthetic page). It records every request (method, address, parsed body, whether the key
// it knows was in the Authorization header: never the key's value) and answers the next requests with a scripted status and body, a
// transport error, or a hang that ends only when the request's signal aborts.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { OutboundHttp, OutboundHttpError, type OutboundRequest, type OutboundResponse } from '../../src/oauth-client/outbound-http';

export interface RecordedPair {
  recordedAt: string;
  request: { model: string; input: string; questions: unknown[] };
  response: Record<string, unknown>;
}

export const RECORDED: RecordedPair = JSON.parse(readFileSync(join(__dirname, '..', 'fixtures', 'openai-decisions.recorded.json'), 'utf8')) as RecordedPair;

/** Text the fake puts in its error bodies; a test asserts it never leaves the adapter. */
export const PROVIDER_TEXT = 'invented provider text that must never be copied';

export type FakeDecisionsStub = { status: number; body?: unknown; headers?: Record<string, string> } | { error: OutboundHttpError['code'] } | { hang: true };

export interface FakeDecisionsRequest {
  method: string;
  url: string;
  body: unknown;
  keyPresent: boolean;
  headerNames: string[];
  timeoutMs: number | undefined;
  maxBytes: number | undefined;
}

export class FakeOpenAIDecisions extends OutboundHttp {
  readonly requests: FakeDecisionsRequest[] = [];
  private readonly next: FakeDecisionsStub[] = [];
  /** What every request gets once the queue is empty (default: the recorded reply). */
  always: FakeDecisionsStub = { status: 200, body: RECORDED.response };

  constructor(private readonly key: string) {
    super();
  }

  stub(s: FakeDecisionsStub): this {
    this.next.push(s);
    return this;
  }

  async check(): Promise<void> {}

  async send(req: OutboundRequest): Promise<OutboundResponse> {
    if (req.signal?.aborted) throw new OutboundHttpError('aborted', 'The request was cancelled.');
    let body: unknown = null;
    try {
      body = req.body ? JSON.parse(req.body) : null;
    } catch {
      body = null;
    }
    const auth = req.headers?.authorization ?? '';
    this.requests.push({ method: req.method, url: req.url, body, keyPresent: auth === `Bearer ${this.key}`, headerNames: Object.keys(req.headers ?? {}), timeoutMs: req.timeoutMs, maxBytes: req.maxBytes });
    const s = this.next.shift() ?? this.always;
    if ('hang' in s) {
      await new Promise<void>((resolve) => {
        if (req.signal?.aborted) return resolve();
        req.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      throw new OutboundHttpError('aborted', 'The request was cancelled.');
    }
    if ('error' in s) throw new OutboundHttpError(s.error, `transport ${s.error}: ${PROVIDER_TEXT}`);
    const text = typeof s.body === 'string' ? s.body : JSON.stringify(s.body ?? {});
    return { status: s.status, headers: s.headers ?? { 'content-type': 'application/json' }, body: text, bytes: Buffer.from(text, 'utf8') };
  }
}

/** An OpenAI-style error body carrying provider text. */
export const errorBody = (code: string, type = 'invalid_request_error') => ({ error: { message: `${PROVIDER_TEXT} (${code})`, type, code, param: null } });
