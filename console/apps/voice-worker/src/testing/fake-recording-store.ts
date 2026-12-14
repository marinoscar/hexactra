// A fake of the console's call audio routes for the worker's tests (E64.19, #1522): the recording transport, in memory. It keeps every
// part it accepted (in order), every `complete`, and every token it was given; it can be down, or refuse parts.
import type { RecordingTransport } from '../recording';

export class FakeRecordingStore {
  readonly parts: { index: number; bytes: Buffer }[] = [];
  readonly completes: { note: string | null }[] = [];
  readonly tokens: string[] = [];
  readonly urls: string[] = [];
  /** Every request fails at the transport (the console is unreachable). */
  down = false;
  /** Parts answer this status instead of 200 (e.g. 413 over the limit, 500). */
  partStatus = 200;

  readonly transport: RecordingTransport = async (url, token, body) => {
    if (this.down) throw new Error('console unreachable');
    this.tokens.push(token);
    this.urls.push(url);
    if ('part' in body) {
      if (this.partStatus !== 200) return { status: this.partStatus };
      const index = Number(/\/parts\/(\d+)$/.exec(url)?.[1] ?? -1);
      this.parts.push({ index, bytes: Buffer.from(body.part) });
      return { status: 200 };
    }
    const note = (body.json as { note?: unknown })?.note;
    this.completes.push({ note: typeof note === 'string' ? note : null });
    return { status: 200 };
  };

  /** Every accepted byte, in part order. */
  bytes(): Buffer {
    return Buffer.concat([...this.parts].sort((a, b) => a.index - b.index).map((p) => p.bytes));
  }

  async waitForComplete(timeoutMs = 5_000): Promise<{ note: string | null }> {
    const start = Date.now();
    for (;;) {
      const c = this.completes[0];
      if (c) return c;
      if (Date.now() - start > timeoutMs) throw new Error('the recording did not complete');
      await new Promise((r) => setTimeout(r, 5));
    }
  }
}
