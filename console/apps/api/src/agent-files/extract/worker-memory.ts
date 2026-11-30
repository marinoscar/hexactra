// The memory watch of a parser thread (E57.18, #1152; shared with `web_fetch`'s PDF thread by E57.24, #1158). Node 24 was measured not to
// bind a worker thread to its `resourceLimits` heap cap (a thread given 64 MB reported a limit of 8 GB and grew past 1 GB), and that cap never
// covered a parser's buffers, which live outside the heap. So a thread that parses an untrusted file is watched instead: several times a
// second it is asked for its heap and buffer sizes (V8 answers even while the thread is in a loop), and `onOver` is called once when its heap
// passes `heapMb` or its heap and buffers together pass `memoryMb`. The caller then ends the thread (`terminate`, which a busy loop cannot
// refuse). `resourceLimits` stays set as well: it is not relied on.
import type { Worker } from 'node:worker_threads';

const MB = 1024 * 1024;

export interface WorkerMemoryLimits {
  /** The thread's heap, in MB. */
  heapMb: number;
  /** The thread's heap and the buffers it holds outside the heap, together, in MB. */
  memoryMb: number;
}

/** How often the thread is asked, in ms. */
export const WORKER_WATCH_MS = 100;

/** Starts the watch; the function it returns stops it (call it in every outcome). `onOver` is called at most once. */
export function watchWorkerMemory(worker: Worker, limits: WorkerMemoryLimits, onOver: () => void, everyMs = WORKER_WATCH_MS): () => void {
  const stats = (worker as unknown as { getHeapStatistics?: () => Promise<{ total_heap_size: number; external_memory: number }> }).getHeapStatistics;
  let asking = false;
  let fired = false;
  const timer = setInterval(() => {
    if (!stats || asking || fired) return;
    asking = true;
    stats
      .call(worker)
      .then((h) => {
        if (fired) return;
        if (h.total_heap_size > limits.heapMb * MB || h.total_heap_size + h.external_memory > limits.memoryMb * MB) {
          fired = true;
          onOver();
        }
      })
      .catch(() => undefined)
      .finally(() => {
        asking = false;
      });
  }, everyMs);
  return () => clearInterval(timer);
}
