// Starting, bounding and ending the render thread (E58.18, #1247), as `worker-host.ts` does for the text extraction thread: one file, one
// thread, one answer; ended at the time limit, when its memory passes the limits (`worker-memory.ts`), or at the owner's Stop. Whatever
// happens in it, the API process gets a code and carries on. A thread that fails or ends without an answer is ours, not the file's:
// `RENDERER_UNAVAILABLE`, with the error's name for the log.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

import { watchWorkerMemory } from './worker-memory';
import { errorName, ViewError, type ViewAnswer, type ViewCode, type ViewDebug, type ViewRequest, type ViewResult } from './view-types';

const COMPILED = join(__dirname, 'view-main.js');
const SOURCE = join(__dirname, 'view-main.ts');

// The same bootstrap as the extraction thread: the compiled entry in production, the TypeScript source through ts-node under the tests.
const BOOTSTRAP = `
const { workerData } = require('node:worker_threads');
const { createRequire } = require('node:module');
const req = createRequire(workerData.base);
if (workerData.entry.endsWith('.ts')) req('ts-node').register({ transpileOnly: true, dir: require('node:path').dirname(workerData.entry) });
req(workerData.entry);
`;

export interface ViewLimits {
  timeoutMs: number;
  heapMb: number;
  memoryMb: number;
}

/** Rendering a few pages takes far less; the WebAssembly memory of PDFium is outside the heap, so `memoryMb` is the one that binds. */
export const DEFAULT_VIEW_LIMITS: ViewLimits = { timeoutMs: 45_000, heapMb: 384, memoryMb: 1_024 };

type End = { answer: ViewAnswer } | { code: ViewCode; failure?: string };

/** Renders in a thread of its own. `bytes` is handed over (its buffer is detached). Throws `ViewError`. */
export async function runView(bytes: Uint8Array, request: ViewRequest, limits: ViewLimits, signal: AbortSignal, onDebug?: (debug: ViewDebug) => void): Promise<ViewResult> {
  if (signal.aborted) throw new ViewError('ABORTED');
  const entry = existsSync(COMPILED) ? COMPILED : SOURCE;
  const data = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer ? bytes : new Uint8Array(bytes);
  const worker = new Worker(BOOTSTRAP, {
    eval: true,
    workerData: { base: __filename, entry, bytes: data, request },
    transferList: [data.buffer as ArrayBuffer],
    resourceLimits: { maxOldGenerationSizeMb: limits.heapMb, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 },
    // Nothing of the API's environment (a database address, a key) is in the thread's.
    env: {},
    argv: [],
    execArgv: [],
    stdin: false,
    stdout: true,
    stderr: true,
  });
  // The thread's own output is drained and dropped: a renderer's warning can quote the file.
  worker.stdout.resume();
  worker.stderr.resume();
  const end = await new Promise<End>((resolve) => {
    let settled = false;
    const done = (e: End) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stopWatch();
      signal.removeEventListener('abort', onAbort);
      resolve(e);
    };
    const onAbort = () => done({ code: 'ABORTED' });
    signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => done({ code: 'TOO_LARGE_TO_VIEW' }), limits.timeoutMs);
    const stopWatch = watchWorkerMemory(worker, limits, () => done({ code: 'TOO_LARGE_TO_VIEW' }));
    worker.once('message', (m: ViewAnswer) => done({ answer: m }));
    // An answer already posted wins over an error or an exit that is delivered first.
    worker.once('error', (err: { code?: unknown }) =>
      setTimeout(() => done(err?.code === 'ERR_WORKER_OUT_OF_MEMORY' ? { code: 'TOO_LARGE_TO_VIEW' } : { code: 'RENDERER_UNAVAILABLE', failure: errorName(err) }), 50),
    );
    worker.once('exit', (exitCode: number) => setTimeout(() => done({ code: 'RENDERER_UNAVAILABLE', failure: `exit_${exitCode}` }), 50));
  });
  await worker.terminate().catch(() => undefined);
  if ('code' in end) throw new ViewError(end.code, end.failure);
  onDebug?.(end.answer.debug);
  if (!end.answer.ok) throw new ViewError(end.answer.code, end.answer.debug.failure);
  return end.answer.result;
}
