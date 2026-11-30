// The render thread (E58.18, #1247): what runs inside the worker `view-host.ts` starts. It renders ONE untrusted file's pages and answers
// with pictures and text, or a code. The thread is locked down first (`lockdown.ts`: no socket, name lookup, `fetch`, child process or
// thread), and only then is the renderer loaded.
import { parentPort, workerData } from 'node:worker_threads';

import { lockDown } from './lockdown';
import { errorName, isViewError, type ViewAnswer, type ViewDebug, type ViewRequest } from './view-types';

const debug: ViewDebug = { blockedCalls: 0 };

async function main(): Promise<void> {
  const port = parentPort;
  if (!port) return;
  const { bytes, request } = workerData as { bytes: Uint8Array; request: ViewRequest };
  let answer: ViewAnswer;
  try {
    lockDown(() => {
      debug.blockedCalls += 1;
    });
    let renderView: (typeof import('./view'))['renderView'];
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      ({ renderView } = require('./view') as typeof import('./view'));
    } catch (e) {
      answer = { ok: false, code: 'RENDERER_UNAVAILABLE', debug: { ...debug, failure: errorName(e) } };
      port.postMessage(answer);
      return;
    }
    const result = await renderView(bytes, request);
    answer = { ok: true, result, debug };
  } catch (e) {
    // Only the code (and, for our own failure, the error's name) leaves the thread: a renderer's message can quote the file.
    if (isViewError(e) && e.failure) debug.failure = e.failure;
    answer = { ok: false, code: isViewError(e) ? e.code : 'VIEW_FAILED', debug };
  }
  port.postMessage(answer);
}

void main();
