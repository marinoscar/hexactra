// Starting, bounding and ending the extraction thread (E57.18, #1152). One file, one thread, one answer:
//   * memory: a watch (`worker-memory.ts`, shared with `web_fetch`'s PDF thread) asks the thread for its heap and buffer sizes several times a second (V8 answers even while the thread is in a
//     loop) and ends it when its heap passes `heapMb`, or its heap and buffers together pass `memoryMb`. The runtime's own heap cap
//     (`resourceLimits`) is set as well but not relied on: Node 24 was measured not to bind a thread to it (a thread given 64 MB
//     reported a limit of 8 GB and grew past 1 GB), and it never covered a parser's buffers, which live outside the heap;
//   * time: it is ended at `timeoutMs` whatever it is doing (a busy loop cannot refuse `terminate`);
//   * the owner's Stop ends it at once.
// The thread has its own event loop, so a file that keeps a parser busy never holds the API's. Whatever happens in it (an error, running
// out of memory, an exit), the API process gets a code and carries on.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

import { watchWorkerMemory } from './worker-memory';
import { ExtractError, failureName, type ExtractDebug, type ExtractLimits, type ExtractRequest, type ExtractResult, type WorkerAnswer } from './types';

const COMPILED = join(__dirname, 'worker-main.js');
const SOURCE = join(__dirname, 'worker-main.ts');

// The thread's first lines. Built from source in production (`worker-main.js`); under the tests and the scenario runner, which run the
// TypeScript sources, the same file is loaded through ts-node's transpiler (a dev dependency, never present in the image).
const BOOTSTRAP = `
const { workerData } = require('node:worker_threads');
const { createRequire } = require('node:module');
const req = createRequire(workerData.base);
if (workerData.entry.endsWith('.ts')) req('ts-node').register({ transpileOnly: true, dir: require('node:path').dirname(workerData.entry) });
req(workerData.entry);
`;

export interface WorkerOutcome {
  result: ExtractResult;
  debug: ExtractDebug;
}

type End = { answer: WorkerAnswer } | { code: 'TOO_LARGE_TO_READ' | 'PARSER_UNAVAILABLE' | 'ABORTED'; failure?: string };

/** Runs one extraction in a thread of its own. `bytes` is handed over (its buffer is detached). Throws `ExtractError`. */
export async function runExtraction(bytes: Uint8Array, request: ExtractRequest, limits: ExtractLimits, signal: AbortSignal, onDebug?: (debug: ExtractDebug) => void): Promise<ExtractResult> {
  if (signal.aborted) throw new ExtractError('ABORTED');
  const entry = existsSync(COMPILED) ? COMPILED : SOURCE;
  // A view over part of a larger buffer cannot be handed over alone: it is copied once.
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
  // The thread's own output is drained and dropped: a parser's warning can quote the file.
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
    const timer = setTimeout(() => done({ code: 'TOO_LARGE_TO_READ' }), limits.timeoutMs);
    const stopWatch = watchWorkerMemory(worker, limits, () => done({ code: 'TOO_LARGE_TO_READ' }));
    worker.once('message', (m: WorkerAnswer) => done({ answer: m }));
    // An answer already posted wins over an error or an exit that is delivered first.
    // A thread that fails or ends without an answer is our failure, not the file's (E58.12, #1234): `PARSER_UNAVAILABLE`, with the error's
    // name for the log. It was once reported as `PARSE_FAILED`, which hid that the image had no PDF parser at all.
    worker.once('error', (err: { code?: unknown }) =>
      setTimeout(() => done(err?.code === 'ERR_WORKER_OUT_OF_MEMORY' ? { code: 'TOO_LARGE_TO_READ' } : { code: 'PARSER_UNAVAILABLE', failure: failureName(err) }), 50),
    );
    worker.once('exit', (exitCode: number) => setTimeout(() => done({ code: 'PARSER_UNAVAILABLE', failure: `exit_${exitCode}` }), 50));
  });
  // Ended in every case: after an answer it is idle, after a limit it may be in a loop.
  await worker.terminate().catch(() => undefined);
  if ('code' in end) throw new ExtractError(end.code, end.failure);
  onDebug?.(end.answer.debug);
  if (!end.answer.ok) throw new ExtractError(end.answer.code, end.answer.debug.failure);
  return end.answer.result;
}
