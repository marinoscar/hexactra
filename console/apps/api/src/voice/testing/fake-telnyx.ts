// An in-process fake of the Telnyx REST API v2 (E64.7, #1510), from the documented response shape with INVENTED data (a 555-01xx
// number, digits-only ids). It implements `OutboundHttp`, so `TelnyxTelephonyProvider` runs unchanged against it with no network.
//
// What it checks, so a passing test means something:
//   * the root probe is `GET https://api.telnyx.com/` and carries no `Authorization`;
//   * the number read is `GET https://api.telnyx.com/v2/phone_numbers` with `filter[phone_number]`, and carries
//     `Authorization: Bearer <a known key>` (an unknown or missing key is 401, as Telnyx answers); a key in the URL is 400;
//   * any other method or path is 405/404 (diagnose must make read calls only);
//   * it records every request (method, origin and path, whether a key was present: never the key, never the query);
//   * the next requests can be scripted (a status and body, or a transport error).
import { OutboundHttp, OutboundHttpError, type OutboundRequest, type OutboundResponse } from '../../oauth-client/outbound-http';
import { TELNYX_API_BASE, TELNYX_API_HOST } from '../telephony/providers/telnyx.provider';

export const FAKE_TELNYX_NUMBER = '+15555550142';
export const FAKE_TELNYX_CONNECTION_ID = '1234567890';
/** An error body with text a provider might send: it must never appear in a result. */
export const FAKE_TELNYX_ERROR_TEXT = 'Telnyx-says-account-acct_secret_text-is-suspended';

export interface FakeTelnyxRequest {
  method: string;
  /** Origin and path only. */
  url: string;
  keyPresent: boolean;
}

export interface FakeTelnyxStub {
  status?: number;
  body?: unknown;
  /** Throw this transport error instead of answering. */
  error?: OutboundHttpError['code'];
}

export interface FakeTelnyxNumber {
  phone_number: string;
  status: string;
  connection_id: string | null;
}

export class FakeTelnyx extends OutboundHttp {
  readonly requests: FakeTelnyxRequest[] = [];
  private readonly next: FakeTelnyxStub[] = [];
  numbers: FakeTelnyxNumber[] = [{ phone_number: FAKE_TELNYX_NUMBER, status: 'active', connection_id: FAKE_TELNYX_CONNECTION_ID }];

  constructor(private readonly keys: readonly string[] = []) {
    super();
  }

  stub(s: FakeTelnyxStub): this {
    this.next.push(s);
    return this;
  }

  async check(): Promise<void> {}

  async send(req: OutboundRequest): Promise<OutboundResponse> {
    if (req.signal?.aborted) throw new OutboundHttpError('aborted', 'The request was cancelled.');
    const u = new URL(req.url);
    const auth = Object.entries(req.headers ?? {}).find(([k]) => k.toLowerCase() === 'authorization')?.[1];
    this.requests.push({ method: req.method, url: `${u.origin}${u.pathname}`, keyPresent: auth !== undefined });
    const stub = this.next.shift();
    if (stub?.error) throw new OutboundHttpError(stub.error, `scripted ${FAKE_TELNYX_ERROR_TEXT}`);
    if (stub) return this.json(stub.status ?? 200, stub.body ?? {});
    if (req.method !== 'GET') return this.json(405, this.error('Method not allowed'));
    if (u.hostname !== TELNYX_API_HOST) return this.json(404, this.error('Not found'));
    if (u.pathname === '/') return { status: 404, headers: {}, body: 'not found' };
    if (`${u.origin}${u.pathname}` !== `${TELNYX_API_BASE}/phone_numbers`) return this.json(404, this.error('Not found'));
    if ([...u.searchParams.values()].some((v) => this.keys.some((k) => v.includes(k)))) return this.json(400, this.error('Key in URL'));
    const key = auth?.startsWith('Bearer ') ? auth.slice('Bearer '.length) : null;
    if (!key || !this.keys.includes(key)) return this.json(401, this.error('Authentication failed'));
    const wanted = u.searchParams.get('filter[phone_number]');
    const data = this.numbers.filter((n) => n.phone_number === wanted).slice(0, 1).map((n, i) => ({ id: String(9000 + i), record_type: 'phone_number', ...n }));
    return this.json(200, { data, meta: { total_results: data.length, page_number: 1, page_size: 1 } });
  }

  private error(title: string): unknown {
    return { errors: [{ code: '10009', title, detail: FAKE_TELNYX_ERROR_TEXT }] };
  }

  private json(status: number, body: unknown): OutboundResponse {
    return { status, headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) };
  }
}
