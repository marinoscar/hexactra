// An in-process fake of a Jev-format endpoint (E62.6, #1401), behind the console's `OutboundHttp` port: the adapter's real code runs, only
// the socket is replaced. Its default reply is a documented Jev reply to the decision port's conformance questions (TypeSafe's response
// schema, https://docs.typesafe.ai/api), with the same answers as the OpenAI Decisions recorded pair; `cloudflareEnvelope` wraps a reply
// as Workers AI's REST route does. It records every request (method, address, the raw and parsed body, whether the key it knows was in
// the Authorization header: never the key's value, and the address-check exemption asked for) and answers the next requests with a
// scripted status and body, a transport error, or a hang that ends only when the request's signal aborts.
import { OutboundHttp, OutboundHttpError, type OutboundRequest, type OutboundResponse } from '../../src/oauth-client/outbound-http';

/** Text the fake puts in its error bodies; a test asserts it never leaves the adapter. */
export const JEV_PROVIDER_TEXT = 'invented jev provider text that must never be copied';

/** A Jev reply to the conformance questions: the same answers the OpenAI Decisions recorded reply gives. */
export const JEV_REPLY = {
  model: 'jev-1.14.0',
  answers: {
    q0: { type: 'choice', choice: '14', confidence: 1, probabilities: { '14': 1, '22': 0, scroll: 0, none: 0 } },
    q1: { type: 'score', score: 1.41, confidence: 0, legend: { '0': '0', '1': '1', '2': '2', '3': '3', '4': '4' }, probabilities: { '0': 0.43, '1': 0.19, '2': 0.11, '3': 0.08, '4': 0.19 } },
    q2: { type: 'noul', noul: 0.1 },
  },
  usage: { input_tokens: 412, output_tokens: 0 },
};

/** Workers AI's REST envelope around a model's output. */
export const cloudflareEnvelope = (result: unknown) => ({ result, success: true, errors: [], messages: [] });

/** A Workers AI error body, with provider text. */
export const cloudflareError = (code: number) => ({ result: null, success: false, errors: [{ code, message: `${JEV_PROVIDER_TEXT} (${code})` }], messages: [] });
/** TypeSafe's error body (`HTTPBadRequestError` / `HTTPValidationError`), with provider text. */
export const typesafeError = (detail: unknown = JEV_PROVIDER_TEXT) => ({ detail });

export type FakeJevStub = { status: number; body?: unknown; headers?: Record<string, string> } | { error: OutboundHttpError['code'] } | { hang: true };

export interface FakeJevRequest {
  method: string;
  url: string;
  raw: string;
  body: unknown;
  keyPresent: boolean;
  authorizationSent: boolean;
  headerNames: string[];
  timeoutMs: number | undefined;
  allowedHosts: readonly string[] | undefined;
  allowInsecureHttp: boolean | undefined;
}

export class FakeJevFormat extends OutboundHttp {
  readonly requests: FakeJevRequest[] = [];
  private readonly next: FakeJevStub[] = [];
  /** What every request gets once the queue is empty (default: the Jev reply). */
  always: FakeJevStub = { status: 200, body: JEV_REPLY };

  constructor(private readonly key: string | null) {
    super();
  }

  stub(s: FakeJevStub): this {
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
    const auth = req.headers?.authorization;
    this.requests.push({
      method: req.method,
      url: req.url,
      raw: req.body ?? '',
      body,
      keyPresent: this.key !== null && auth === `Bearer ${this.key}`,
      authorizationSent: auth !== undefined,
      headerNames: Object.keys(req.headers ?? {}),
      timeoutMs: req.timeoutMs,
      allowedHosts: req.allowedHosts,
      allowInsecureHttp: req.allowInsecureHttp,
    });
    const s = this.next.shift() ?? this.always;
    if ('hang' in s) {
      await new Promise<void>((resolve) => {
        if (req.signal?.aborted) return resolve();
        req.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      throw new OutboundHttpError('aborted', 'The request was cancelled.');
    }
    if ('error' in s) throw new OutboundHttpError(s.error, `transport ${s.error}: ${JEV_PROVIDER_TEXT}`);
    const text = typeof s.body === 'string' ? s.body : JSON.stringify(s.body ?? {});
    return { status: s.status, headers: s.headers ?? { 'content-type': 'application/json' }, body: text, bytes: Buffer.from(text, 'utf8') };
  }
}
