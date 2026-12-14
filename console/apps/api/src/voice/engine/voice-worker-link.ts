// The console's end of the voice worker's event line (E64.9, #1512; decision record `docs/decisions/voice-calls.md`, "The worker and
// the console"; the worker's end is `apps/voice-worker/src/console-link.ts`).
//
// A call engine provider that runs its calls in the voice worker opens one `WorkerCallChannel` per placed call: a random per-call token
// (only its SHA-256 is kept) and an ordered queue of what the worker sends. The internal route
// (`voice-worker-events.controller.ts`, `POST /api/internal/voice-calls/v1/<id>/events`) hands each delivery to `deliver`, which:
//
//   * refuses an unknown call (404) and a wrong token (401);
//   * accepts the next number in order and acknowledges it; a repeated number is acknowledged again and dropped (the worker retried);
//     a number past the next is refused with 409 and the number it expects;
//   * answers a ping with the last number held;
//   * piggybacks a hang-up our side asked for on every acknowledgement, in case the worker's `/hangup` was lost.
//
// Nothing here reads, logs or stores what an item carries: the provider reads the queue. The channels live in this process's memory:
// with more than one API process the worker's address must reach the process that placed the call (sticky routing or one process),
// a limit E64.10 (#1513) inherits.
//
// It also holds the request signing the worker checks (`signWorkerRequest`), the same algorithm as `apps/voice-worker/src/signing.ts`.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { Injectable } from '@nestjs/common';

import { CALL_OUTCOMES, CALL_SPEAKERS, CALL_STATUSES, HANG_UP_REASONS, type CallEvent, type HangUpReason } from '../voice.events';

export const WORKER_SIGNATURE_HEADER = 'x-hexactra-signature';
export const WORKER_TIME_HEADER = 'x-hexactra-time';
export const VOICE_WORKER_EVENTS_PATH = 'internal/voice-calls/v1';

/** The signature headers of one request to the worker. */
export function signWorkerRequest(key: Buffer, method: string, path: string, body: string, now = Date.now()): Record<string, string> {
  const time = String(now);
  const digest = createHash('sha256').update(body, 'utf8').digest('hex');
  const sig = createHmac('sha256', key).update(`${time}\n${method.toUpperCase()}\n${path}\n${digest}`).digest('hex');
  return { [WORKER_TIME_HEADER]: time, [WORKER_SIGNATURE_HEADER]: `v1=${sig}` };
}

/** What the worker sends besides a call event (never a secret's value). `owner_joined`: the owner answered the transfer (E64.12). */
export type WorkerItem =
  | { kind: 'event'; event: CallEvent }
  | { kind: 'secret_request'; requestId: string; label: string }
  | { kind: 'transfer_request'; reason: string }
  | { kind: 'report'; key: string; value: string }
  | { kind: 'owner_joined' };

const STATUSES: ReadonlySet<string> = new Set(CALL_STATUSES);
const SPEAKERS: ReadonlySet<string> = new Set(CALL_SPEAKERS);
const OUTCOMES: ReadonlySet<string> = new Set(CALL_OUTCOMES);
const REQUEST_ID = /^[A-Za-z0-9-]{1,64}$/;
const REPORT_KEY = /^[a-z][a-z0-9_]{0,39}$/;

/** The item, if it is one of the five shapes (the event itself is checked again by `guardCallEvents`). */
export function parseWorkerItem(raw: unknown): WorkerItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const i = raw as Record<string, unknown>;
  switch (i.kind) {
    case 'event': {
      const e = i.event as Record<string, unknown> | undefined;
      if (!e || typeof e !== 'object' || typeof e.type !== 'string') return null;
      if (e.type === 'status' && !STATUSES.has(e.status as string)) return null;
      if (e.type === 'turn' && !SPEAKERS.has(e.speaker as string)) return null;
      if (e.type === 'ended' && !OUTCOMES.has(e.outcome as string)) return null;
      return { kind: 'event', event: e as unknown as CallEvent };
    }
    case 'secret_request':
      return typeof i.requestId === 'string' && REQUEST_ID.test(i.requestId) && typeof i.label === 'string' && i.label.length >= 1 && i.label.length <= 100 ? { kind: 'secret_request', requestId: i.requestId, label: i.label } : null;
    case 'transfer_request':
      return typeof i.reason === 'string' && i.reason.length <= 200 ? { kind: 'transfer_request', reason: i.reason } : null;
    case 'report':
      return typeof i.key === 'string' && REPORT_KEY.test(i.key) && typeof i.value === 'string' && i.value.length <= 200 ? { kind: 'report', key: i.key, value: i.value } : null;
    case 'owner_joined':
      return { kind: 'owner_joined' };
    default:
      return null;
  }
}

