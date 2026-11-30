// The lockdown of a parser thread (E57.18, #1152; shared with `file_view`'s render thread by E58.18, #1247). Before a parser or a renderer
// is loaded, everything it could use to reach outside the thread is replaced by a refusal that is counted: a socket, a name lookup, `fetch`,
// a child process, another thread. A correct parser never calls any of them; the count is what the tests assert is zero for a file that
// names a remote address.

let blocked: () => void = () => undefined;

function refuse(): never {
  blocked();
  throw new Error('refused: the file reader has no network, process or thread access');
}

/** Replaces every way out of the thread with a refusal; `onBlocked` is called for each refused call. */
export function lockDown(onBlocked: () => void): void {
  blocked = onBlocked;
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
