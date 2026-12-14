// The worker's line to the console for one call (E64.9, #1512): the call's events and asks, numbered from 1, delivered IN ORDER, one
// at a time, each until the console acknowledges it (retried on any failure, with back-off). A ping goes out while nothing else is
// waiting, so a silent console is noticed. If the console has not answered for `unreachableMs` (30 seconds) while the call is live,
// `onUnreachable` fires once: the call core says its closing line and hangs up. The link NEVER redials anything: it only delivers.
//
// After the call ended the link keeps delivering what is left (the `ended` event above all) for `giveUpAfterEndMs`, then gives up.
import type { Envelope, EnvelopeAck, EnvelopeItem, HangUpReason } from './contract';
import { CONSOLE_UNREACHABLE_MS, HANG_UP_REASONS } from './contract';
import type { Logger } from './log';

export interface TransportResponse {
  status: number;
  body: unknown;
}
/** One POST of one envelope. The token goes in `Authorization: Bearer`; nothing else carries it. */
export type Transport = (url: string, token: string, body: string, signal: AbortSignal) => Promise<TransportResponse>;

/** The real transport: `fetch` with a deadline. */
export const fetchTransport: Transport = async (url, token, body, signal) => {
  const res = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body, signal, redirect: 'error' });
  let parsed: unknown = null;
  try {
    parsed = await res.json();
  } catch {
    parsed = null;
  }
  return { status: res.status, body: parsed };
};

export interface ConsoleLinkOptions {
  pingMs: number;
  unreachableMs: number;
  /** Back-off between attempts of one envelope; the last value repeats. */
  retryMs: readonly number[];
  requestTimeoutMs: number;
  giveUpAfterEndMs: number;
  now: () => number;
}

export const DEFAULT_LINK_OPTIONS: ConsoleLinkOptions = {
  pingMs: 5_000,
  unreachableMs: CONSOLE_UNREACHABLE_MS,
  retryMs: [250, 500, 1_000, 2_000],
  requestTimeoutMs: 5_000,
  giveUpAfterEndMs: 10 * 60_000,
  now: () => Date.now(),
};

export interface ConsoleLinkHooks {
  /** The console was unreachable for `unreachableMs` while the call was live. Fires once. */
  onUnreachable(): void;
  /** The console piggybacked a hang-up on an acknowledgement (its `/hangup` may not have reached us). */
  onHangup(reason: HangUpReason): void;
}

const isAck = (b: unknown): b is EnvelopeAck => !!b && typeof b === 'object' && typeof (b as EnvelopeAck).ack === 'number';

export class ConsoleLink {
  private readonly queue: { seq: number; item: EnvelopeItem }[] = [];
  private seq = 0;
  private lastOk: number;
  private pumping = false;
  private ended = false;
  private endedAt = 0;
  private closed = false;
  private unreachableFired = false;
  private pinging = false;
  private timers: NodeJS.Timeout[] = [];
  private wait: { timer: NodeJS.Timeout; resolve: () => void } | null = null;
  private drainWaiters: (() => void)[] = [];
  private readonly opts: ConsoleLinkOptions;

  constructor(
    private readonly callId: string,
    private readonly url: string,
    private readonly token: string,
    private readonly transport: Transport,
    private readonly hooks: ConsoleLinkHooks,
    private readonly logger: Logger,
    opts: Partial<ConsoleLinkOptions> = {},
  ) {
    this.opts = { ...DEFAULT_LINK_OPTIONS, ...opts };
    this.lastOk = this.opts.now();
    this.timers.push(setInterval(() => void this.ping(), this.opts.pingMs));
    this.timers.push(setInterval(() => this.watch(), Math.min(1_000, this.opts.unreachableMs)));
  }

  /** Queues one item; returns its number. */
  send(item: EnvelopeItem): number {
    if (this.closed) return this.seq;
    const seq = ++this.seq;
    this.queue.push({ seq, item });
    void this.pump();
    return seq;
  }

  /** The call ended: no more pings or watchdog; what is queued is still delivered. */
  callEnded(): void {
    if (this.ended) return;
    this.ended = true;
    this.endedAt = this.opts.now();
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    if (this.queue.length === 0) this.close();
  }

  /** Resolves once everything queued was acknowledged, or the link gave up. */
  drained(): Promise<void> {
    if (this.queue.length === 0 || this.closed) return Promise.resolve();
    return new Promise((resolve) => this.drainWaiters.push(resolve));
  }

  get lastSeq(): number {
    return this.seq;
  }

  close(): void {
    this.closed = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    if (this.wait) {
      clearTimeout(this.wait.timer);
      this.wait.resolve();
      this.wait = null;
    }
    const waiters = this.drainWaiters.splice(0);
    for (const w of waiters) w();
  }

  private watch(): void {
    if (this.ended || this.closed || this.unreachableFired) return;
    if (this.opts.now() - this.lastOk >= this.opts.unreachableMs) {
      this.unreachableFired = true;
      this.logger.log('warn', 'console_unreachable', { seq: this.seq, pending: this.queue.length });
      this.hooks.onUnreachable();
    }
  }

  private async post(env: Envelope): Promise<TransportResponse | null> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.opts.requestTimeoutMs);
    try {
      return await this.transport(this.url, this.token, JSON.stringify(env), ac.signal);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private accept(res: TransportResponse | null): boolean {
    if (!res || res.status !== 200 || !isAck(res.body)) return false;
    this.lastOk = this.opts.now();
    const h = res.body.hangup;
    if (typeof h === 'string' && (HANG_UP_REASONS as readonly string[]).includes(h)) this.hooks.onHangup(h);
    return true;
  }

  private async ping(): Promise<void> {
    if (this.closed || this.ended || this.pinging || this.pumping || this.queue.length > 0) return;
    this.pinging = true;
    try {
      this.accept(await this.post({ callId: this.callId, ping: true, lastSeq: this.seq }));
    } finally {
      this.pinging = false;
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.wait = null;
        resolve();
      }, ms);
      this.wait = { timer, resolve };
    });
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    let attempt = 0;
    try {
      while (!this.closed && this.queue.length > 0) {
        const head = this.queue[0]!;
        const res = await this.post({ callId: this.callId, seq: head.seq, item: head.item });
        if (this.accept(res)) {
          this.queue.shift();
          attempt = 0;
          continue;
        }
        // The console already holds everything before `expected`: drop what it has.
        if (res?.status === 409 && res.body && typeof (res.body as EnvelopeAck).expected === 'number') {
          const expected = (res.body as EnvelopeAck).expected!;
          if (expected > head.seq) {
            this.lastOk = this.opts.now();
            while (this.queue.length && this.queue[0]!.seq < expected) this.queue.shift();
            continue;
          }
        }
        if (this.ended && this.opts.now() - this.endedAt >= this.opts.giveUpAfterEndMs) {
          this.logger.log('error', 'console_delivery_given_up', { pending: this.queue.length, status: res?.status ?? 0 });
          this.close();
          return;
        }
        const delays = this.opts.retryMs;
        await this.sleep(delays[Math.min(attempt, delays.length - 1)] ?? 1_000);
        attempt += 1;
      }
    } finally {
      this.pumping = false;
    }
    if (this.queue.length === 0) {
      const waiters = this.drainWaiters.splice(0);
      for (const w of waiters) w();
      if (this.ended) this.close();
    }
  }
}