export interface DeliverResult {
  status: number;
  body: Record<string, unknown>;
}

/** One placed call's line. Iterate `items()` once. */
export class WorkerCallChannel {
  readonly token: string;
  private readonly tokenHash: Buffer;
  private next = 1;
  private queue: WorkerItem[] = [];
  private wake: (() => void) | null = null;
  private closed = false;
  private hangup: HangUpReason | null = null;
  lastSeenAt = Date.now();

  constructor(
    readonly id: string,
    private readonly onClose: (id: string) => void,
  ) {
    this.token = randomBytes(32).toString('base64url');
    this.tokenHash = createHash('sha256').update(this.token).digest();
  }

  matches(authorization: unknown): boolean {
    if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) return false;
    const given = createHash('sha256').update(authorization.slice(7).trim()).digest();
    return timingSafeEqual(given, this.tokenHash);
  }

  /** Our side hung up: say so on every acknowledgement from now on. */
  requestHangup(reason: HangUpReason): void {
    this.hangup ??= reason;
  }

  private ack(n: number, extra: Record<string, unknown> = {}): DeliverResult {
    return { status: extra.expected !== undefined ? 409 : 200, body: { ack: n, ...(this.hangup ? { hangup: this.hangup } : {}), ...extra } };
  }

  deliver(body: unknown): DeliverResult {
    this.lastSeenAt = Date.now();
    const b = (body ?? {}) as Record<string, unknown>;
    const held = this.next - 1;
    if (b.ping === true) return this.ack(held);
    const seq = b.seq;
    if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 1) return { status: 400, body: { code: 'bad_request' } };
    if (seq < this.next) return this.ack(held);
    if (seq > this.next) return this.ack(held, { expected: this.next });
    const item = parseWorkerItem(b.item);
    // A malformed item still takes its number (the worker would retry it forever otherwise); it is dropped.
    this.next += 1;
    if (item && !this.closed) {
      this.queue.push(item);
      this.wake?.();
    }
    return this.ack(seq);
  }

  /**
   * The worker's items in order. Ends after an `ended` event, when the channel is closed, or when the worker sent nothing (not even a
   * ping) for `silenceMs`: a source that stops without `ended` is an outcome the console does not know (`guardCallEvents`).
   */
  async *items(silenceMs: number): AsyncGenerator<WorkerItem> {
    try {
      for (;;) {
        while (this.queue.length) {
          const item = this.queue.shift()!;
          yield item;
          if (item.kind === 'event' && item.event.type === 'ended') return;
        }
        if (this.closed) return;
        const quiet = Date.now() - this.lastSeenAt;
        if (quiet >= silenceMs) return;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, Math.max(10, silenceMs - quiet));
          this.wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        this.wake = null;
      }
    } finally {
      this.close();
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.wake?.();
    // Kept a little longer so a retried delivery of the last item is still acknowledged.
    setTimeout(() => this.onClose(this.id), 60_000).unref();
  }
}

/** Every open channel of this process. */
@Injectable()
export class VoiceWorkerLink {
  private readonly channels = new Map<string, WorkerCallChannel>();

  open(id: string): WorkerCallChannel | null {
    if (this.channels.has(id)) return null;
    const ch = new WorkerCallChannel(id, (gone) => {
      if (this.channels.get(gone) === ch) this.channels.delete(gone);
    });
    this.channels.set(id, ch);
    return ch;
  }

  /** One delivery from the worker (the internal route). */
  deliver(id: string, authorization: unknown, body: unknown): DeliverResult {
    const ch = this.channels.get(id);
    if (!ch) return { status: 404, body: { code: 'not_found' } };
    if (!ch.matches(authorization)) return { status: 401, body: { code: 'unauthorized' } };
    return ch.deliver(body);
  }

  get size(): number {
    return this.channels.size;
  }
}

export const isHangUpReason = (r: unknown): r is HangUpReason => typeof r === 'string' && (HANG_UP_REASONS as readonly string[]).includes(r);
