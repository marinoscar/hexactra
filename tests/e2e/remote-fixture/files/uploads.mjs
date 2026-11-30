// The upload half of the agent-files fixture site (E57.17, #1151): what a website receives when the agent gives it a file.
//
// `createUploadSink()` gives an e2e's in-process server a handler for `/up/...` (mount it beside `createFilesFixture()`'s
// `handle`; it answers `false` for a path that is not its own) and a record of every file a page sent:
//
//   POST /up/form?case=&who=   multipart/form-data, as a <form> or `fetch(FormData)` sends it: each file part is read as a
//                              stream (name, size, sha256, its place in the request); text fields are kept beside it
//   POST /up/json?case=&who=   JSON `{ name, type, size, base64 }`: a page that read the file itself (FileReader) and posts it
//   POST /up/chunk?case=&who=&id=&index=&count=&name=
//                              one slice of a file, raw; the slices of one id must arrive in order, and the file is recorded
//                              once its last slice arrived (a resumable / chunked upload)
//
// Nothing is held in memory but the parser's look-behind: a 500 MiB upload passes through with flat memory.

import crypto from 'node:crypto';

/** A record of one received file. */
// { case, who, via: 'form' | 'json' | 'chunk', field, name, type, size, sha256, index, fields, requests }

/**
 * A streaming multipart/form-data reader. `onPart(headers)` is called at the start of each part and answers a sink
 * `{ write(buf), end() }`.
 */
export function multipartReader(boundary, onPart) {
  const delimiter = Buffer.from(`\r\n--${boundary}`);
  // The body starts with `--boundary` (no CR LF before it): pretend there was one.
  let buf = Buffer.from('\r\n');
  let state = 'preamble';
  let part = null;
  let headerBytes = Buffer.alloc(0);
  const keep = delimiter.length + 4;
  function step() {
    for (;;) {
      if (state === 'preamble' || state === 'body') {
        const at = buf.indexOf(delimiter);
        if (at < 0) {
          // Everything but a possible start of the delimiter belongs to the part.
          const safe = Math.max(0, buf.length - keep);
          if (state === 'body' && safe > 0) part.write(buf.subarray(0, safe));
          buf = buf.subarray(safe);
          return;
        }
        if (state === 'body') {
          if (at > 0) part.write(buf.subarray(0, at));
          part.end();
          part = null;
        }
        buf = buf.subarray(at + delimiter.length);
        state = 'after-delimiter';
      }
      if (state === 'after-delimiter') {
        if (buf.length < 2) return;
        if (buf[0] === 0x2d && buf[1] === 0x2d) {
          state = 'done';
          buf = Buffer.alloc(0);
          return;
        }
        // CR LF, then the part's headers.
        buf = buf.subarray(2);
        state = 'headers';
        headerBytes = Buffer.alloc(0);
      }
      if (state === 'headers') {
        headerBytes = Buffer.concat([headerBytes, buf]);
        buf = Buffer.alloc(0);
        const end = headerBytes.indexOf('\r\n\r\n');
        if (end < 0) {
          if (headerBytes.length > 64 * 1024) throw new Error('multipart headers too long');
          return;
        }
        const headers = {};
        for (const line of headerBytes.subarray(0, end).toString('utf8').split('\r\n')) {
          const colon = line.indexOf(':');
          if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
        }
        buf = headerBytes.subarray(end + 4);
        headerBytes = Buffer.alloc(0);
        part = onPart(headers);
        state = 'body';
      }
      if (state === 'done') return;
    }
  }
  return {
    write(chunk) {
      if (state === 'done') return;
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      step();
    },
    end() {
      if (state !== 'done') throw new Error(`multipart body ended in state ${state}`);
    },
  };
}

/** `name="x"; filename="y"` of a Content-Disposition, as Chrome writes it (UTF-8, `"` as %22, CR LF as %0D%0A). */
export function dispositionParams(value) {
  const out = {};
  for (const m of String(value ?? '').matchAll(/;\s*([a-z*]+)="((?:[^"\\]|\\.)*)"/gi)) {
    out[m[1].toLowerCase()] = m[2].replaceAll('%22', '"').replaceAll('%0D', '\r').replaceAll('%0A', '\n');
  }
  return out;
}

