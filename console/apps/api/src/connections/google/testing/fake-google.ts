// An in-process fake of the Google endpoints the adapter uses (E39.3, #601): OAuth (token, revoke, userinfo), Gmail, Calendar,
// Drive, Docs and Sheets, built from the documented response shapes with INVENTED data (`person-a@example.test`). It implements
// `OutboundHttp`, so the adapter runs unchanged against it with no network; nothing real is recorded here.
//
// What it checks, so a passing test means something:
//   * every request carries a bearer token that belongs to an account; the data it answers with is that account's only (two
//     connections never see each other's mail), and an unknown token is a 401;
//   * every endpoint needs the scope the decision record names; a missing scope is 403 ACCESS_TOKEN_SCOPE_INSUFFICIENT;
//   * `drive.file` sees only files the account's app created or "picked" (`pick`), a Drive get of any other file is 404; the full
//     `drive` scope (E58.4, DRIVE_FULL_SCOPE) sees every file of the account (an account gets it only when a consent asked for it);
//   * the token endpoint checks the PKCE verifier, the redirect URI and the client secret; a refresh token that was revoked is
//     `invalid_grant`;
//   * it records every request (method, path, query, parsed body) for assertions on request shape, and can fail, drop or delay
//     the next requests to test backoff, ambiguity and abort.
// It is a double for the adapter's tests and for later issues' tests of what sits on top of it, not a model of Google.
import { createHash, randomUUID } from 'node:crypto';
import { Readable, Transform } from 'node:stream';

import { OutboundHttp, OutboundHttpError, type OutboundRequest, type OutboundResponse, type OutboundStream } from '../../../oauth-client/outbound-http';
import { DRIVE_FULL_SCOPE, SCOPE } from '../google.scopes';
import { docxToText } from '../../microsoft/ooxml';

export interface RecordedRequest {
  method: string;
  host: string;
  path: string;
  query: Record<string, string[]>;
  /** The bearer token that was presented (a test may compare it with an account's). */
  bearer: string | null;
  json: unknown;
  form: Record<string, string> | null;
  text: string | null;
  headers: Record<string, string>;
  /** E57.20: the byte count of a binary body (an upload part). The bytes themselves are not kept. */
  size?: number;
}

export interface FakeStub {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
}

interface GmailMessage {
  id: string;
  threadId: string;
  labelIds: string[];
  internalDate: number;
  headers: { name: string; value: string }[];
  text: string | null;
  html: string | null;
  attachments: FakeGmailAttachment[];
}

/** E57.21: an attachment whose content is produced on demand (a large file, a stream that breaks) and whose declared size can differ. */
export interface FakeGmailAttachment {
  id: string;
  filename: string;
  mimeType: string;
  bytes: Buffer;
  body?: () => Readable;
  /** The size the message declares; null: none (0). Default: the bytes' length. */
  size?: number | null;
}

export interface SentMessage {
  id: string;
  raw: string;
  headers: Record<string, string[]>;
  text: string | null;
  html: string | null;
  attachments: { filename: string; contentType: string; bytes: Buffer }[];
  threadId: string | null;
}

interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  modifiedTime: string;
  size?: number;
  /** Created by the app or picked by the owner: what `drive.file` can see. */
  visible: boolean;
  /** E57.19: the content `alt=media` serves, produced on demand (a large file, a stream that breaks). Without it, the uploaded bytes. */
  body?: () => Readable;
  /** E57.19: Google refuses to export this native document (larger than its export limit). */
  exportTooLarge?: boolean;
  /** E58.23: the content's SHA-256, as Drive's `sha256Checksum` reports it (uploaded files only). */
  sha256?: string;
  /** E58.23: moved to the trash: no longer listed or found. */
  trashed?: boolean;
}

/** E57.20: one resumable upload session at the fake Drive. */
interface ResumableSession {
  name: string;
  mimeType: string;
  parents: string[];
  next: number;
  hash: ReturnType<typeof createHash>;
  held: Buffer[] | null;
}

/** A fake answer whose body is a file: `stream()` serves `media`, `send()` an empty body. */
type FakeResponse = OutboundResponse & { media?: () => Readable };

/** A person of the account's contacts (E39.12), in the People API's own shape. */
export interface FakePerson {
  resourceName: string;
  names?: { displayName?: string; metadata?: { primary?: boolean } }[];
  nicknames?: { value?: string }[];
  emailAddresses?: { value?: string; type?: string; formattedType?: string }[];
  phoneNumbers?: { value?: string; canonicalForm?: string; type?: string; formattedType?: string }[];
  organizations?: { name?: string }[];
}

export interface FakeEvent {
  id: string;
  calendarId: string;
  body: Record<string, unknown>;
  sendUpdates: string | null;
}

const b64u = (s: string | Buffer): string => Buffer.from(s).toString('base64url');

