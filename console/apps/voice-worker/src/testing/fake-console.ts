// A fake console for the worker's tests (E64.9, #1512): the event route as a `Transport`, in memory. It acknowledges every envelope
// (or fails while `down`), keeps every raw body it received (a test greps them) and can piggyback a hang-up on the next ack.
import type { Transport } from '../console-link';
import type { CallEvent, Envelope, EnvelopeItem, HangUpReason } from '../contract';

export class FakeConsole {
  /** Every body received, as sent. */
  readonly raw: string[] = [];
  readonly envelopes: Envelope[] = [];
  readonly tokens: string[] = [];
  down = false;
  private hangupNext: HangUpReason | null = null;
  private listeners: ((item: EnvelopeItem) => void)[] = [];

  readonly transport: Transport = async (_url, token, body) => {
    if (this.down) throw new Error('console unreachable');
    this.raw.push(body);
    this.tokens.push(token);
    const env = JSON.parse(body) as Envelope;
    this.envelopes.push(env);
    const hangup = this.hangupNext;
    this.hangupNext = null;
    if ('item' in env) for (const l of this.listeners) l(env.item);
    return { status: 200, body: { ack: 'seq' in env ? env.seq : env.lastSeq, ...(hangup ? { hangup } : {}) } };
  };

  /** Piggybacks a hang-up on the next acknowledgement. */
  hangUpOnNextAck(reason: HangUpReason): void {
    this.hangupNext = reason;
  }

  onItem(fn: (item: EnvelopeItem) => void): void {
    this.listeners.push(fn);
  }

  items(): EnvelopeItem[] {
    return this.envelopes.flatMap((e) => ('item' in e ? [e.item] : []));
  }

  events(): CallEvent[] {
    return this.items().flatMap((i) => (i.kind === 'event' ? [i.event] : []));
  }

  ended(): Extract<CallEvent, { type: 'ended' }> | undefined {
    return this.events().find((e): e is Extract<CallEvent, { type: 'ended' }> => e.type === 'ended');
  }

  statuses(): string[] {
    return this.events().flatMap((e) => (e.type === 'status' ? [e.status] : []));
  }

  seqs(): number[] {
    return this.envelopes.flatMap((e) => ('seq' in e ? [e.seq] : []));
  }

  /** Resolves once the call's `ended` arrived. */
  async waitForEnd(timeoutMs = 5_000): Promise<Extract<CallEvent, { type: 'ended' }>> {
    const start = Date.now();
    for (;;) {
      const e = this.ended();
      if (e) return e;
      if (Date.now() - start > timeoutMs) throw new Error('the call did not end');
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  /** Resolves once an item matches. */
  async waitFor<T extends EnvelopeItem>(pred: (i: EnvelopeItem) => i is T, timeoutMs = 5_000): Promise<T> {
    const start = Date.now();
    for (;;) {
      const found = this.items().find(pred);
      if (found) return found;
      if (Date.now() - start > timeoutMs) throw new Error('the item did not arrive');
      await new Promise((r) => setTimeout(r, 5));
    }
  }
}
