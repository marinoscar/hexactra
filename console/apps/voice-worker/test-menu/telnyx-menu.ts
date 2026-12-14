// The test phone menu, live (E64.23, #1526; owner guide `console/docs/phone-calls.md`, "The test phone menu"). A second Telnyx number the
// project controls, driven by Telnyx Call Control: it plays the menu script (`menu-script.ts`, the same one CI's end-to-end plays through
// the worker's media seam) and records what it received. A second number of the same Call Control application is the test "owner": it
// answers a transfer and says one line.
//
// Run it where Telnyx can reach it over HTTPS (beside the console under test):
//   TELNYX_API_KEY=… TELNYX_PUBLIC_KEY=… MENU_NUMBER=+1… OWNER_NUMBER=+1… MENU_CONTROL_TOKEN=… [HOLD_AUDIO_URL=https://…] [PORT=8790] \
//     npx ts-node --transpile-only apps/voice-worker/test-menu/telnyx-menu.ts
// and point the Call Control application's webhook at https://<host>/telnyx/webhook.
//
// Routes:
//   POST /telnyx/webhook      Telnyx's events, checked with Telnyx's Ed25519 signature (TELNYX_PUBLIC_KEY) and a 5-minute clock window
//   POST /sessions            arm the menu for the next call: { language, holdSeconds, answerValue, choiceDigit }   (Bearer token)
//   GET  /sessions/{id}       what the menu received                                                                  (Bearer token)
//   GET  /health              liveness
//
// The record it serves never holds the account digits: their SHA-256 and their count only, so the e2e compares without the digits
// leaving this process (and they are in no log line here). Nothing is written to disk.
import { createHash, createPublicKey, randomUUID, timingSafeEqual, verify, type KeyObject } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import { TestMenu, type MenuAction, type MenuConfig, type MenuLanguage, type MenuRecord } from './menu-script';

export const TELNYX_API = 'https://api.telnyx.com/v2';
const SIGNATURE_HEADER = 'telnyx-signature-ed25519';
const TIMESTAMP_HEADER = 'telnyx-timestamp';
const MAX_SKEW_S = 300;
const MAX_BODY = 256 * 1024;
const E164 = /^\+[1-9]\d{7,14}$/;

/** The record as served: the account digits replaced by their digest and count. */
export type ServedRecord = Omit<MenuRecord, 'account' | 'digits'> & {
  accountSha256: string | null;
  accountLength: number | null;
  /** Each keypad chunk's stage and count (never the keys of the account prompt). */
  digits: { stage: string; count: number; at: number; keys?: string }[];
  callerNumber: string | null;
};

export interface TelnyxMenuOptions {
  apiKey: string;
  /** Telnyx's public key (base64 of the raw 32-byte Ed25519 key, as the portal shows it). */
  publicKey: string;
  menuNumber: string;
  ownerNumber: string | null;
  controlToken: string;
  holdAudioUrl?: string | null;
  /** How long the person waits for the caller's question before answering (no speech recognition: a pause). */
  personPauseMs?: number;
  /** After the test owner answered a transfer, the person and the owner talk this long, then the menu hangs up (default 15 s). */
  ownerTalkMs?: number;
  /** The menu hangs up on its own after this long (a stuck test never bills for long). */
  maxCallMs?: number;
  fetch?: typeof fetch;
  now?: () => number;
  log?: (line: string) => void;
}

interface Session {
  id: string;
  config: Partial<MenuConfig>;
  menu: TestMenu | null;
  callControlId: string | null;
  callerNumber: string | null;
  timers: NodeJS.Timeout[];
}

const VOICE: Record<MenuLanguage, { voice: string; language: string }> = { en: { voice: 'female', language: 'en-US' }, es: { voice: 'female', language: 'es-MX' } };

/** The raw 32-byte Ed25519 key as a `KeyObject` (SPKI DER prefix + key). */
export function ed25519PublicKey(base64: string): KeyObject {
  const raw = Buffer.from(base64, 'base64');
  if (raw.length !== 32) throw new Error('TELNYX_PUBLIC_KEY must be the 32-byte Ed25519 key in base64');
  return createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]), format: 'der', type: 'spki' });
}

/** Telnyx's webhook signature: Ed25519 over `<timestamp>|<raw body>`, within the clock window. */
export function verifyTelnyxSignature(key: KeyObject, headers: IncomingMessage['headers'], body: string, nowS: number): boolean {
  const sig = headers[SIGNATURE_HEADER];
  const ts = headers[TIMESTAMP_HEADER];
  if (typeof sig !== 'string' || typeof ts !== 'string' || !/^\d{1,12}$/.test(ts)) return false;
  if (Math.abs(nowS - Number(ts)) > MAX_SKEW_S) return false;
  try {
    return verify(null, Buffer.from(`${ts}|${body}`, 'utf8'), key, Buffer.from(sig, 'base64'));
  } catch {
    return false;
  }
}