/** `{"size":N,"data":"<base64url of body>"}`, streamed: what `attachments.get` answers, without holding the content. */
function base64JsonStream(size: number, body: Readable): Readable {
  let carry = Buffer.alloc(0);
  const enc = new Transform({
    transform(chunk: Buffer, _e, cb) {
      const all = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      const whole = all.length - (all.length % 3);
      carry = Buffer.from(all.subarray(whole));
      cb(null, all.subarray(0, whole).toString('base64url'));
    },
    flush(cb) {
      cb(null, `${carry.toString('base64url')}"}`);
    },
  });
  enc.push(`{"size":${size},"data":"`);
  body.once('error', (e) => enc.destroy(e));
  enc.once('close', () => {
    if (!body.destroyed) body.destroy();
  });
  return body.pipe(enc);
}
const isoNow = () => new Date().toISOString();
const json = (status: number, body: unknown, headers: Record<string, string> = {}): OutboundResponse => ({ status, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const gerr = (status: number, gstatus: string, reason: string, message = 'fake error') => json(status, { error: { code: status, message, status: gstatus, errors: [{ reason, message }] } });

/** An account at the fake Google: its tokens, its scopes and all of its data. */
export class FakeGoogleAccount {
  readonly sub: string;
  accessToken: string;
  refreshToken: string;
  scopes: string[];
  revoked = false;
  // Gmail
  readonly labels = [
    { id: 'INBOX', name: 'INBOX', type: 'system' },
    { id: 'UNREAD', name: 'UNREAD', type: 'system' },
    { id: 'SENT', name: 'SENT', type: 'system' },
    { id: 'DRAFT', name: 'DRAFT', type: 'system' },
    { id: 'Label_1', name: 'Receipts', type: 'user' },
  ];
  readonly messages: GmailMessage[] = [];
  readonly sent: SentMessage[] = [];
  readonly drafts = new Map<string, SentMessage>();
  // Calendar
  readonly calendars = [{ id: 'primary', summary: 'Person A', primary: true, timeZone: 'UTC', accessRole: 'owner' }];
  readonly events: FakeEvent[] = [];
  readonly deletedEvents = new Set<string>();
  /** The `sendUpdates` each delete carried, by event id. */
  readonly deletionNotify = new Map<string, string | null>();
  busy: { calendarId: string; start: string; end: string }[] = [];
  // Drive, Docs, Sheets
  readonly files: DriveFile[] = [];
  readonly docs = new Map<string, string>();
  /** Spreadsheet id to tab to rows, as stored. */
  readonly sheets = new Map<string, Map<string, unknown[][]>>();
  readonly uploads = new Map<string, Buffer>();
  /** E57.20: what every completed resumable upload received, by the file it made: the byte count and the sha256 (a large file is not kept). */
  readonly uploadDigests = new Map<string, { size: number; sha256: string }>();
  /** E57.20: open resumable upload sessions, by upload id. */
  readonly uploadSessions = new Map<string, ResumableSession>();
  /** E57.20: sessions the client cancelled (`DELETE` on the session address). */
  uploadsCancelled = 0;
  // Contacts (People API, E39.12)
  readonly people: FakePerson[] = [];
  /** How many warm-up searches (an empty query) the account received. */
  contactWarmups = 0;

  constructor(
    readonly email: string,
    readonly name: string | null,
    scopes: string[],
  ) {
    this.sub = `sub-${randomUUID().slice(0, 12)}`;
    this.accessToken = `fake-access-${randomUUID()}`;
    this.refreshToken = `fake-refresh-${randomUUID()}`;
    this.scopes = scopes;
  }

  hasScope(...any: string[]): boolean {
    return any.some((s) => this.scopes.includes(s));
  }

  /** Adds a contact; `resourceName` is generated when not given. */
  addPerson(p: Omit<FakePerson, 'resourceName'> & { resourceName?: string }): FakePerson {
    const person: FakePerson = { ...p, resourceName: p.resourceName ?? `people/c${this.people.length + 1}` };
    this.people.push(person);
    return person;
  }

  addMessage(m: { id?: string; from?: string; to?: string; cc?: string; subject?: string; text?: string; html?: string; labels?: string[]; date?: Date; threadId?: string; messageId?: string; references?: string; authenticationResults?: string | string[]; attachments?: { filename: string; mimeType?: string; bytes: Buffer; body?: () => Readable; size?: number | null; id?: string }[] }): GmailMessage {
    const id = m.id ?? `m${this.messages.length + 1}-${randomUUID().slice(0, 6)}`;
    const headers = [
      { name: 'From', value: m.from ?? 'Person B <person-b@example.test>' },
      { name: 'To', value: m.to ?? this.email },
      ...(m.cc ? [{ name: 'Cc', value: m.cc }] : []),
      { name: 'Subject', value: m.subject ?? 'Subject' },
      { name: 'Message-ID', value: m.messageId ?? `<${id}@example.test>` },
      ...(m.references ? [{ name: 'References', value: m.references }] : []),
      // Top to bottom, as Gmail writes them: its own first, then any the sender put there.
      ...[m.authenticationResults ?? []].flat().map((value) => ({ name: 'Authentication-Results', value })),
    ];
    const msg: GmailMessage = {
      id,
      threadId: m.threadId ?? `t-${id}`,
      labelIds: m.labels ?? ['INBOX', 'UNREAD'],
      internalDate: (m.date ?? new Date()).getTime(),
      headers,
      text: m.text ?? (m.html ? null : 'Body'),
      html: m.html ?? null,
      attachments: (m.attachments ?? []).map((a, i) => ({ id: a.id ?? `att-${id}-${i}`, filename: a.filename, mimeType: a.mimeType ?? 'application/octet-stream', bytes: a.bytes, ...(a.body ? { body: a.body } : {}), ...(a.size !== undefined ? { size: a.size } : {}) })),
    };
    this.messages.push(msg);
    return msg;
  }

  addSheet(name = 'Sheet1', headers?: string[]): string {
    const id = `sheet-${randomUUID().slice(0, 12)}`;
    this.files.push({ id, name, mimeType: 'application/vnd.google-apps.spreadsheet', parents: [], modifiedTime: isoNow(), visible: true });
    this.sheets.set(id, new Map([['Sheet1', headers ? [headers] : []]]));
    return id;
  }

  addDoc(title: string, text: string, opts: { visible?: boolean } = {}): string {
    const id = `doc-${randomUUID().slice(0, 12)}`;
    this.files.push({ id, name: title, mimeType: 'application/vnd.google-apps.document', parents: [], modifiedTime: isoNow(), visible: opts.visible ?? true });
    this.docs.set(id, text);
    return id;
  }

  /** E57.19: a binary file in Drive (a PDF, an image). `visible: false`: one the owner has not shared with the app. */
  addFile(f: { name: string; mimeType?: string; bytes?: Buffer; body?: () => Readable; size?: number | null; visible?: boolean; id?: string }): string {
    const id = f.id ?? `file-${randomUUID().slice(0, 12)}`;
    const size = f.size === null ? undefined : (f.size ?? f.bytes?.length ?? 0);
    this.files.push({ id, name: f.name, mimeType: f.mimeType ?? 'application/octet-stream', parents: [], modifiedTime: isoNow(), ...(size !== undefined ? { size } : {}), visible: f.visible ?? true, ...(f.body ? { body: f.body } : {}) });
    if (f.bytes) this.uploads.set(id, f.bytes);
    return id;
  }

  /** The owner picked this file in the Google Picker: `drive.file` now sees it. */
  pick(id: string): void {
    const f = this.files.find((x) => x.id === id);
    if (f) f.visible = true;
  }
}

interface Pending {
  challenge: string;
  scopes: string[];
  redirectUri: string;
  clientId: string;
}

interface Code {
  account: FakeGoogleAccount;
  scopes: string[];
  pending: Pending;
  noRefresh: boolean;
}

/** The fake Google. Pass it where an `OutboundHttp` is expected. */
export class FakeGoogle extends OutboundHttp {
  readonly requests: RecordedRequest[] = [];
  readonly accounts: FakeGoogleAccount[] = [];
  /** The OAuth client the console is configured with. */
  client = { id: 'fake-client-id', secret: 'fake-client-secret' };
  /** Milliseconds each request takes (to test abort). */
  latencyMs = 0;
  /**
   * E50.11: APIs switched off in the fake Cloud project, by service id (`gmail.googleapis.com`, `calendar-json.googleapis.com`,
   * `drive.googleapis.com`, `docs.googleapis.com`, `sheets.googleapis.com`): a call to one answers Google's 403 SERVICE_DISABLED.
   */
  readonly disabledApis = new Set<string>();
  /** E50.11: how far the fake's clock (its `Date` header) is ahead of the server's. */
  clockSkewMs = 0;
  /** E50.11: the discovery document answers this status instead of 200 (0: a lost connection). */
  discoveryStatus = 200;
  private readonly stubs: { match: RegExp; stub: FakeStub | 'network' | 'timeout'; times: number }[] = [];
  private readonly mediaStubs: { stub: FakeStub; times: number }[] = [];
  private readonly lost: { match: RegExp; times: number }[] = [];
  private readonly codes = new Map<string, Code>();
  private readonly pending = new Map<string, Pending>();
  private seq = 0;

  /** A new account holding these scopes (default: everything the adapter can ask for). */
  addAccount(opts: { email?: string; name?: string | null; scopes?: string[] } = {}): FakeGoogleAccount {
    const a = new FakeGoogleAccount(opts.email ?? `person-${this.accounts.length + 1}@example.test`, opts.name ?? 'Person A', opts.scopes ?? Object.values(SCOPE).filter((s) => s !== SCOPE.calendar));
    this.accounts.push(a);
    return a;
  }

  /** The next `times` requests whose "METHOD host/path" matches get this answer instead (or a lost connection). */
  failNext(match: RegExp | string, stub: FakeStub | 'network' | 'timeout', times = 1): void {
    this.stubs.push({ match: typeof match === 'string' ? new RegExp(match) : match, stub, times });
  }

  /** E57.19: the next `times` requests for a file's CONTENT (`alt=media` or an export; not its metadata) get this answer instead. */
  failNextMedia(stub: FakeStub, times = 1): void {
    this.mediaStubs.push({ stub, times });
  }

  requestsTo(match: RegExp | string): RecordedRequest[] {
    const re = typeof match === 'string' ? new RegExp(match) : match;
    return this.requests.filter((r) => re.test(`${r.method} ${r.host}${r.path}`));
  }

  /** What the browser does at Google: the account consents to the URL's scopes (minus `deny`) and the code comes back. */
  consent(authorizeUrl: string, account: FakeGoogleAccount, opts: { deny?: string[]; noRefreshToken?: boolean } = {}): { code: string; state: string } {
    const u = new URL(authorizeUrl);
    const p = u.searchParams;
    const requested = (p.get('scope') ?? '').split(' ').filter(Boolean);
    const granted = requested.filter((s) => !(opts.deny ?? []).includes(s));
    if (p.get('include_granted_scopes') === 'true') for (const s of account.scopes) if (!granted.includes(s)) granted.push(s);
    const code = `fake-code-${++this.seq}-${randomUUID().slice(0, 8)}`;
    this.codes.set(code, { account, scopes: granted, pending: { challenge: p.get('code_challenge') ?? '', scopes: requested, redirectUri: p.get('redirect_uri') ?? '', clientId: p.get('client_id') ?? '' }, noRefresh: opts.noRefreshToken === true });
    return { code, state: p.get('state') ?? '' };
  }

  async check(): Promise<void> {
    // every target is allowed
  }

  /** Requests in flight right now, and the most there ever were at once (the per-connection concurrency limit). */
  inFlight = 0;
  maxInFlight = 0;

  async send(req: OutboundRequest): Promise<OutboundResponse> {
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      const res = await this.handle(req);
      return { ...res, headers: { date: new Date(Date.now() + this.clockSkewMs).toUTCString(), ...res.headers } };
    } finally {
      this.inFlight--;
    }
  }

  /** E57.19: the same request with the body as a stream (`alt=media`, `files.export`); every other answer is its JSON, streamed. */
  override async open(req: OutboundRequest): Promise<OutboundStream> {
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      const res: FakeResponse = await this.handle(req);
      return { status: res.status, headers: { date: new Date(Date.now() + this.clockSkewMs).toUTCString(), ...res.headers }, body: res.media ? res.media() : Readable.from([Buffer.from(res.body, 'utf8')]) };
    } finally {
      this.inFlight--;
    }
  }

  private async handle(req: OutboundRequest): Promise<FakeResponse> {
    const url = new URL(req.url);
    const q: Record<string, string[]> = {};
    for (const [k, v] of url.searchParams) (q[k] ??= []).push(v);
    const headers = Object.fromEntries(Object.entries(req.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    const bearer = /^Bearer (.+)$/.exec(headers.authorization ?? '')?.[1] ?? null;
    const ct = headers['content-type'] ?? '';
    let parsed: unknown = null;
    let form: Record<string, string> | null = null;
    if (req.body !== undefined) {
      if (ct.startsWith('application/json')) parsed = JSON.parse(req.body);
      else if (ct.startsWith('application/x-www-form-urlencoded')) form = Object.fromEntries(new URLSearchParams(req.body));
    }
    const rec: RecordedRequest = { method: req.method, host: url.host, path: url.pathname, query: q, bearer, json: parsed, form, text: req.body ?? null, headers, ...(req.bytes ? { size: req.bytes.length } : {}) };
    this.requests.push(rec);
    if (req.signal?.aborted) throw new OutboundHttpError('aborted', 'The request was cancelled.');
    if (this.latencyMs > 0) {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, this.latencyMs);
        req.signal?.addEventListener('abort', () => (clearTimeout(t), reject(new OutboundHttpError('aborted', 'The request was cancelled.'))), { once: true });
      });
    }
    const label = `${req.method} ${url.host}${url.pathname}`;
    const stub = this.stubs.find((s) => s.times > 0 && s.match.test(label));
    if (stub) {
      stub.times--;
      if (stub.stub === 'network') throw new OutboundHttpError('network', 'Network error.');
      if (stub.stub === 'timeout') throw new OutboundHttpError('timeout', 'The server did not answer in time.');
      return json(stub.stub.status, stub.stub.body ?? {}, stub.stub.headers);
    }
    const answer = this.route(rec, req.bytes ?? null);
    const lost = this.lost.find((l) => l.times > 0 && l.match.test(label));
    if (lost) {
      // Processed, then the answer never arrives: the ambiguous failure.
      lost.times--;
      throw new OutboundHttpError('network', 'Network error.');
    }
    return answer;
  }

  /** E57.20: the next `times` requests that match ARE processed, then their answer is lost (a dropped connection). */
  loseAnswer(match: RegExp | string, times = 1): void {
    this.lost.push({ match: typeof match === 'string' ? new RegExp(match) : match, times });
  }

  // ---------------------------------------------------------------------------------------------------------------------------

  private account(rec: RecordedRequest): FakeGoogleAccount | null {
    const a = this.accounts.find((x) => x.accessToken === rec.bearer && !x.revoked);
    return a ?? null;
  }

  /** The service id of a request, as Google names it in a SERVICE_DISABLED answer. */
  static serviceOf(host: string, path: string): string | null {
    if (host === 'gmail.googleapis.com') return 'gmail.googleapis.com';
    if (host === 'www.googleapis.com' && path.startsWith('/calendar/')) return 'calendar-json.googleapis.com';
    if (host === 'www.googleapis.com' && (path.startsWith('/drive/') || path.startsWith('/upload/drive/'))) return 'drive.googleapis.com';
    if (host === 'docs.googleapis.com') return 'docs.googleapis.com';
    if (host === 'sheets.googleapis.com') return 'sheets.googleapis.com';
    if (host === 'people.googleapis.com') return 'people.googleapis.com';
    return null;
  }

  private route(rec: RecordedRequest, raw: Buffer | null = null): FakeResponse {
    const { host, path } = rec;
    if (host === 'oauth2.googleapis.com') return this.oauthEndpoint(rec);
    if (host === 'accounts.google.com' && path === '/.well-known/openid-configuration') {
      if (this.discoveryStatus === 0) throw new OutboundHttpError('network', 'Network error.');
      return this.discoveryStatus === 200
        ? json(200, { issuer: 'https://accounts.google.com', authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth', token_endpoint: 'https://oauth2.googleapis.com/token', userinfo_endpoint: 'https://openidconnect.googleapis.com/v1/userinfo' })
        : json(this.discoveryStatus, {});
    }
    const service = FakeGoogle.serviceOf(host, path);
    if (service && this.disabledApis.has(service)) {
      // Google's documented shape: the ErrorInfo names the service; the message names the project (never read by the adapter).
      return json(403, {
        error: {
          code: 403,
          message: `${service} has not been used in project 123456789012 before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/${service}/overview?project=123456789012 (fake message)`,
          status: 'PERMISSION_DENIED',
          errors: [{ reason: 'accessNotConfigured', domain: 'usageLimits', message: 'fake' }],
          details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'SERVICE_DISABLED', domain: 'googleapis.com', metadata: { service, consumer: 'projects/123456789012' } }],
        },
      });
    }
    const account = this.account(rec);
    if (!account) return gerr(401, 'UNAUTHENTICATED', 'authError', 'Invalid Credentials');
    if (host === 'openidconnect.googleapis.com') return json(200, { sub: account.sub, email: account.email, name: account.name, email_verified: true });
    if (host === 'gmail.googleapis.com') return this.gmail(rec, account, path.replace('/gmail/v1/users/me', ''));
    if (host === 'www.googleapis.com' && path.startsWith('/calendar/v3')) return this.calendar(rec, account, path.replace('/calendar/v3', ''));
    if (host === 'www.googleapis.com' && path.startsWith('/upload/drive/v3')) return rec.query.uploadType?.[0] === 'resumable' ? this.resumable(rec, account, raw) : this.upload(rec, account);
    if (host === 'www.googleapis.com' && path.startsWith('/drive/v3')) return this.drive(rec, account, path.replace('/drive/v3', ''));
    if (host === 'docs.googleapis.com') return this.docsApi(rec, account, path.replace('/v1/documents', ''));
    if (host === 'sheets.googleapis.com') return this.sheetsApi(rec, account, path.replace('/v4/spreadsheets', ''));
    if (host === 'people.googleapis.com') return this.peopleApi(rec, account, path.replace('/v1', ''));
    return gerr(404, 'NOT_FOUND', 'notFound');
  }

  private oauthEndpoint(rec: RecordedRequest): OutboundResponse {
    const f = rec.form ?? {};
    const basic = /^Basic (.+)$/.exec(rec.headers.authorization ?? '')?.[1];
    let id = f.client_id;
    let secret = f.client_secret;
    if (basic) [id, secret] = Buffer.from(basic, 'base64').toString().split(':').map(decodeURIComponent) as [string, string];
    if (id !== this.client.id || (rec.path === '/token' && secret !== this.client.secret)) return json(401, { error: 'invalid_client' });
    if (rec.path === '/revoke') {
      const a = this.accounts.find((x) => x.accessToken === f.token || x.refreshToken === f.token);
      if (!a) return json(400, { error: 'invalid_token' });
      a.revoked = true;
      return json(200, {});
    }
    if (rec.path !== '/token') return json(404, {});
    if (f.grant_type === 'authorization_code') {
      const c = this.codes.get(f.code ?? '');
      this.codes.delete(f.code ?? '');
      if (!c) return json(400, { error: 'invalid_grant' });
      const challenge = createHash('sha256').update(f.code_verifier ?? '').digest('base64url');
      if (challenge !== c.pending.challenge || f.redirect_uri !== c.pending.redirectUri) return json(400, { error: 'invalid_grant' });
      c.account.scopes = [...new Set([...c.account.scopes, ...c.scopes])];
      c.account.revoked = false;
      c.account.accessToken = `fake-access-${randomUUID()}`;
      return json(200, { access_token: c.account.accessToken, expires_in: 3599, token_type: 'Bearer', scope: c.scopes.join(' '), ...(c.noRefresh ? {} : { refresh_token: c.account.refreshToken }) });
    }
    if (f.grant_type === 'refresh_token') {
      const a = this.accounts.find((x) => x.refreshToken === f.refresh_token);
      if (!a || a.revoked) return json(400, { error: 'invalid_grant' });
      a.accessToken = `fake-access-${randomUUID()}`;
      return json(200, { access_token: a.accessToken, expires_in: 3599, token_type: 'Bearer', scope: a.scopes.join(' ') });
    }
    return json(400, { error: 'unsupported_grant_type' });
  }

  private needs(a: FakeGoogleAccount, ...scopes: string[]): OutboundResponse | null {
    return a.hasScope(...scopes) ? null : json(403, { error: { code: 403, message: 'Request had insufficient authentication scopes.', status: 'PERMISSION_DENIED', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' }] } });
  }

  // ---- Gmail -----------------------------------------------------------------------------------------------------------------

  private payloadOf(m: GmailMessage) {
    const textPart = (mime: string, s: string) => ({ partId: '0', mimeType: mime, filename: '', headers: [{ name: 'Content-Type', value: `${mime}; charset=UTF-8` }], body: { size: Buffer.byteLength(s), data: b64u(s) } });
    const bodies = [...(m.text !== null ? [textPart('text/plain', m.text)] : []), ...(m.html !== null ? [textPart('text/html', m.html)] : [])];
    const body = bodies.length > 1 ? { partId: '', mimeType: 'multipart/alternative', filename: '', headers: [], body: { size: 0 }, parts: bodies } : (bodies[0] ?? textPart('text/plain', ''));
    if (m.attachments.length === 0) return { ...body, headers: [...m.headers, ...(body.headers ?? [])] };
    return {
      partId: '',
      mimeType: 'multipart/mixed',
      filename: '',
      headers: m.headers,
      body: { size: 0 },
      parts: [body, ...m.attachments.map((a) => ({ partId: a.id, mimeType: a.mimeType, filename: a.filename, headers: [], body: { size: a.size === undefined ? a.bytes.length : (a.size ?? 0), attachmentId: a.id } }))],
    };
  }

  private gmailMatch(m: GmailMessage, q: string | undefined, labelIds: string[]): boolean {
    if (labelIds.some((l) => !m.labelIds.includes(l))) return false;
    if (!q) return true;
    const hv = (n: string) => (m.headers.find((h) => h.name.toLowerCase() === n)?.value ?? '').toLowerCase();
    for (const t of q.matchAll(/(-?[a-z]+:)?("[^"]*"|\S+)/g)) {
      const op = t[1] ?? '';
      const val = t[2]!.replace(/^"|"$/g, '').toLowerCase();
      if (op === 'from:' && !hv('from').includes(val)) return false;
      if (op === 'to:' && !hv('to').includes(val)) return false;
      if (op === 'subject:' && !hv('subject').includes(val)) return false;
      if (op === 'after:' && !(m.internalDate / 1000 >= Number(val))) return false;
      if (op === 'before:' && !(m.internalDate / 1000 < Number(val))) return false;
      if (op === 'is:' && val === 'unread' && !m.labelIds.includes('UNREAD')) return false;
      if (op === 'is:' && val === 'read' && m.labelIds.includes('UNREAD')) return false;
      if (op === 'has:' && val === 'attachment' && m.attachments.length === 0) return false;
      if (op === '-has:' && val === 'attachment' && m.attachments.length > 0) return false;
      if (op === '') {
        const hay = `${hv('subject')} ${(m.text ?? '').toLowerCase()} ${(m.html ?? '').toLowerCase()}`;
        if (!hay.includes(val)) return false;
      }
    }
    return true;
  }

  private gmail(rec: RecordedRequest, a: FakeGoogleAccount, path: string): FakeResponse {
    const read = [SCOPE.gmailRead, SCOPE.gmailModify];
    const qp = (k: string) => rec.query[k]?.[0];
    if (rec.method === 'GET' && path === '/labels') return this.needs(a, ...read) ?? json(200, { labels: a.labels });
    if (rec.method === 'GET' && path === '/messages') {
      const denied = this.needs(a, ...read);
      if (denied) return denied;
      const hits = a.messages.filter((m) => this.gmailMatch(m, qp('q'), rec.query.labelIds ?? [])).sort((x, y) => y.internalDate - x.internalDate);
      const start = Number(qp('pageToken') ?? 0);
      const size = Number(qp('maxResults') ?? 100);
      const slice = hits.slice(start, start + size);
      return json(200, { ...(slice.length ? { messages: slice.map((m) => ({ id: m.id, threadId: m.threadId })) } : {}), ...(start + size < hits.length ? { nextPageToken: String(start + size) } : {}), resultSizeEstimate: hits.length });
    }
    let m = /^\/messages\/([^/]+)$/.exec(path);
    if (rec.method === 'GET' && m) {
      const denied = this.needs(a, ...read);
      if (denied) return denied;
      const msg = a.messages.find((x) => x.id === decodeURIComponent(m![1]!));
      if (!msg) return gerr(404, 'NOT_FOUND', 'notFound', 'Requested entity was not found.');
      return json(200, { id: msg.id, threadId: msg.threadId, labelIds: msg.labelIds, snippet: (msg.text ?? '').slice(0, 80).replace(/'/g, '&#39;'), internalDate: String(msg.internalDate), payload: this.payloadOf(msg) });
    }
    m = /^\/messages\/([^/]+)\/attachments\/([^/]+)$/.exec(path);
    if (rec.method === 'GET' && m) {
      const denied = this.needs(a, ...read);
      if (denied) return denied;
      const att = a.messages.find((x) => x.id === decodeURIComponent(m![1]!))?.attachments.find((x) => x.id === decodeURIComponent(m![2]!));
      if (!att) return gerr(404, 'NOT_FOUND', 'notFound');
      // E57.21: a request for the content can be made to fail (`failNextMedia`), as for a Drive file.
      const stub = this.mediaStubs.find((x) => x.times > 0);
      if (stub) {
        stub.times--;
        return json(stub.stub.status, stub.stub.body ?? {}, stub.stub.headers);
      }
      // `send` reads the JSON; `open` streams the same document, the content base64url-encoded as it is produced.
      const size = att.body ? (att.size ?? 0) : att.bytes.length;
      return { status: 200, headers: { 'content-type': 'application/json; charset=UTF-8' }, body: att.body ? '' : JSON.stringify({ size, data: b64u(att.bytes) }), media: () => base64JsonStream(size, att.body ? att.body() : Readable.from([att.bytes])) };
    }
    if (rec.method === 'POST' && path === '/messages/send') {
      const denied = this.needs(a, SCOPE.gmailSend, SCOPE.gmailModify);
      if (denied) return denied;
      const body = rec.json as { raw?: string; threadId?: string };
      const s = parseRaw(`sent-${a.sent.length + 1}-${randomUUID().slice(0, 6)}`, body.raw ?? '', body.threadId ?? null);
      a.sent.push(s);
      return json(200, { id: s.id, threadId: s.threadId ?? `t-${s.id}`, labelIds: ['SENT'] });
    }
    if (rec.method === 'POST' && path === '/drafts') {
      const denied = this.needs(a, SCOPE.gmailModify);
      if (denied) return denied;
      const body = rec.json as { message?: { raw?: string; threadId?: string } };
      const id = `draft-${randomUUID().slice(0, 8)}`;
      a.drafts.set(id, parseRaw(id, body.message?.raw ?? '', body.message?.threadId ?? null));
      return json(200, { id, message: { id: `dm-${id}` } });
    }
    if (rec.method === 'POST' && path === '/drafts/send') {
      const denied = this.needs(a, SCOPE.gmailModify, SCOPE.gmailSend);
      if (denied) return denied;
      const id = (rec.json as { id?: string }).id ?? '';
      const d = a.drafts.get(id);
      if (!d) return gerr(404, 'NOT_FOUND', 'notFound');
      a.drafts.delete(id);
      a.sent.push({ ...d, id: `sent-${d.id}` });
      return json(200, { id: `sent-${d.id}`, labelIds: ['SENT'] });
    }
    m = /^\/messages\/([^/]+)\/modify$/.exec(path);
    if (rec.method === 'POST' && m) {
      const denied = this.needs(a, SCOPE.gmailModify);
      if (denied) return denied;
      const msg = a.messages.find((x) => x.id === decodeURIComponent(m![1]!));
      if (!msg) return gerr(404, 'NOT_FOUND', 'notFound');
      const b = rec.json as { addLabelIds?: string[]; removeLabelIds?: string[] };
      msg.labelIds = [...new Set([...msg.labelIds, ...(b.addLabelIds ?? [])])].filter((l) => !(b.removeLabelIds ?? []).includes(l));
      return json(200, { id: msg.id, labelIds: msg.labelIds });
    }
    return gerr(404, 'NOT_FOUND', 'notFound');
  }

  // ---- People (contacts, E39.12) ---------------------------------------------------------------------------------------------

  /** `people:searchContacts` as documented: a prefix match on names, nicknames, addresses, numbers and organizations; at most 30. */
  private peopleApi(rec: RecordedRequest, a: FakeGoogleAccount, path: string): OutboundResponse {
    const denied = this.needs(a, SCOPE.contactsRead, SCOPE.contacts);
    if (denied) return denied;
    const qp = (k: string) => rec.query[k]?.[0];
    if (rec.method === 'GET' && path === '/people/me/connections') return json(200, { connections: a.people.slice(0, Number(qp('pageSize') ?? 10)), totalPeople: a.people.length });
    if (rec.method !== 'GET' || path !== '/people:searchContacts') return gerr(404, 'NOT_FOUND', 'notFound');
    if (!qp('readMask')) return gerr(400, 'INVALID_ARGUMENT', 'badRequest', 'readMask is required');
    const q = (qp('query') ?? '').toLowerCase();
    if (!q) {
      a.contactWarmups += 1;
      return json(200, {});
    }
    const size = Math.min(30, Number(qp('pageSize') ?? 10) || 10);
    const words = (p: FakePerson): string[] =>
      [...(p.names ?? []).map((n) => n.displayName), ...(p.nicknames ?? []).map((n) => n.value), ...(p.emailAddresses ?? []).map((e) => e.value), ...(p.phoneNumbers ?? []).map((n) => n.value), ...(p.organizations ?? []).map((o) => o.name)]
        .filter((t): t is string => typeof t === 'string')
        .flatMap((t) => [t.toLowerCase(), ...t.toLowerCase().split(/\s+/)]);
    const hits = a.people.filter((p) => words(p).some((w) => w.startsWith(q)));
    return json(200, hits.length ? { results: hits.slice(0, size).map((person) => ({ person })) } : {});
  }

  // ---- Calendar --------------------------------------------------------------------------------------------------------------

  private calendar(rec: RecordedRequest, a: FakeGoogleAccount, path: string): OutboundResponse {
    const read = [SCOPE.calendarRead, SCOPE.calendarEvents, SCOPE.calendar];
    const write = [SCOPE.calendarEvents, SCOPE.calendar];
    const qp = (k: string) => rec.query[k]?.[0];
    if (rec.method === 'GET' && path === '/users/me/calendarList') return this.needs(a, ...read) ?? json(200, { items: a.calendars });
    if (rec.method === 'POST' && path === '/freeBusy') {
      const denied = this.needs(a, ...read);
      if (denied) return denied;
      const b = rec.json as { timeMin: string; timeMax: string; items: { id: string }[] };
      return json(200, { calendars: Object.fromEntries(b.items.map((i) => [i.id, { busy: a.busy.filter((x) => x.calendarId === i.id && x.end > b.timeMin && x.start < b.timeMax).map((x) => ({ start: x.start, end: x.end })) }])) });
    }
    let m = /^\/calendars\/([^/]+)\/events$/.exec(path);
    if (m && rec.method === 'GET') {
      const denied = this.needs(a, ...read);
      if (denied) return denied;
      const cal = decodeURIComponent(m[1]!);
      const timeMin = qp('timeMin') ?? '';
      const timeMax = qp('timeMax') ?? '';
      const text = (qp('q') ?? '').toLowerCase();
      const hits = a.events.filter((e) => e.calendarId === cal && String((e.body.end as { dateTime?: string; date?: string }).dateTime ?? (e.body.end as { date?: string }).date) > timeMin.slice(0, 10) && String((e.body.start as { dateTime?: string; date?: string }).dateTime ?? (e.body.start as { date?: string }).date) < timeMax && (!text || String(e.body.summary).toLowerCase().includes(text)));
      const start = Number(qp('pageToken') ?? 0);
      const size = Number(qp('maxResults') ?? 250);
      return json(200, { items: hits.slice(start, start + size).map((e) => ({ id: e.id, status: 'confirmed', ...e.body })), ...(start + size < hits.length ? { nextPageToken: String(start + size) } : {}) });
    }
    if (m && rec.method === 'POST') {
      const denied = this.needs(a, ...write);
      if (denied) return denied;
      const cal = decodeURIComponent(m[1]!);
      const body = rec.json as Record<string, unknown>;
      const id = String(body.id ?? randomUUID());
      if (a.events.some((e) => e.id === id) || a.deletedEvents.has(id)) return gerr(409, 'ALREADY_EXISTS', 'duplicate', 'The requested identifier already exists.');
      const stored = { ...body };
      delete stored.id;
      if ((body as { conferenceData?: unknown }).conferenceData) (stored as Record<string, unknown>).hangoutLink = 'https://meet.example.test/fake';
      const attendees = (body.attendees as { email: string; displayName?: string }[] | undefined)?.map((x) => ({ ...x, responseStatus: 'needsAction' }));
      if (attendees) stored.attendees = attendees;
      a.events.push({ id, calendarId: cal, body: stored, sendUpdates: qp('sendUpdates') ?? null });
      return json(200, { id, status: 'confirmed', ...stored });
    }
    m = /^\/calendars\/([^/]+)\/events\/([^/]+)$/.exec(path);
    if (m) {
      const cal = decodeURIComponent(m[1]!);
      const eid = decodeURIComponent(m[2]!);
      const ev = a.events.find((e) => e.id === eid && e.calendarId === cal);
      if (rec.method === 'GET') {
        const denied = this.needs(a, ...read);
        if (denied) return denied;
        return ev ? json(200, { id: ev.id, status: 'confirmed', ...ev.body }) : gerr(404, 'NOT_FOUND', 'notFound');
      }
      const denied = this.needs(a, ...write);
      if (denied) return denied;
      if (rec.method === 'PATCH') {
        if (!ev) return gerr(404, 'NOT_FOUND', 'notFound');
        Object.assign(ev.body, rec.json as object);
        ev.sendUpdates = qp('sendUpdates') ?? null;
        return json(200, { id: ev.id, status: 'confirmed', ...ev.body });
      }
      if (rec.method === 'DELETE') {
        if (!ev) return a.deletedEvents.has(eid) ? gerr(410, 'GONE', 'deleted', 'Resource has been deleted') : gerr(404, 'NOT_FOUND', 'notFound');
        a.events.splice(a.events.indexOf(ev), 1);
        a.deletedEvents.add(eid);
        a.deletionNotify.set(eid, qp('sendUpdates') ?? null);
        return { status: 204, headers: {}, body: '' };
      }
    }
    return gerr(404, 'NOT_FOUND', 'notFound');
  }

  // ---- Drive -----------------------------------------------------------------------------------------------------------------

  private canSee(a: FakeGoogleAccount, f: DriveFile): boolean {
    if (f.trashed) return false;
    return a.hasScope(DRIVE_FULL_SCOPE) || (f.visible && a.hasScope(SCOPE.driveFile));
  }

  private fileOut(f: DriveFile) {
    return { id: f.id, name: f.name, mimeType: f.mimeType, parents: f.parents, modifiedTime: f.modifiedTime, webViewLink: `https://drive.example.test/${f.id}`, ...(f.size !== undefined ? { size: String(f.size) } : {}), ...(f.sha256 ? { sha256Checksum: f.sha256 } : {}) };
  }

  private drive(rec: RecordedRequest, a: FakeGoogleAccount, path: string): FakeResponse {
    const qp = (k: string) => rec.query[k]?.[0];
    if (rec.method === 'GET' && (qp('alt') === 'media' || path.endsWith('/export'))) {
      const stub = this.mediaStubs.find((x) => x.times > 0);
      if (stub) {
        stub.times--;
        return json(stub.stub.status, stub.stub.body ?? {}, stub.stub.headers);
      }
    }
    if (rec.method === 'GET' && path === '/about') return this.needs(a, SCOPE.driveFile, DRIVE_FULL_SCOPE) ?? json(200, { user: { kind: 'drive#user' } });
    if (rec.method === 'GET' && path === '/files') {
      const denied = this.needs(a, SCOPE.driveFile, DRIVE_FULL_SCOPE);
      if (denied) return denied;
      const q = qp('q') ?? '';
      let hits = a.files.filter((f) => this.canSee(a, f));
      // As Drive: `name contains` matches any file's or folder's name; `fullText contains` matches a file's name or content, never
      // a folder (a folder has no content, E58.11). `(name contains 'a' or fullText contains 'a')` is either.
      const lit = (v: string) => v.replace(/\\(.)/g, '$1').toLowerCase();
      const byName = (f: DriveFile, v: string) => f.name.toLowerCase().includes(lit(v));
      const byFullText = (f: DriveFile, v: string) => f.mimeType !== 'application/vnd.google-apps.folder' && byName(f, v);
      const V = "'((?:[^'\\\\]|\\\\.)*)'";
      let rest = q;
      for (const m of q.matchAll(new RegExp(`\\(name contains ${V} or fullText contains ${V}\\)`, 'g'))) {
        hits = hits.filter((f) => byName(f, m[1]!) || byFullText(f, m[2]!));
        rest = rest.replace(m[0], '');
      }
      for (const m of rest.matchAll(new RegExp(`fullText contains ${V}`, 'g'))) hits = hits.filter((f) => byFullText(f, m[1]!));
      for (const m of rest.matchAll(new RegExp(`name contains ${V}`, 'g'))) hits = hits.filter((f) => byName(f, m[1]!));
      const mt = /mimeType = '([^']+)'/.exec(q)?.[1];
      if (mt) hits = hits.filter((f) => f.mimeType === mt);
      const parent = /'((?:[^'\\]|\\.)*)' in parents/.exec(q)?.[1];
      if (parent) hits = hits.filter((f) => f.parents.includes(parent));
      const start = Number(qp('pageToken') ?? 0);
      const size = Number(qp('pageSize') ?? 100);
      return json(200, { files: hits.slice(start, start + size).map((f) => this.fileOut(f)), ...(start + size < hits.length ? { nextPageToken: String(start + size) } : {}) });
    }
    const m = /^\/files\/([^/]+)$/.exec(path);
    if (rec.method === 'GET' && m) {
      const denied = this.needs(a, SCOPE.driveFile, DRIVE_FULL_SCOPE);
      if (denied) return denied;
      const f = a.files.find((x) => x.id === decodeURIComponent(m[1]!));
      if (!f || !this.canSee(a, f)) return gerr(404, 'NOT_FOUND', 'notFound', `File not found: ${f?.name ?? m[1]}.`);
      if (qp('alt') !== 'media') return json(200, this.fileOut(f));
      // A native document has no bytes of its own: Google refuses `alt=media` for it.
      if (f.mimeType.startsWith('application/vnd.google-apps.')) return gerr(403, 'PERMISSION_DENIED', 'fileNotDownloadable', `Only files with binary content can be downloaded: ${f.name}`);
      const bytes = a.uploads.get(f.id) ?? Buffer.alloc(0);
      return { status: 200, headers: { 'content-type': f.mimeType }, body: '', media: f.body ?? (() => Readable.from([bytes])) };
    }
    const ex = /^\/files\/([^/]+)\/export$/.exec(path);
    if (rec.method === 'GET' && ex) {
      const denied = this.needs(a, SCOPE.driveFile, DRIVE_FULL_SCOPE);
      if (denied) return denied;
      const f = a.files.find((x) => x.id === decodeURIComponent(ex[1]!));
      if (!f || !this.canSee(a, f)) return gerr(404, 'NOT_FOUND', 'notFound', `File not found: ${f?.name ?? ex[1]}.`);
      if (!f.mimeType.startsWith('application/vnd.google-apps.')) return gerr(403, 'PERMISSION_DENIED', 'fileNotExportable', `Export only supports Docs Editors files: ${f.name}`);
      if (f.exportTooLarge) return gerr(403, 'PERMISSION_DENIED', 'exportSizeLimitExceeded', `This file is too large to be exported: ${f.name}`);
      const mime = qp('mimeType') ?? '';
      // What a real export holds is the document in that format; the fake marks the format and carries the text.
      const text = a.docs.get(f.id) ?? JSON.stringify([...(a.sheets.get(f.id)?.values() ?? [])]);
      const exported = Buffer.from(`EXPORT(${mime})\n${text}`);
      return { status: 200, headers: { 'content-type': mime }, body: '', media: f.body ?? (() => Readable.from([exported])) };
    }
    if (rec.method === 'PATCH' && m) {
      const denied = this.needs(a, SCOPE.driveFile, DRIVE_FULL_SCOPE);
      if (denied) return denied;
      const f = a.files.find((x) => x.id === decodeURIComponent(m[1]!));
      if (!f || !this.canSee(a, f)) return gerr(404, 'NOT_FOUND', 'notFound', `File not found: ${m[1]}.`);
      if ((rec.json as { trashed?: boolean } | undefined)?.trashed === true) f.trashed = true;
      return json(200, { id: f.id });
    }
    if (rec.method === 'POST' && path === '/files') {
      const denied = this.needs(a, SCOPE.driveFile, DRIVE_FULL_SCOPE);
      if (denied) return denied;
      const b = rec.json as { name: string; mimeType: string; parents?: string[] };
      const f: DriveFile = { id: `file-${randomUUID().slice(0, 12)}`, name: b.name, mimeType: b.mimeType, parents: b.parents ?? [], modifiedTime: isoNow(), visible: true };
      a.files.push(f);
      if (f.mimeType === 'application/vnd.google-apps.document') a.docs.set(f.id, '');
      if (f.mimeType === 'application/vnd.google-apps.spreadsheet') a.sheets.set(f.id, new Map([['Sheet1', []]]));
      return json(200, this.fileOut(f));
    }
    return gerr(404, 'NOT_FOUND', 'notFound');
  }

  /**
   * E57.20: Drive's resumable upload, as documented. A POST opens a session (its address in `Location`); a PUT with
   * `Content-Range: bytes a-b/total` adds a part (every part but the last a multiple of 256 KiB) and answers 308 with the `Range`
   * held, or the file once complete; `bytes *\/total` with no body asks the status; DELETE cancels (499). A part that does not start
   * where the session is gets 308 with what it holds, so the client resumes.
   */
  private resumable(rec: RecordedRequest, a: FakeGoogleAccount, raw: Buffer | null): OutboundResponse {
    const denied = this.needs(a, SCOPE.driveFile, DRIVE_FULL_SCOPE);
    if (denied) return denied;
    const uploadId = rec.query.upload_id?.[0];
    if (rec.method === 'POST' && !uploadId) {
      const meta = (rec.json ?? {}) as { name?: string; mimeType?: string; parents?: string[] };
      for (const p of meta.parents ?? []) if (!a.files.some((f) => f.id === p && this.canSee(a, f))) return gerr(404, 'NOT_FOUND', 'notFound');
      const id = `up-${randomUUID()}`;
      a.uploadSessions.set(id, { name: meta.name ?? 'untitled', mimeType: meta.mimeType ?? rec.headers['x-upload-content-type'] ?? 'application/octet-stream', parents: meta.parents ?? [], next: 0, hash: createHash('sha256'), held: [] });
      return json(200, {}, { location: `https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=${id}` });
    }
    const session = uploadId ? a.uploadSessions.get(uploadId) : undefined;
    if (!session || !uploadId) return gerr(404, 'NOT_FOUND', 'notFound');
    if (rec.method === 'DELETE') {
      a.uploadSessions.delete(uploadId);
      a.uploadsCancelled++;
      return json(499, {});
    }
    if (rec.method !== 'PUT') return gerr(400, 'INVALID_ARGUMENT', 'badRequest');
    const held = (): Record<string, string> => (session.next > 0 ? { range: `bytes=0-${session.next - 1}` } : {});
    const cr = rec.headers['content-range'] ?? '';
    const ask = /^bytes \*\/(\d+)$/.exec(cr);
    const part = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(cr);
    const bytes = raw ?? Buffer.alloc(0);
    if (ask && bytes.length === 0) {
      const total = Number(ask[1]);
      if (total === 0 || session.next === total) return this.finishUpload(a, uploadId, session, total);
      return json(308, {}, held());
    }
    if (!part) return gerr(400, 'INVALID_ARGUMENT', 'badRequest');
    const from = Number(part[1]);
    const to = Number(part[2]);
    const total = Number(part[3]);
    if (to - from + 1 !== bytes.length || to >= total) return gerr(400, 'INVALID_ARGUMENT', 'badRequest');
    if (from !== session.next) return json(308, {}, held());
    if (to < total - 1 && bytes.length % (256 * 1024) !== 0) return gerr(400, 'INVALID_ARGUMENT', 'badRequest');
    session.hash.update(bytes);
    if (session.held) {
      session.held.push(Buffer.from(bytes));
      if (to + 1 > 64 * 1024 * 1024) session.held = null;
    }
    session.next = to + 1;
    if (session.next < total) return json(308, {}, held());
    return this.finishUpload(a, uploadId, session, total);
  }

  private finishUpload(a: FakeGoogleAccount, uploadId: string, s: ResumableSession, total: number): OutboundResponse {
    a.uploadSessions.delete(uploadId);
    const sha256 = s.hash.digest('hex');
    const f: DriveFile = { id: `file-${randomUUID().slice(0, 12)}`, name: s.name, mimeType: s.mimeType, parents: s.parents, modifiedTime: isoNow(), size: total, visible: true, sha256 };
    a.files.push(f);
    if (s.held) a.uploads.set(f.id, Buffer.concat(s.held));
    a.uploadDigests.set(f.id, { size: total, sha256 });
    return json(200, this.fileOut(f));
  }

  private upload(rec: RecordedRequest, a: FakeGoogleAccount): OutboundResponse {
    const denied = this.needs(a, SCOPE.driveFile, DRIVE_FULL_SCOPE);
    if (denied) return denied;
    const boundary = /boundary=(\S+)/.exec(rec.headers['content-type'] ?? '')?.[1];
    if (!boundary || !rec.text) return gerr(400, 'INVALID_ARGUMENT', 'badRequest');
    const parts = rec.text.split(`--${boundary}`).slice(1, -1).map((p) => p.replace(/^\r\n/, '').replace(/\r\n$/, ''));
    const [metaPart, mediaPart] = parts;
    if (!metaPart || !mediaPart) return gerr(400, 'INVALID_ARGUMENT', 'badRequest');
    const meta = JSON.parse(metaPart.split('\r\n\r\n')[1]!) as { name: string; parents?: string[]; mimeType?: string };
    const [mh, ...mb] = mediaPart.split('\r\n\r\n');
    const mime = /Content-Type: (\S+)/i.exec(mh!)?.[1] ?? 'application/octet-stream';
    const bytes = /base64/i.test(mh!) ? Buffer.from(mb.join('\r\n\r\n'), 'base64') : Buffer.from(mb.join('\r\n\r\n'));
    // A Word file uploaded with a Google Doc as its target type is converted, as Drive does (E57.31): a document whose text is the file's.
    const converts = meta.mimeType === 'application/vnd.google-apps.document' && mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    if (meta.mimeType && !converts) return gerr(400, 'INVALID_ARGUMENT', 'badRequest');
    const f: DriveFile = { id: `file-${randomUUID().slice(0, 12)}`, name: meta.name, mimeType: converts ? meta.mimeType! : mime, parents: meta.parents ?? [], modifiedTime: isoNow(), size: bytes.length, visible: true };
    a.files.push(f);
    a.uploads.set(f.id, bytes);
    if (converts) a.docs.set(f.id, docxToText(bytes));
    return json(200, this.fileOut(f));
  }

  // ---- Docs ------------------------------------------------------------------------------------------------------------------

  private docsApi(rec: RecordedRequest, a: FakeGoogleAccount, path: string): OutboundResponse {
    const write = [SCOPE.documents];
    const read = [SCOPE.documents, SCOPE.documentsRead];
    const batch = /^\/([^/]+):batchUpdate$/.exec(path);
    if (rec.method === 'POST' && batch) {
      const denied = this.needs(a, ...write);
      if (denied) return denied;
      const id = decodeURIComponent(batch[1]!);
      if (!a.docs.has(id)) return gerr(404, 'NOT_FOUND', 'notFound');
      for (const r of (rec.json as { requests: { insertText?: { text: string } }[] }).requests) if (r.insertText) a.docs.set(id, a.docs.get(id)! + r.insertText.text);
      return json(200, { documentId: id, replies: [{}] });
    }
    const m = /^\/([^/]+)$/.exec(path);
    if (rec.method === 'GET' && m) {
      const denied = this.needs(a, ...read);
      if (denied) return denied;
      const id = decodeURIComponent(m[1]!);
      const text = a.docs.get(id);
      if (text === undefined) return gerr(404, 'NOT_FOUND', 'notFound', 'Requested entity was not found.');
      const content = text.split(/(?<=\n)/).filter(Boolean).map((line) => ({ paragraph: { elements: [{ textRun: { content: line.endsWith('\n') ? line : `${line}\n` } }] } }));
      return json(200, { documentId: id, body: { content } });
    }
    return gerr(404, 'NOT_FOUND', 'notFound');
  }

  // ---- Sheets ----------------------------------------------------------------------------------------------------------------

  private sheetsApi(rec: RecordedRequest, a: FakeGoogleAccount, path: string): OutboundResponse {
    const write = [SCOPE.sheets];
    const read = [SCOPE.sheets, SCOPE.sheetsRead];
    const m = /^\/([^/]+)\/values\/([^/:]+)(:append)?$/.exec(path);
    if (!m) return gerr(404, 'NOT_FOUND', 'notFound');
    const id = decodeURIComponent(m[1]!);
    const range = decodeURIComponent(m[2]!);
    const tabs = a.sheets.get(id);
    const need = rec.method === 'GET' ? read : write;
    const denied = this.needs(a, ...need);
    if (denied) return denied;
    if (!tabs) return gerr(404, 'NOT_FOUND', 'notFound', 'Requested entity was not found.');
    const tabName = /^'((?:[^']|'')*)'(?:!|$)/.exec(range)?.[1]?.replace(/''/g, "'") ?? [...tabs.keys()][0]!;
    const rows = tabs.get(tabName);
    if (!rows) return gerr(400, 'INVALID_ARGUMENT', 'badRequest', 'Unable to parse range');
    const a1 = range.includes('!') ? range.slice(range.indexOf('!') + 1) : /^'/.test(range) ? '' : range;
    if (rec.method === 'GET') {
      const lastRow = /[A-Za-z]+(\d+)$/.exec(a1)?.[1];
      const cap = lastRow ? Number(lastRow) : rows.length;
      return json(200, { range, majorDimension: 'ROWS', values: rows.slice(0, cap) });
    }
    const body = rec.json as { values: unknown[][] };
    if (m[3]) {
      const first = rows.length + 1;
      rows.push(...body.values.map((r) => [...r]));
      return json(200, { spreadsheetId: id, updates: { updatedRange: `${tabName}!A${first}:${colName(Math.max(...body.values.map((r) => r.length)))}${rows.length}`, updatedRows: body.values.length, updatedCells: body.values.reduce((n, r) => n + r.length, 0) } });
    }
    // values.update: the values over the cells from the range's first cell; a null is skipped (the cell stays as it is), as at Google.
    const start = /^([A-Za-z]+)(\d+)/.exec(a1 || 'A1');
    const c0 = start ? [...start[1]!.toUpperCase()].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1 : 0;
    const r0 = start ? Number(start[2]) - 1 : 0;
    body.values.forEach((row, i) => {
      while (rows.length <= r0 + i) rows.push([]);
      const target = rows[r0 + i]!;
      row.forEach((v, j) => {
        if (v === null) return;
        while (target.length <= c0 + j) target.push(null);
        target[c0 + j] = v;
      });
    });
    return json(200, { spreadsheetId: id, updatedRange: range });
  }
}

