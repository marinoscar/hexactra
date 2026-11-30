// The memory watch of a parser thread (E57.24, #1158): `file_read`'s extractor and `web_fetch`'s PDF reader both rely on it, because Node 24
// does not bind a worker thread to its `resourceLimits` heap cap. A thread that keeps allocating is reported once, past either limit; a quiet
// thread never is; and the watch stops when asked.
import { Worker } from 'node:worker_threads';

import { watchWorkerMemory } from '../src/agent-files/extract/worker-memory';

/**
 * A thread that holds `mb` more MB every few milliseconds, outside the heap (buffers) or inside it (strings in an array), and stops growing
 * after about `capMb`: a broken watch fails the test by its time-out, never by taking the test machine's memory.
 */
const GROWER = (where: 'buffers' | 'heap', mb: number, capMb = 320) => `
const keep = [];
let held = 0;
setInterval(() => {
  if (held >= ${capMb}) return;
  for (let i = 0; i < ${mb}; i++) keep.push(${where === 'buffers' ? 'Buffer.alloc(1024 * 1024, 1)' : "new Array(1024 * 16).fill(0).map((_, j) => 'x' + j + Math.random())"});
  held += ${mb};
}, 5);
`;

async function watched(source: string, limits: { heapMb: number; memoryMb: number }, waitMs: number): Promise<{ over: number; ms: number }> {
  const worker = new Worker(source, { eval: true, resourceLimits: { maxOldGenerationSizeMb: 4096 } });
  const started = Date.now();
  let over = 0;
  let stop: () => void = () => undefined;
  const ms = await new Promise<number>((resolve) => {
    stop = watchWorkerMemory(
      worker,
      limits,
      () => {
        over++;
        resolve(Date.now() - started);
      },
      20,
    );
    setTimeout(() => resolve(-1), waitMs);
  });
  // A second report never comes, even while the thread keeps growing until it is ended.
  await new Promise((r) => setTimeout(r, 100));
  stop();
  await worker.terminate();
  return { over, ms };
}

describe('the memory watch of a parser thread', () => {
  it('reports a thread whose buffers pass the memory limit, once', async () => {
    const r = await watched(GROWER('buffers', 8), { heapMb: 4096, memoryMb: 64 }, 10_000);
    expect(r.ms).toBeGreaterThanOrEqual(0);
    expect(r.over).toBe(1);
  }, 20_000);

  it('reports a thread whose heap passes the heap limit (resourceLimits alone would let it grow)', async () => {
    const r = await watched(GROWER('heap', 4), { heapMb: 48, memoryMb: 4096 }, 15_000);
    expect(r.ms).toBeGreaterThanOrEqual(0);
    expect(r.over).toBe(1);
  }, 25_000);

  it('never reports a quiet thread, and stops when asked', async () => {
    const r = await watched('setInterval(() => undefined, 50);', { heapMb: 256, memoryMb: 512 }, 500);
    expect(r).toEqual({ over: 0, ms: -1 });
  });
});
