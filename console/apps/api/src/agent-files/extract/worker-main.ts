// The extraction thread (E57.18, #1152): what runs inside the worker `worker-host.ts` starts. It parses ONE untrusted file and answers
// with text or a code. Before a parser is loaded, everything a parser could use to reach outside the thread is replaced by a refusal that
// is counted: a socket, a name lookup, `fetch`, a child process, another thread. A correct parser never calls any of them; the count is
// what the tests assert is zero for a file that names a remote address.
import { parentPort, workerData } from 'node:worker_threads';

import { ExtractError, failureName, isExtractError, type ExtractDebug, type ExtractRequest, type WorkerAnswer } from './types';

const debug: ExtractDebug = { blockedCalls: 0, entriesRead: [] };

function refuse(): never {
  debug.blockedCalls += 1;
  throw new Error('refused: the file reader has no network, process or thread access');
}

function lockDown(): void {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const patch = (target: Record<string, unknown> | undefined, names: string[]): void => {
    if (!target) return;
    for (const name of names) {
      try {
        if (typeof target[name] === 'function') Object.defineProperty(target, name, { value: refuse, writable: false, configurable: false });
      } catch {
        // a property that cannot be replaced is left; the socket layer below still refuses
      }
    }
  };
  const net = require('node:net') as { Socket: { prototype: Record<string, unknown> } } & Record<string, unknown>;
  patch(net.Socket.prototype, ['connect']);
  patch(net, ['connect', 'createConnection', 'createServer']);
  const dgram = require('node:dgram') as { Socket: { prototype: Record<string, unknown> } } & Record<string, unknown>;
  patch(dgram.Socket.prototype, ['bind', 'send', 'connect']);
  patch(dgram, ['createSocket']);
  const dns = require('node:dns') as Record<string, unknown> & { promises: Record<string, unknown> };
  patch(dns, ['lookup', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveTxt', 'resolveCname', 'resolveMx', 'resolveSrv', 'reverse']);
  patch(dns.promises, ['lookup', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveTxt', 'reverse']);
  for (const mod of ['node:http', 'node:https', 'node:http2']) patch(require(mod) as Record<string, unknown>, ['request', 'get', 'connect', 'createServer', 'createSecureServer']);
  patch(require('node:tls') as Record<string, unknown>, ['connect', 'createServer']);
  patch(require('node:child_process') as Record<string, unknown>, ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']);
  patch(require('node:worker_threads') as Record<string, unknown>, ['Worker']);
  patch(globalThis as unknown as Record<string, unknown>, ['fetch', 'WebSocket', 'EventSource', 'XMLHttpRequest']);
  /* eslint-enable @typescript-eslint/no-require-imports */
}

async function main(): Promise<void> {
  const port = parentPort;
  if (!port) return;
  const { bytes, request } = workerData as { bytes: Uint8Array; request: ExtractRequest };
  let answer: WorkerAnswer;
  try {
    lockDown();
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
