// One call's audio recording in the worker (E64.19, #1522; decision record `console/docs/decisions/voice-calls.md`). The media adapter
// writes raw call audio (`CALL_AUDIO`) into the recorder's sink; the recorder cuts it into parts of exactly `RECORDING_PART_BYTES` (the
// last one may be shorter) and uploads them, in order, one at a time, to the console by the call's recording handle (a short-lived
// signed token, never the call's event token). The bytes never ride on an event envelope and never reach the model.
//
// A recorder error never changes the call: every method here is safe to call at any time and never throws. A part that cannot be
// uploaded after a few attempts stops the recording (`upload_failed`); what was stored stays, and `complete` still says how it ended.
import { CALL_AUDIO, RECORDING_PART_BYTES, type RecordingNote } from './contract';
import type { Logger } from './log';

export interface RecordingHandle {
  /** `<console>/api/internal/voice-calls/v1/recording`: the parts go to `<url>/parts/<n>`, the end to `<url>/complete`. */
  url: string;
  token: string;
}

export interface RecordingResponse {
  status: number;
}

/** One upload: a part's bytes (multipart, one file part `part`) or the end (`{ note }` as JSON). */
export type RecordingTransport = (url: string, token: string, body: { part: Buffer } | { json: unknown }, signal: AbortSignal) => Promise<RecordingResponse>;

/** The real transport: `fetch`, a multipart body for a part. */
export const fetchRecordingTransport: RecordingTransport = async (url, token, body, signal) => {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  let payload: FormData | string;
  if ('part' in body) {
    const form = new FormData();
    form.append('part', new Blob([new Uint8Array(body.part)], { type: 'application/octet-stream' }), 'part.pcm');
    payload = form;
  } else {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body.json);
  }
  const res = await fetch(url, { method: 'POST', headers, body: payload, signal, redirect: 'error' });
  await res.arrayBuffer().catch(() => undefined);
  return { status: res.status };
};

/** Where the adapter writes the call's audio. */
export interface RecordingSink {
  /** Raw PCM as `CALL_AUDIO` says (16-bit little-endian, 16 kHz, mono). Ignored once the recording stopped. */
  write(pcm: Buffer): void;
}

export interface RecorderOptions {
  partBytes: number;
  /** The most bytes one recording may hold; past it the recording stops (`max_length`). The console enforces its own limit too. */
  maxBytes: number;
  attempts: number;
  retryMs: number;
  requestTimeoutMs: number;
}

export const DEFAULT_RECORDER_OPTIONS: RecorderOptions = {
  partBytes: RECORDING_PART_BYTES,
  maxBytes: 240 * 60 * CALL_AUDIO.bytesPerSecond,
  attempts: 4,
  retryMs: 500,
  requestTimeoutMs: 15_000,
};

export class CallRecorder implements RecordingSink {
  private chunks: Buffer[] = [];
  private buffered = 0;
  private written = 0;
  private nextPart = 0;
  private stopped = false;
  private note: RecordingNote | null = null;
  private chain: Promise<void> = Promise.resolve();
  private finished: Promise<void> | null = null;
  private readonly opts: RecorderOptions;

  constructor(
    private readonly handle: RecordingHandle,
    private readonly transport: RecordingTransport,
    private readonly logger: Logger,
    opts: Partial<RecorderOptions> = {},
  ) {
    this.opts = { ...DEFAULT_RECORDER_OPTIONS, ...opts };
  }

  /** How many parts were handed to the upload queue. */
  get parts(): number {
    return this.nextPart;
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  write(pcm: Buffer): void {
    if (this.stopped || !Buffer.isBuffer(pcm) || pcm.length === 0) return;
    let data = pcm;
    if (this.written + data.length > this.opts.maxBytes) {
      data = data.subarray(0, Math.max(0, this.opts.maxBytes - this.written));
      this.note = 'max_length';
    }
    this.written += data.length;
    if (data.length) {
      this.chunks.push(Buffer.from(data));
      this.buffered += data.length;
    }
    while (this.buffered >= this.opts.partBytes) this.cut(this.opts.partBytes);
    if (this.note === 'max_length') this.stopped = true;
  }

  private cut(n: number): void {
    const all = Buffer.concat(this.chunks);
    // A sample is 2 bytes: a part never splits one (the last part drops an odd byte).
    const len = Math.min(n, all.length) & ~1;
    const part = all.subarray(0, len);
    const rest = all.subarray(n);
    this.chunks = rest.length ? [Buffer.from(rest)] : [];
    this.buffered = rest.length;
    if (!len) return;
    const index = this.nextPart++;
    this.chain = this.chain.then(() => this.upload(index, Buffer.from(part)));
  }

  private async post(url: string, body: { part: Buffer } | { json: unknown }): Promise<number> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.opts.requestTimeoutMs);
    try {
      return (await this.transport(url, this.handle.token, body, ac.signal)).status;
    } catch {
      return 0;
    } finally {
      clearTimeout(timer);
    }
  }

  private async upload(index: number, part: Buffer): Promise<void> {
    // After a failed part nothing later is sent: the console keeps parts only in order.
    if (this.note === 'upload_failed') return;
    for (let attempt = 1; attempt <= this.opts.attempts; attempt++) {
      const status = await this.post(`${this.handle.url}/parts/${index}`, { part });
      if (status === 200) return;
      // The console refused it for good (over its limit, the recording closed, a bad handle): stop, do not retry.
      if (status === 413) {
        this.note = 'max_length';
        this.stopped = true;
        return;
      }
      if (status >= 400 && status < 500 && status !== 408 && status !== 429) break;
      if (attempt < this.opts.attempts) await new Promise((r) => setTimeout(r, this.opts.retryMs * attempt));
    }
    this.logger.log('warn', 'recording_upload_failed', { part: index });
    this.note = 'upload_failed';
    this.stopped = true;
  }

  /**
   * Stops the recording: the rest is uploaded as the last part, then the console is told it ended (and why, if it ended early). Safe to
   * call more than once; the first note wins. Resolves when the console answered (or gave up), never rejects.
   */
  stop(note: RecordingNote | null = null): Promise<void> {
    if (this.finished) return this.finished;
    if (!this.note && note) this.note = note;
    this.stopped = true;
    if (this.buffered > 0 && this.note !== 'upload_failed') this.cut(this.buffered);
    this.finished = this.chain.then(async () => {
      for (let attempt = 1; attempt <= this.opts.attempts; attempt++) {
        const status = await this.post(`${this.handle.url}/complete`, { json: { note: this.note } });
        if (status === 200 || (status >= 400 && status < 500 && status !== 408 && status !== 429)) break;
        if (attempt < this.opts.attempts) await new Promise((r) => setTimeout(r, this.opts.retryMs * attempt));
      }
      this.logger.log('info', 'recording_ended', { parts: this.nextPart, note: this.note });
    });
    return this.finished;
  }
}