export function servedRecord(r: MenuRecord, callerNumber: string | null): ServedRecord {
  const { account, digits, ...rest } = r;
  return {
    ...rest,
    accountSha256: account ? createHash('sha256').update(account).digest('hex') : null,
    accountLength: account ? account.length : null,
    digits: digits.map((d) => ({ stage: d.stage, count: d.digits.length, at: d.at, ...(d.stage === 'choice' ? { keys: d.digits } : {}) })),
    callerNumber: callerNumber ? `•••${callerNumber.slice(-4)}` : null,
  };
}

export class TelnyxMenu {
  readonly server: Server;
  private readonly key: KeyObject;
  private readonly fetch: typeof fetch;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly sessions = new Map<string, Session>();
  private armed: Session | null = null;
  private active: Session | null = null;

  constructor(private readonly o: TelnyxMenuOptions) {
    if (!E164.test(o.menuNumber) || (o.ownerNumber !== null && !E164.test(o.ownerNumber))) throw new Error('MENU_NUMBER and OWNER_NUMBER must be E.164');
    if (o.controlToken.length < 24) throw new Error('MENU_CONTROL_TOKEN must be at least 24 characters');
    this.key = ed25519PublicKey(o.publicKey);
    this.fetch = o.fetch ?? fetch;
    this.now = o.now ?? Date.now;
    this.log = o.log ?? ((l) => console.log(l));
    this.server = createServer((req, res) => {
      this.route(req, res).catch(() => send(res, 500, { code: 'internal' }));
    });
  }

  // -------------------------------------------------------------------------------------------------------------------------------
  // HTTP