const colName = (n: number): string => String.fromCharCode(64 + Math.min(26, Math.max(1, n)));

// ---- A small independent MIME reader for what the adapter sends --------------------------------------------------------------

function unfold(block: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const lines = block.split('\r\n');
  const unfolded: string[] = [];
  for (const l of lines) {
    if (/^[ \t]/.test(l) && unfolded.length) unfolded[unfolded.length - 1] += l;
    else unfolded.push(l);
  }
  for (const l of unfolded) {
    const i = l.indexOf(':');
    if (i > 0) (out[l.slice(0, i).toLowerCase()] ??= []).push(l.slice(i + 1).trim());
  }
  return out;
}

function parseEntity(raw: string): { headers: Record<string, string[]>; text: string | null; html: string | null; attachments: SentMessage['attachments'] } {
  const idx = raw.indexOf('\r\n\r\n');
  const headers = unfold(idx < 0 ? raw : raw.slice(0, idx));
  const body = idx < 0 ? '' : raw.slice(idx + 4);
  const ct = headers['content-type']?.[0] ?? 'text/plain';
  const boundary = /boundary="?([^";]+)"?/.exec(ct)?.[1];
  const result = { headers, text: null as string | null, html: null as string | null, attachments: [] as SentMessage['attachments'] };
  if (boundary && ct.startsWith('multipart/')) {
    for (const part of body.split(`--${boundary}`).slice(1)) {
      if (part.startsWith('--')) break;
      const sub = parseEntity(part.replace(/^\r\n/, ''));
      result.text ??= sub.text;
      result.html ??= sub.html;
      result.attachments.push(...sub.attachments);
    }
    return result;
  }
  const decoded = /base64/i.test(headers['content-transfer-encoding']?.[0] ?? '') ? Buffer.from(body.replace(/\s+/g, ''), 'base64') : Buffer.from(body, 'utf8');
  const disp = headers['content-disposition']?.[0] ?? '';
  if (/attachment/i.test(disp)) {
    const star = /filename\*=UTF-8''([^;]+)/i.exec(disp)?.[1];
    const plain = /filename="([^"]*)"/i.exec(disp)?.[1];
    result.attachments.push({ filename: star ? decodeURIComponent(star) : (plain ?? ''), contentType: ct.split(';')[0]!.trim(), bytes: decoded });
  } else if (ct.startsWith('text/html')) result.html = decoded.toString('utf8');
  else result.text = decoded.toString('utf8');
  return result;
}

function parseRaw(id: string, rawB64u: string, threadId: string | null): SentMessage {
  const raw = Buffer.from(rawB64u, 'base64url').toString('utf8');
  const e = parseEntity(raw);
  return { id, raw, headers: e.headers, text: e.text, html: e.html, attachments: e.attachments, threadId };
}
