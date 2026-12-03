import { useEffect, useState } from 'react';

import { fetchRunScreenshot, openRunLiveStream } from '../live';

export interface RunFrame {
  /** An object URL of the newest frame; null before the first one and whenever frames are off. */
  src: string | null;
  /** When the newest frame arrived. */
  shotAt: number | null;
  /** The last fetch failed: the frame on screen (if any) is getting old. */
  failing: boolean;
  /** Frames arrive as a live stream (#1300); false while the 2 s screenshot is used. */
  streaming?: boolean;
}

const NONE: RunFrame = { src: null, shotAt: null, failing: false, streaming: false };

/** A dropped stream is opened again after this long; after STREAM_TRIES drops in a row the screenshot is used for this run. */
const STREAM_RETRY_MS = 2_000;
const STREAM_TRIES = 3;

/**
 * A live run's browser as a picture, while `enabled` and while the tab is visible. One hook feeds every place the chat shows the
 * browser. First as a live stream of frames (`GET /runs/:id/live`, #1300, up to 10 fps); when the node or the server has no live
 * stream (an older extension, agent or control plane), a screenshot fetched every `intervalMs` (`GET /runs/:id/screenshot`).
 * Neither is ever stored. A failed fetch keeps the last frame and sets `failing`, so the caption can say how old it is. Disabled, or
 * with no run, there is no frame: what was shown is dropped, not kept as if it were live. A hidden tab closes the stream (an unwatched
 * run costs nothing) and opens it again when shown.
 */
export function useRunFrame(runId: string | null, enabled: boolean, intervalMs: number): RunFrame {
  const [frame, setFrame] = useState<RunFrame>(NONE);

  useEffect(() => {
    if (!runId || !enabled) {
      setFrame(NONE);
      return;
    }
    let stopped = false;
    let current: string | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let closeStream: (() => void) | null = null;
    let mode: 'stream' | 'poll' = 'stream';
    let drops = 0;

    const show = (url: string, streaming: boolean) => {
      if (stopped) {
        URL.revokeObjectURL(url);
        return;
      }
      const old = current;
      current = url;
      setFrame({ src: url, shotAt: Date.now(), failing: false, streaming });
      if (old) URL.revokeObjectURL(old);
    };

    const poll = async () => {
      timer = undefined;
      // A hidden tab asks for nothing; it catches up when it is shown again.
      if (document.visibilityState !== 'hidden') {
        const url = await fetchRunScreenshot(runId).catch(() => null);
        if (stopped) {
          if (url) URL.revokeObjectURL(url);
          return;
        }
        if (url) show(url, false);
        else setFrame((prev) => ({ ...prev, failing: true }));
      }
      timer = setTimeout(() => void poll(), intervalMs);
    };

    const stream = () => {
      timer = undefined;
      if (stopped || closeStream || document.visibilityState === 'hidden') return;
      closeStream = openRunLiveStream(
        runId,
        (m) => {
          if (m.type !== 'frame') return;
          drops = 0;
          show(URL.createObjectURL(m.image), true);
        },
        (why) => {
          closeStream = null;
          if (stopped) return;
          if (why === 'fallback' || (why === 'error' && ++drops >= STREAM_TRIES)) {
            mode = 'poll';
            timer = setTimeout(() => void poll(), 0);
            return;
          }
          if (why === 'error') setFrame((prev) => ({ ...prev, failing: true }));
          // 'end': the run has no live browser right now (it is starting, or between jobs): look again shortly.
          timer = setTimeout(stream, STREAM_RETRY_MS);
        },
      );
    };

    const start = () => (mode === 'stream' ? stream() : void poll());
    timer = setTimeout(start, 0);
    const onVisible = () => {
      if (document.visibilityState === 'hidden') {
        closeStream?.();
        closeStream = null;
        return;
      }
      if (timer) clearTimeout(timer);
      timer = setTimeout(start, 0);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      closeStream?.();
      document.removeEventListener('visibilitychange', onVisible);
      if (current) URL.revokeObjectURL(current);
      setFrame(NONE);
    };
  }, [runId, enabled, intervalMs]);

  return frame;
}
