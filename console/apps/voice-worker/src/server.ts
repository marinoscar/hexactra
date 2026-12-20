// The worker's HTTP service (E64.9, #1512): the console's routes (`contract.ts`) over `node:http`. It holds no database and no owner
// data beyond the calls in progress; a call is forgotten a while after it ended (its id is remembered longer, so a repeated POST is
// refused instead of dialling twice).
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import { CallSession, DEFAULT_TIMINGS, type CallTimings } from './call';
import { fetchTransport, type Transport } from './console-link';
import { CALL_ID, checkSchema, hangupSchema, joinSchema, listenSchema, secretSchema, startCallSchema, type CheckResult } from './contract';
import { JsonLogger, type Logger } from './log';
import type { MediaAdapter } from './media';
import { fetchRecordingTransport, type RecordingTransport } from './recording';
import { verifySignature } from './signing';

export interface WorkerOptions {
  media: MediaAdapter;
  /** The shared key the console signs with (`voice.engine_livekit`). */
  /** The signing key, or how to read it (#1593: it may appear after the start); null refuses every signed request. */
  key: Buffer | (() => Buffer | null);
  logger?: Logger;
  transport?: Transport;
  /** How call audio is uploaded (E64.19); `fetch` by default. */
  recordingTransport?: RecordingTransport;
  timings?: Partial<CallTimings>;
  /** The most calls at once; more is 503 `busy`. */
  maxCalls?: number;
  /** How long an ended call stays reachable (an idempotent hang-up). */
  keepEndedMs?: number;
  /** How many past call ids are remembered (a repeated POST /calls is refused). */
  rememberIds?: number;
}

const MAX_BODY = 64 * 1024;

export interface VoiceWorker {
  server: Server;
  calls: ReadonlyMap<string, CallSession>;
  /** Ends every live call and closes the server. */
  close(): Promise<void>;
}

function send(res: ServerResponse, status: number, body: unknown): void {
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

export function createVoiceWorker(opts: WorkerOptions): VoiceWorker {
  const logger = opts.logger ?? new JsonLogger();
  const transport = opts.transport ?? fetchTransport;
  const timings: CallTimings = { ...DEFAULT_TIMINGS, ...opts.timings, link: { ...DEFAULT_TIMINGS.link, ...opts.timings?.link } };
  const maxCalls = opts.maxCalls ?? 4;
  const keepEndedMs = opts.keepEndedMs ?? 10 * 60_000;
  const rememberIds = opts.rememberIds ?? 10_000;
  const calls = new Map<string, CallSession>();
  const seen = new Set<string>();

  const live = () => [...calls.values()].filter((c) => !c.isEnded).length;

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://worker');
    const path = url.pathname;
    const method = req.method ?? 'GET';
    if (method === 'GET' && path === '/health') return send(res, 200, { status: 'ok' });

    const body = await readBody(req);
    if (body === null) return send(res, 413, { code: 'too_large' });
    const key = typeof opts.key === 'function' ? opts.key() : opts.key;
    if (!key || !verifySignature(key, req.headers, method, path, body)) {
      logger.log('warn', 'request_refused', { reason: 'signature' });
      return send(res, 401, { code: 'unauthorized' });
    }
    if (method === 'GET' && path === '/status') return send(res, 200, { status: 'ok', ready: opts.media.ready(), calls: live(), maxCalls });

    let json: unknown;
    try {
      json = body ? JSON.parse(body) : {};
    } catch {
      return send(res, 400, { code: 'bad_request' });
    }

    if (method === 'POST' && path === '/calls') {
      const parsed = startCallSchema.safeParse(json);
      if (!parsed.success) return send(res, 400, { code: 'bad_request' });
      const r = parsed.data;
      // One dial per POST: a call id is used once, ever.
      if (seen.has(r.callId)) return send(res, 409, { code: 'call_exists' });
      if (live() >= maxCalls) return send(res, 503, { code: 'busy' });
      // The LiveKit project comes with the call (the Voice page, #1591) or from the worker's own environment.
      if (!r.livekit && !opts.media.ready()) return send(res, 503, { code: 'not_configured' });
      seen.add(r.callId);
      if (seen.size > rememberIds) seen.delete(seen.values().next().value!);
      const call = new CallSession(r, opts.media, transport, logger, timings, opts.recordingTransport ?? fetchRecordingTransport);
      calls.set(r.callId, call);
      send(res, 202, { callId: r.callId });
      logger.log('info', 'call_accepted', { record: r.brief.record, language: r.brief.language });
      void call.start();
      void call.whenDelivered().then(() => setTimeout(() => calls.delete(r.callId), keepEndedMs).unref());
      return;
    }

    if (method === 'POST' && path === '/check') {
      const parsed = checkSchema.safeParse(json);
      if (!parsed.success) return send(res, 400, { code: 'bad_request' });
      if (!opts.media.check) return send(res, 200, { livekit: 'not_supported' });
      let result: CheckResult;
      try {
        result = await opts.media.check(parsed.data.livekit);
      } catch {
        result = 'unreachable';
      }
      logger.log('info', 'livekit_checked', { result });
      return send(res, 200, { livekit: result });
    }

    const m = /^\/calls\/([^/]+)\/(hangup|join|listen|secret)$/.exec(path);
    if (method === 'POST' && m) {
      const id = decodeURIComponent(m[1]!);
      const call = CALL_ID.test(id) ? calls.get(id) : undefined;
      if (!call) return send(res, 404, { code: 'not_found' });
      if (m[2] === 'hangup') {
        const p = hangupSchema.safeParse(json);
        if (!p.success) return send(res, 400, { code: 'bad_request' });
        // Answer as soon as the hang-up started: the call ends without waiting for anything else.
        void call.hangUp(p.data.reason);
        return send(res, 200, { ok: true });
      }
      if (m[2] === 'join') {
        const p = joinSchema.safeParse(json);
        if (!p.success) return send(res, 400, { code: 'bad_request' });
        return (await call.join(p.data.number)) ? send(res, 200, { ok: true }) : send(res, 409, { code: 'transfer_refused' });
      }
      if (m[2] === 'listen') {
        if (!listenSchema.safeParse(json).success) return send(res, 400, { code: 'bad_request' });
        const grant = await call.listen();
        return grant ? send(res, 200, grant) : send(res, 409, { code: 'listen_unavailable' });
      }
      const p = secretSchema.safeParse(json);
      if (!p.success) return send(res, 400, { code: 'bad_request' });
      const ok = 'digits' in p.data ? call.answerSecret(p.data.requestId, p.data.digits) : call.answerSecret(p.data.requestId, null, p.data.reason);
      return ok ? send(res, 200, { ok: true }) : send(res, 404, { code: 'not_found' });
    }
    return send(res, 404, { code: 'not_found' });
  }

  const server = createServer((req, res) => {
    route(req, res).catch(() => {
      logger.log('error', 'request_failed', {});
      if (!res.headersSent) send(res, 500, { code: 'internal' });
    });
  });

  return {
    server,
    calls,
    async close() {
      await Promise.all([...calls.values()].map((c) => c.abort()));
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
