// The extraction thread (E57.18, #1152): what runs inside the worker `worker-host.ts` starts. It parses ONE untrusted file and answers
// with text or a code. Before a parser is loaded, everything a parser could use to reach outside the thread is replaced by a refusal that
// is counted: a socket, a name lookup, `fetch`, a child process, another thread. A correct parser never calls any of them; the count is
// what the tests assert is zero for a file that names a remote address.
import { parentPort, workerData } from 'node:worker_threads';

import { lockDown } from './lockdown';
import { ExtractError, failureName, isExtractError, type ExtractDebug, type ExtractRequest, type WorkerAnswer } from './types';

const debug: ExtractDebug = { blockedCalls: 0, entriesRead: [] };

async function main(): Promise<void> {
  const port = parentPort;
  if (!port) return;
  const { bytes, request } = workerData as { bytes: Uint8Array; request: ExtractRequest };
  let answer: WorkerAnswer;
  try {
    lockDown(() => {
      debug.blockedCalls += 1;
    });
    // Loaded after the lockdown, so nothing a parser does while it loads escapes it.
    let extractText: (typeof import('./extract'))['extractText'];
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      ({ extractText } = require('./extract') as typeof import('./extract'));
    } catch (e) {
      throw new ExtractError('PARSER_UNAVAILABLE', failureName(e));
    }
    const result = await extractText(bytes, request, debug);
    answer = { ok: true, result, debug };
  } catch (e) {
    // Only the code (and, for our own failure, the error's name) leaves the thread: a parser's message can quote the file.
    if (isExtractError(e) && e.failure) debug.failure = e.failure;
    answer = { ok: false, code: isExtractError(e) ? e.code : new ExtractError('PARSE_FAILED').code, debug };
  }
  port.postMessage(answer);
}

void main();