export function createUploadSink() {
  /** Every file a page sent, in the order its request ended. */
  const received = [];
  /** Every request to `/up/`, for "nothing was sent" checks: `{ path, case, who }`. */
  const requests = [];
  /** Chunked uploads in progress: id -> { next, hash, size }. */
  const chunks = new Map();
  /** Errors a request met (a malformed body, a slice out of order): an e2e fails on any. */
  const errors = [];

  function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    if (!url.pathname.startsWith('/up/')) return false;
    const q = url.searchParams;
    const meta = { case: q.get('case') ?? '', who: q.get('who') ?? '', host: req.headers.host ?? '' };
    requests.push({ path: url.pathname, ...meta });
    const ok = (body = 'ok') => res.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store', 'access-control-allow-origin': '*' }).end(body);
    const bad = (why) => {
      errors.push(`${url.pathname} ${meta.case}: ${why}`);
      if (!res.headersSent) res.writeHead(400, { 'content-type': 'text/plain' }).end(why);
    };
    if (req.method !== 'POST') return bad('not a POST'), true;

    switch (url.pathname) {
      case '/up/form': {
        const type = req.headers['content-type'] ?? '';
        const boundary = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(type);
        if (!type.startsWith('multipart/form-data') || !boundary) return bad(`not multipart: ${type}`), true;
        const fields = {};
        const files = [];
        const reader = multipartReader(boundary[1] ?? boundary[2], (headers) => {
          const d = dispositionParams(headers['content-disposition']);
          if (d.filename === undefined) {
            let text = '';
            return { write: (b) => (text += b.toString('utf8')), end: () => (fields[d.name] = text) };
          }
          const hash = crypto.createHash('sha256');
          let size = 0;
          return {
            write: (b) => {
              hash.update(b);
              size += b.length;
            },
            end: () => files.push({ field: d.name, name: d.filename, type: headers['content-type'] ?? '', size, sha256: hash.digest('hex') }),
          };
        });
        req.on('data', (d) => {
          try {
            reader.write(d);
          } catch (e) {
            bad(String(e.message ?? e));
            req.destroy();
          }
        });
        req.on('end', () => {
          try {
            reader.end();
          } catch (e) {
            return bad(String(e.message ?? e));
          }
          // A field that was left empty is sent as a part with an empty name and no bytes: not a file.
          const real = files.filter((f) => f.name !== '' || f.size > 0);
          real.forEach((f, index) => received.push({ ...meta, via: 'form', ...f, index, count: real.length, fields }));
          ok(`received ${real.length}`);
        });
        return true;
      }
      case '/up/json': {
        let text = '';
        req.on('data', (d) => (text += d.toString('utf8')));
        req.on('end', () => {
          let j;
          try {
            j = JSON.parse(text);
          } catch {
            return bad('not JSON');
          }
          const bytes = Buffer.from(String(j.base64 ?? ''), 'base64');
          if (bytes.length !== j.size) return bad(`declared ${j.size} bytes, carried ${bytes.length}`);
          received.push({ ...meta, via: 'json', field: '', name: j.name, type: j.type ?? '', size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), index: 0, count: 1, fields: {} });
          ok();
        });
        return true;
      }
      case '/up/chunk': {
        const id = q.get('id') ?? '';
        const index = Number(q.get('index'));
        const count = Number(q.get('count'));
        const entry = chunks.get(id) ?? { next: 0, hash: crypto.createHash('sha256'), size: 0, requests: 0 };
        chunks.set(id, entry);
        if (index !== entry.next) {
          req.resume();
          return bad(`slice ${index} of ${id} arrived when ${entry.next} was expected`), true;
        }
        entry.next += 1;
        entry.requests += 1;
        req.on('data', (d) => {
          entry.hash.update(d);
          entry.size += d.length;
        });
        req.on('end', () => {
          if (index === count - 1) {
            chunks.delete(id);
            received.push({ ...meta, via: 'chunk', field: '', name: q.get('name') ?? '', type: '', size: entry.size, sha256: entry.hash.digest('hex'), index: 0, count: 1, fields: {}, requests: entry.requests });
          }
          ok();
        });
        return true;
      }
      default:
        return bad('no such upload handler'), true;
    }
  }

  /** The files received for `which` (and `who`), once there are `count`; ordered by request, then by place in it. */
  async function receivedFor(which, count, { who, timeoutMs = 15_000 } = {}) {
    const mine = () => received.filter((r) => r.case === which && (who === undefined || r.who === who));
    const end = Date.now() + timeoutMs;
    while (mine().length < count) {
      if (errors.length) throw new Error(`the upload site met errors: ${errors.join('; ')}`);
      if (Date.now() > end) throw new Error(`timed out waiting for ${count} file(s) for ${which}${who ? ` (${who})` : ''}; got ${mine().length}`);
      await new Promise((r) => setTimeout(r, 100));
    }
    return mine();
  }
  /** Forget what was received (between rows). */
  function clear() {
    received.length = 0;
    requests.length = 0;
  }

  return { handle, received, requests, errors, receivedFor, clear };
}