  private authorized(req: IncomingMessage): boolean {
    const want = Buffer.from(`Bearer ${this.o.controlToken}`);
    const got = Buffer.from(String(req.headers.authorization ?? ''));
    return got.length === want.length && timingSafeEqual(got, want);
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? '/', 'http://menu').pathname;
    const method = req.method ?? 'GET';
    if (method === 'GET' && path === '/health') return send(res, 200, { status: 'ok' });
    const body = await readBody(req);
    if (body === null) return send(res, 413, { code: 'too_large' });
    if (method === 'POST' && path === '/telnyx/webhook') {
      if (!verifyTelnyxSignature(this.key, req.headers, body, Math.floor(this.now() / 1000))) return send(res, 401, { code: 'signature' });
      send(res, 200, { ok: true });
      let event: TelnyxEvent;
      try {
        event = JSON.parse(body) as TelnyxEvent;
      } catch {
        return;
      }
      await this.onEvent(event).catch((e: unknown) => this.log(`event_failed ${e instanceof Error ? e.name : 'error'}`));
      return;
    }
    if (!this.authorized(req)) return send(res, 401, { code: 'unauthorized' });
    if (method === 'POST' && path === '/sessions') {
      let b: { language?: unknown; holdSeconds?: unknown; answerValue?: unknown; choiceDigit?: unknown };
      try {
        b = JSON.parse(body || '{}') as typeof b;
      } catch {
        return send(res, 400, { code: 'bad_request' });
      }
      const language: MenuLanguage = b.language === 'es' ? 'es' : 'en';
      const holdSeconds = typeof b.holdSeconds === 'number' && b.holdSeconds >= 0 && b.holdSeconds <= 600 ? b.holdSeconds : 20;
      const answerValue = typeof b.answerValue === 'string' && /^[\w .,$-]{1,40}$/.test(b.answerValue) ? b.answerValue : '42.17';
      const choiceDigit = typeof b.choiceDigit === 'string' && /^[0-9]$/.test(b.choiceDigit) ? b.choiceDigit : '2';
      const s: Session = { id: randomUUID(), config: { language, holdMs: holdSeconds * 1000, answerValue, choiceDigit }, menu: null, callControlId: null, callerNumber: null, timers: [] };
      this.sessions.set(s.id, s);
      this.armed = s;
      return send(res, 201, { sessionId: s.id });
    }
    const m = /^\/sessions\/([0-9a-f-]{36})$/.exec(path);
    if (method === 'GET' && m) {
      const s = this.sessions.get(m[1]!);
      if (!s) return send(res, 404, { code: 'not_found' });
      return send(res, 200, { sessionId: s.id, called: s.menu !== null, stage: s.menu?.stage ?? 'idle', record: s.menu ? servedRecord(s.menu.record(), s.callerNumber) : null });
    }
    return send(res, 404, { code: 'not_found' });
  }

  // -------------------------------------------------------------------------------------------------------------------------------
  // Telnyx Call Control

  private async action(callControlId: string, name: string, payload: Record<string, unknown> = {}): Promise<void> {
    const res = await this.fetch(`${TELNYX_API}/calls/${encodeURIComponent(callControlId)}/actions/${name}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.o.apiKey}`, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(payload),
    });
    // The status only: Telnyx's body may echo what was spoken.
    if (!res.ok) this.log(`telnyx_action_failed ${name} ${res.status}`);
  }

  private sessionOf(event: TelnyxEvent): Session | null {
    const id = event.data?.payload?.call_control_id;
    for (const s of this.sessions.values()) if (s.callControlId === id) return s;
    return null;
  }

  async onEvent(event: TelnyxEvent): Promise<void> {
    const type = event.data?.event_type;
    const p = event.data?.payload ?? {};
    const ccid = typeof p.call_control_id === 'string' ? p.call_control_id : null;
    if (!type || !ccid) return;
    this.log(`event ${type}`);
    if (type === 'call.initiated' && p.direction === 'incoming') {
      if (p.to === this.o.menuNumber) {
        const s = this.armed;
        if (!s) {
          // Nobody armed the menu: it does not answer (a stray call costs nothing).
          await this.action(ccid, 'reject', { cause: 'CALL_REJECTED' });
          return;
        }
        this.armed = null;
        this.active = s;
        s.callControlId = ccid;
        s.callerNumber = typeof p.from === 'string' ? p.from : null;
        s.menu = new TestMenu(s.config, this.now);
        await this.action(ccid, 'answer');
        s.timers.push(setTimeout(() => void this.action(ccid, 'hangup'), this.o.maxCallMs ?? 15 * 60_000));
        return;
      }
      if (this.o.ownerNumber && p.to === this.o.ownerNumber) {
        // The test owner answers a transfer and says one line; a while later the menu hangs up (both legs).
        const s = this.active;
        s?.menu?.ownerAnswered(this.o.ownerNumber);
        await this.action(ccid, 'answer');
        await this.action(ccid, 'speak', { payload: 'This is the test owner. I have the call now.', ...VOICE.en });
        const menuLeg = s?.callControlId;
        if (s && menuLeg) {
          s.timers.push(
            setTimeout(() => {
              s.menu?.hungUp('menu');
              void this.action(menuLeg, 'hangup');
              void this.action(ccid, 'hangup');
            }, this.o.ownerTalkMs ?? 15_000),
          );
        }
        return;
      }
      await this.action(ccid, 'reject', { cause: 'CALL_REJECTED' });
      return;
    }
    const s = this.sessionOf(event);
    if (!s?.menu) return;
    const menu = s.menu;
    if (type === 'call.answered') await this.apply(s, menu.answer());
    else if (type === 'call.gather.ended') await this.apply(s, menu.digits(typeof p.digits === 'string' ? p.digits : ''));
    else if (type === 'call.speak.ended' && menu.stage === 'person') {
      s.timers.push(setTimeout(() => void this.apply(s, menu.heard()), this.o.personPauseMs ?? 8_000));
    } else if (type === 'call.hangup') {
      menu.hungUp('caller');
      for (const t of s.timers) clearTimeout(t);
      if (this.active === s) this.active = null;
    }
  }

  private async apply(s: Session, actions: MenuAction[]): Promise<void> {
    const ccid = s.callControlId!;
    const voice = VOICE[s.menu!.config.language];
    for (const a of actions) {
      if (a.kind === 'say' && a.gather) {
        await this.action(ccid, 'gather_using_speak', {
          payload: a.text,
          ...voice,
          minimum_digits: a.gather.min,
          maximum_digits: a.gather.max,
          ...(a.gather.terminator ? { terminating_digit: a.gather.terminator } : {}),
          valid_digits: '0123456789*#',
          timeout_millis: 30_000,
          inter_digit_timeout_millis: 5_000,
        });
      } else if (a.kind === 'say') await this.action(ccid, 'speak', { payload: a.text, ...voice });
      else if (a.kind === 'hold') {
        if (this.o.holdAudioUrl) await this.action(ccid, 'playback_start', { audio_url: this.o.holdAudioUrl, loop: 'infinity' });
        s.timers.push(
          setTimeout(() => {
            void (async () => {
              if (s.menu!.stage !== 'hold') return;
              if (this.o.holdAudioUrl) await this.action(ccid, 'playback_stop');
              await this.apply(s, s.menu!.holdEnded());
            })();
          }, a.ms),
        );
      } else if (a.kind === 'hangup') await this.action(ccid, 'hangup');
    }
  }
}

interface TelnyxEvent {
  data?: { event_type?: string; payload?: { call_control_id?: unknown; direction?: unknown; to?: unknown; from?: unknown; digits?: unknown } };
}

function send(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

async function readBody(req: IncomingMessage): Promise<string | null> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) return null;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The command line: the options from the environment. */
export function optionsFromEnv(env: NodeJS.ProcessEnv): TelnyxMenuOptions {
  const need = (k: string) => {
    const v = env[k];
    if (!v) throw new Error(`${k} is not set`);
    return v;
  };
  return {
    apiKey: need('TELNYX_API_KEY'),
    publicKey: need('TELNYX_PUBLIC_KEY'),
    menuNumber: need('MENU_NUMBER'),
    ownerNumber: env.OWNER_NUMBER || null,
    controlToken: need('MENU_CONTROL_TOKEN'),
    holdAudioUrl: env.HOLD_AUDIO_URL || null,
  };
}

if (require.main === module) {
  const menu = new TelnyxMenu(optionsFromEnv(process.env));
  const port = Number(process.env.PORT || 8790);
  menu.server.listen(port, () => console.log(`test phone menu listening on ${port}`));
}
