// The live view of a run's browser as a stream (E59.9, #1300; docs/runs.md "Watching a run").
//
// While someone watches a live run (its page or the chat's browser pane, in a visible tab), the console asks the node for the newest
// frame of the session's tab (`live_frame`, a CDP screencast in the extension) again and again, at most LIVE_MAX_FPS a second, and hands
// each frame to every watcher of that session: the run page and the chat pane share one feed. With nobody watching, the feed stops:
// the node's screencast stops on its own about a second after the last ask, so an unwatched run costs nothing.
//
// The same footing as the live screenshot it replaces (`GET /runs/:id/screenshot`): not an agent tool, not masked (the owner sees the
// page as it is on the node), refused by the fabric while a secret is asked for or typed, and NEVER STORED: a frame lives in memory until
// the next one replaces it, and is written nowhere (no database, no object storage, no log, no trace).
import { FabricError, type FabricClient } from '../fabric/fabric.client';
import { FabricSession } from './fabric-session';

/** At most this many frames a second while the page moves (the issue's contract). */
export const LIVE_MAX_FPS = 10;
/** How long one ask waits for a newer frame; a still page then gets a fresh capture, so a frame at least every ~second. */
export const LIVE_WAIT_MS = 800;
export const LIVE_MAX_WIDTH = 1920;
export const LIVE_QUALITY = 85;
/** After a failed ask (a page between loads, a busy node), the next one waits this long. */
export const LIVE_RETRY_MS = 1_000;

export interface LiveFrame {
  seq: number;
  bytes: Buffer;
  width: number;
  height: number;
  /** When the node captured it (ms since the epoch). */
  capturedAt: number;
}

/** What one ask answered: a newer frame, nothing newer, or that this node (or fabric) has no live stream. */
export type LiveAnswer = { kind: 'frame'; frame: LiveFrame } | { kind: 'none'; withheld: boolean } | { kind: 'unsupported' } | { kind: 'failed' };

export type LiveEvent = { kind: 'frame'; frame: LiveFrame } | { kind: 'withheld' } | { kind: 'unsupported' };

/** One ask: the newest frame after `after`. Tests replace it. */
export type LiveFrameCall = (sessionId: string, after: number) => Promise<LiveAnswer>;

const UNSUPPORTED = /unsupported|unknown variant|older than the live_frame/i;

/** The fabric's `live_frame`, answered inline (the bytes never become an artifact). */
export function fabricLiveFrameCall(fabric: FabricClient): LiveFrameCall {
  const session = new FabricSession(fabric);
  return async (sessionId, after) => {
    try {
      const op = await session.act(sessionId, { type: 'live_frame', after, wait_ms: LIVE_WAIT_MS, max_width: LIVE_MAX_WIDTH, quality: LIVE_QUALITY }, LIVE_WAIT_MS + 4_000, { waitForTakeover: false });
      if (op.state !== 'succeeded') return UNSUPPORTED.test(op.error ?? '') ? { kind: 'unsupported' } : { kind: 'failed' };
      const r = (op.result ?? {}) as Record<string, unknown>;
      if (typeof r.data === 'string' && r.data && typeof r.seq === 'number' && r.seq > after) {
        const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
        return { kind: 'frame', frame: { seq: r.seq, bytes: Buffer.from(r.data, 'base64'), width: num(r.width), height: num(r.height), capturedAt: num(r.captured_at) || Date.now() } };
      }
      return { kind: 'none', withheld: r.withheld === true };
    } catch (e) {
      // An older control plane does not know the action at all (400 invalid_action / unknown variant).
      if (e instanceof FabricError && e.status === 400 && UNSUPPORTED.test(e.message)) return { kind: 'unsupported' };
      return { kind: 'failed' };
    }
  };
}

class Feed {
  readonly watchers = new Set<(e: LiveEvent) => void>();
  private seq = 0;
  private running = false;

  constructor(
    private readonly sessionId: string,
    private readonly call: LiveFrameCall,
    private readonly onIdle: () => void,
    private readonly onUnsupported: () => void,
    private readonly sleep: (ms: number) => Promise<void>,
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.loop();
  }

  private emit(e: LiveEvent): void {
    for (const w of [...this.watchers]) {
      try {
        w(e);
      } catch {
        // one watcher never stops the others
      }
    }
  }

  private async loop(): Promise<void> {
    const gap = 1000 / LIVE_MAX_FPS;
    try {
      while (this.watchers.size > 0) {
        const started = Date.now();
        const a = await this.call(this.sessionId, this.seq);
        if (this.watchers.size === 0) break;
        if (a.kind === 'unsupported') {
          this.onUnsupported();
          this.emit({ kind: 'unsupported' });
          break;
        }
        if (a.kind === 'failed') {
          await this.sleep(LIVE_RETRY_MS);
          continue;
        }
        if (a.kind === 'none') {
          if (a.withheld) this.emit({ kind: 'withheld' });
          continue;
        }
        this.seq = a.frame.seq;
        this.emit({ kind: 'frame', frame: a.frame });
        const left = gap - (Date.now() - started);
        if (left > 0) await this.sleep(left);
      }
    } finally {
      this.running = false;
      this.onIdle();
    }
  }
}

/**
 * One feed per fabric session, shared by everyone watching it. `watch` returns the closer; the feed stops once its last watcher closes
 * (within one ask, at most LIVE_WAIT_MS).
 */
export class LiveStreamHub {
  private readonly feeds = new Map<string, Feed>();
  /** Sessions whose node has no live stream: their watchers are told at once (the page then uses the screenshot). */
  private readonly unsupported = new Set<string>();

  constructor(
    private readonly call: LiveFrameCall,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}

  watch(sessionId: string, watcher: (e: LiveEvent) => void): () => void {
    if (this.unsupported.has(sessionId)) {
      queueMicrotask(() => watcher({ kind: 'unsupported' }));
      return () => undefined;
    }
    let feed = this.feeds.get(sessionId);
    if (!feed) {
      const created: Feed = new Feed(sessionId, this.call, () => {
        // A watcher that came while the loop was ending starts it again.
        if (this.feeds.get(sessionId) !== created) return;
        if (created.watchers.size > 0 && !this.unsupported.has(sessionId)) created.start();
        else this.feeds.delete(sessionId);
      }, () => {
        if (this.unsupported.size >= 1_000) this.unsupported.clear();
        this.unsupported.add(sessionId);
      }, this.sleep);
      feed = created;
      this.feeds.set(sessionId, feed);
    }
    feed.watchers.add(watcher);
    feed.start();
    const f = feed;
    return () => {
      f.watchers.delete(watcher);
    };
  }

  /** How many sessions are being fed now (tests). */
  get active(): number {
    return this.feeds.size;
  }
}
