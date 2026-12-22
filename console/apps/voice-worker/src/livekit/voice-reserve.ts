// A small reserve in front of the agent's voice (#1622). The live model sends its voice in real time, and LiveKit plays each piece as it
// arrives: with nothing held back, every late piece is a hole in a word, and the other party hears the voice break up. (`queueSizeMs`
// of LiveKit's output is only an upper limit: it never fills a reserve.)
//
// At the start of each stretch of speech the first `startMs` of audio are held and then passed on together, so LiveKit's own queue holds
// that much in advance. When the voice still runs dry, it is refilled once with a larger reserve instead of stuttering piece by piece.
// Silence between stretches passes straight through. Nothing is lost, repeated or reordered.
import { ReadableStream } from 'node:stream/web';

/** Held at the start of a stretch of speech. This much is added to the time before the agent is heard. */
export const RESERVE_START_MS = 240;
/** The most held after the voice ran dry (LiveKit's duplex adapter closes a stretch after 800 ms without audio). */
export const RESERVE_MAX_MS = 400;

/** What happened to one call's voice: counts only. */
export interface ReserveStats {
  /** How often the voice ran dry while the agent was speaking. */
  dry: number;
  /** How late the pieces were in all, past the reserve. */
  lateMs: number;
  /** The longest wait of one piece. */
  worstMs: number;
}

export interface ReserveOptions<T> {
  durationMs(piece: T): number;
  /** Whether the agent is in a stretch of speech at this piece (asked once per piece, in order). */
  speaking(piece: T): boolean;
  emit(piece: T): void;
  now?: () => number;
}

export class VoiceReserve<T> {
  readonly stats: ReserveStats = { dry: 0, lateMs: 0, worstMs: 0 };
  private held: T[] = [];
  private heldMs = 0;
  private holding = false;
  private target = RESERVE_START_MS;
  private inSpeech = false;
  /** When everything passed on so far has been played. */
  private playedOutAt = 0;
  private timer: NodeJS.Timeout | null = null;
  private readonly now: () => number;

  constructor(private readonly o: ReserveOptions<T>) {
    this.now = o.now ?? (() => performance.now());
  }

  push(piece: T): void {
    const speaking = this.o.speaking(piece);
    const started = speaking && !this.inSpeech;
    this.inSpeech = speaking;
    if (!speaking) {
      this.release();
      this.o.emit(piece);
      return;
    }
    if (!this.holding) {
      const late = this.now() - this.playedOutAt;
      if (!started && late > 0) {
        this.stats.dry += 1;
        this.stats.lateMs += Math.round(late);
        this.stats.worstMs = Math.max(this.stats.worstMs, Math.round(late));
        this.target = RESERVE_MAX_MS;
      }
      if (started || late > 0) this.hold();
    }
    if (!this.holding) {
      this.playedOutAt += this.o.durationMs(piece);
      this.o.emit(piece);
      return;
    }
    this.held.push(piece);
    this.heldMs += this.o.durationMs(piece);
    if (this.heldMs >= this.target) this.release();
  }

  /** Passes on what is held (the end of the voice, or a stretch shorter than the reserve). */
  release(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.holding) return;
    this.holding = false;
    this.playedOutAt = this.now() + this.heldMs;
    const pieces = this.held;
    this.held = [];
    this.heldMs = 0;
    for (const p of pieces) this.o.emit(p);
  }

  private hold(): void {
    this.holding = true;
    // The pieces stopped coming before the reserve was full: play what there is.
    this.timer = setTimeout(() => this.release(), this.target * 1.5);
    this.timer.unref?.();
  }
}

/** The same stream with a reserve in front. The stats fill in while it is read. */
export function withReserve<T>(source: ReadableStream<T>, o: Omit<ReserveOptions<T>, 'emit' | 'now'>): { stream: ReadableStream<T>; stats: ReserveStats } {
  const reader = source.getReader();
  let done = false;
  let controller!: ReadableStreamDefaultController<T>;
  const reserve = new VoiceReserve<T>({ ...o, emit: (p) => void (done || controller.enqueue(p)) });
  const stream = new ReadableStream<T>({
    start(c) {
      controller = c;
      void (async () => {
        try {
          for (;;) {
            const r = await reader.read();
            if (r.done) break;
            reserve.push(r.value);
          }
          reserve.release();
          if (!done) controller.close();
        } catch (e) {
          reserve.release();
          if (!done) controller.error(e);
        } finally {
          done = true;
        }
      })();
    },
    cancel(reason) {
      done = true;
      reserve.release();
      return reader.cancel(reason);
    },
  });
  return { stream, stats: reserve.stats };
}
