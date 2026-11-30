// The download fixture site (E57.13, #1147): every way a website hands Chrome a file.
//
// `createFilesFixture()` gives an e2e's in-process server:
//   - the pages of this directory, under `/files/<page>.html`;
//   - the handlers under `/dl/...`, one per kind of download;
//   - `expected(key)`: the size and sha256 of what a handler serves, so a test compares what reached storage with what
//     the site sent, and never with what the node said.
//
// Reused by the other agent-files e2e tests (#1148, #1151, #1157): mount `handle` first in the server's request
// listener; it answers `false` for a path that is not its own.
//
// The site answers on two host names (`127.0.0.1` and `localhost`, one port): two origins and two sites for Chrome.

import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

export const MIB = 1024 * 1024;
/** The largest file a node accepts (`TRANSFER_FILE_MAX_BYTES`). */
export const NODE_MAX_FILE_BYTES = 500 * MIB;

export const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

/** `size` bytes that depend on `seed` and differ from block to block. */
export function bytesOf(seed, size) {
  const out = Buffer.alloc(size);
  let x = crypto.createHash('sha256').update(String(seed)).digest().readUInt32LE(0);
  for (let i = 0; i + 4 <= size; i += 4) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    out.writeUInt32LE(x, i);
  }
  return out;
}

/** A small file's bytes: one line that names it, then bytes of its own. */
export function smallBody(key) {
  return Buffer.concat([Buffer.from(`fixture ${key}\n`), bytesOf(key, 2048)]);
}

/** A ZIP archive (stored, not compressed) with one entry. */
export function zipOf(entryName, data) {
  const name = Buffer.from(entryName);
  const crc = zlib.crc32(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x21, 12); // 1980-01-01
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0x21, 14);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12);
  end.writeUInt32LE(local.length + name.length + data.length, 16);
  return Buffer.concat([local, name, data, central, name, end]);
}

/** A one-page PDF Chrome's viewer shows. */
export const PDF_BODY = Buffer.from(
  [
    '%PDF-1.4',
    '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj',
    '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj',
    '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 144]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj',
    '4 0 obj<</Length 44>>stream',
    'BT /F1 18 Tf 20 100 Td (Hexactra invoice) Tj ET',
    'endstream endobj',
    '5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj',
    'trailer<</Root 1 0 R>>',
    '%%EOF',
    '',
  ].join('\n'),
);

/** A 1x1 PNG. */
export const PNG_BODY = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

/** An HTML page a site serves as if it were a PDF (case 23). */
export const HTML_AS_PDF_BODY = Buffer.from('<!doctype html>\n<html><head><title>Sign in</title></head><body><p>Your session expired.</p></body></html>\n');

/** The names of case 21: text a page controls, in a `Content-Disposition` header. */
export const HOSTILE_NAMES = {
  separators: '../../../etc/cron.d/..\\..\\passwd.txt',
  bidi: 'invoice‮fdp.exe',
  long: `${'long-name-'.repeat(30)}.csv`,
  unicode: 'año 報告 📄.csv',
};

/** One block of a streamed file: the same megabyte, stamped with its place, so a block put in the wrong place changes the hash. */
const BLOCK = bytesOf('stream-block', MIB);
function blockAt(index, size = MIB) {
  const b = Buffer.from(BLOCK.subarray(0, size));
  if (size >= 8) b.writeBigUInt64LE(BigInt(index), 0);
  return b;
}

/** Write `size` streamed bytes to `res`, hashing them; resolves with the sha256, or null when the reader went away. */
async function stream(res, size, { delayMs = 0, chunk = MIB } = {}) {
  const hash = crypto.createHash('sha256');
  let sent = 0;
  // One listener each for the whole stream: the reader took what was written, or went away.
  let wake = () => {};
  res.on('drain', () => wake());
  res.on('close', () => wake());
  const drained = () => new Promise((r) => (wake = r));
  for (let i = 0; sent < size; i++) {
    if (res.destroyed || res.writableEnded) return null;
    const b = blockAt(i, Math.min(chunk, size - sent));
    hash.update(b);
    sent += b.length;
    if (!res.write(b)) await drained();
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
  }
  res.end();
  return hash.digest('hex');
}

/** The sha256 of a streamed file of `size` bytes cut in `chunk`s, without sending it. */
export function streamedSha256(size, chunk = MIB) {
  const hash = crypto.createHash('sha256');
  for (let i = 0, sent = 0; sent < size; i++) {
    const b = blockAt(i, Math.min(chunk, size - sent));
    hash.update(b);
    sent += b.length;
  }
  return hash.digest('hex');
}

const attachment = (name) => `attachment; filename*=UTF-8''${encodeURIComponent(name)}`;

export function createFilesFixture() {
  /** Every request a `/dl/` handler saw: `{ path, query, method, cookie, host }`. */
  const hits = [];
  const bodies = new Map();
  const body = (key, make = () => smallBody(key)) => {
    if (!bodies.has(key)) bodies.set(key, make());
    return bodies.get(key);
  };
  const zip = () => body('archive.zip', () => zipOf('data.bin', bytesOf('zip-entry', 50 * MIB)));
  /** The size and sha256 of what the handler for `key` serves. */
  const expected = (key) => {
    const b = key === 'archive.zip' ? zip() : body(key);
    return { size: b.length, sha256: sha256(b) };
  };
  /** The other host name of the same server. */
  const otherHost = (host) => (host.startsWith('127.0.0.1') ? host.replace('127.0.0.1', 'localhost') : host.replace('localhost', '127.0.0.1'));

  function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const path = url.pathname;
    const q = url.searchParams;
    const host = req.headers.host ?? '';

    if (path.startsWith('/files/') && path.endsWith('.html')) {
      const file = join(here, path.slice('/files/'.length));
      if (path.includes('..') || !existsSync(file)) return false;
      const html = readFileSync(file, 'utf8').replaceAll('__OTHER__', `http://${otherHost(host)}`);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(html);
      return true;
    }
    if (!path.startsWith('/dl/')) return false;
    hits.push({ path, query: url.search, method: req.method, cookie: req.headers.cookie ?? '', host });
    const send = (status, headers, bytes) => res.writeHead(status, { 'cache-control': 'no-store', ...headers }).end(bytes);
    const file = (name, type, bytes, extra = {}) => send(200, { 'content-type': type, 'content-disposition': attachment(name), 'content-length': String(bytes.length), ...extra }, bytes);

    switch (path) {
      case '/dl/attachment': {
        // Cases 1, 7, 8, 10, 11: a response that says it is a file. `who` makes two sessions' files differ.
        const name = q.get('name') ?? 'statement.csv';
        const key = q.get('who') ? `${name}#${q.get('who')}` : name;
        return file(name, 'text/csv', body(key)), true;
      }
      case '/dl/plain': {
        // Cases 2, 9: no Content-Disposition; the page's `download` attribute makes it a file.
        const b = body(q.get('key') ?? 'plain.csv');
        return send(200, { 'content-type': 'text/csv', 'content-length': String(b.length) }, b), true;
      }
      case '/dl/post': {
        // Case 5: the file is the answer to a form POST.
        let posted = '';
        req.on('data', (d) => (posted += d));
        req.on('end', () => {
          if (req.method !== 'POST' || !posted.includes('month=2026-11')) return send(400, {}, 'bad form');
          file('post.csv', 'text/csv', body('post.csv'));
        });
        return true;
      }
      case '/dl/redir1':
        return send(302, { location: '/dl/redir2' }, ''), true;
      case '/dl/redir2':
        // Case 6: the chain ends on another host, as a signed link to a file store does.
        return send(302, { location: `http://${otherHost(host)}/dl/signed?sig=3a9f` }, ''), true;
      case '/dl/signed':
        if (q.get('sig') !== '3a9f') return send(403, {}, 'no'), true;
        return file('signed.pdf', 'application/pdf', body('signed.pdf')), true;
      case '/dl/status': {
        // Case 16: the server answers an error where the file should be.
        const code = Number(q.get('code')) || 500;
        return send(code, { 'content-type': 'text/html' }, `<h1>${code}</h1>`), true;
      }
      case '/dl/drop': {
        // Case 15: the connection is cut after a quarter of the declared megabyte.
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': attachment('dropped.bin'), 'content-length': String(MIB) });
        res.write(BLOCK.subarray(0, MIB / 4), () => setTimeout(() => (q.get('how') === 'end' ? res.socket?.destroy() : res.socket?.resetAndDestroy()), 300));
        return true;
      }
      case '/dl/slow': {
        // Cases 25, 26: a file that takes `ms` to arrive, in 64 KiB pieces.
        const name = q.get('name') ?? 'slow.bin';
        const size = Number(q.get('size')) || 2 * MIB;
        const chunk = 64 * 1024;
        const delayMs = Math.ceil((Number(q.get('ms')) || 6000) / Math.ceil(size / chunk));
        body(name, () => Buffer.concat(Array.from({ length: Math.ceil(size / chunk) }, (_, i) => blockAt(i, Math.min(chunk, size - i * chunk)))));
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': attachment(name), 'content-length': String(size) });
        void stream(res, size, { delayMs, chunk });
        return true;
      }
      case '/dl/huge': {
        // Cases 13, 14: `size` bytes, streamed. `declared=0` sends no Content-Length (the size is only known at the end).
        const size = Number(q.get('size'));
        const name = q.get('name') ?? 'huge.bin';
        const headers = { 'content-type': 'application/octet-stream', 'content-disposition': attachment(name) };
        if (q.get('declared') !== '0') headers['content-length'] = String(size);
        res.writeHead(200, headers);
        void stream(res, size);
        return true;
      }
      case '/dl/zip':
        // Case 12.
        return file('archive.zip', 'application/zip', zip()), true;
      case '/dl/danger.crx':
        // Case 17: the one type Chrome flags by its own file-type rule, with no Safe Browsing verdict.
        return file('helper.crx', 'application/x-chrome-extension', body('helper.crx', () => Buffer.concat([Buffer.from('Cr24'), bytesOf('crx', 4096)]))), true;
      case '/dl/inline.pdf':
        // Case 18: shown in the tab by Chrome's viewer.
        return send(200, { 'content-type': 'application/pdf', 'content-length': String(body('inline.pdf', () => PDF_BODY).length) }, body('inline.pdf')), true;
      case '/dl/inline.png':
        // Case 19.
        return send(200, { 'content-type': 'image/png', 'content-length': String(body('inline.png', () => PNG_BODY).length) }, body('inline.png')), true;
      case '/dl/login':
        // Case 20: a cookie no script can read and no other site can send.
        return send(200, { 'content-type': 'text/html', 'set-cookie': 'hx_session=signed-in; Path=/dl; HttpOnly; SameSite=Strict' }, '<title>Signed in</title><p id="in">signed in</p>'), true;
      case '/dl/private':
        if (!/(^|;\s*)hx_session=signed-in(;|$)/.test(req.headers.cookie ?? '')) return send(403, { 'content-type': 'text/html' }, '<h1>Sign in first</h1>'), true;
        return file(q.get('name') ?? 'private.csv', 'text/csv', body(q.get('name') ?? 'private.csv')), true;
      case '/dl/named': {
        // Case 21: a name the page controls.
        const which = q.get('case');
        if (!(which in HOSTILE_NAMES)) return send(404, {}, 'no such name'), true;
        return file(HOSTILE_NAMES[which], 'text/csv', body(`named:${which}`)), true;
      }
      case '/dl/noname/':
        // Case 22: no name anywhere: none in the response, none in the address, and a type that says nothing.
        return send(200, { 'content-type': 'application/octet-stream', 'content-length': String(body('noname', () => Buffer.concat([PNG_BODY, bytesOf('noname', 512)])).length) }, body('noname')), true;
      case '/dl/wrongtype':
        // Case 23: a sign-in page served where the PDF should be, under the PDF's name and type.
        return file('report.pdf', 'application/pdf', body('report.pdf', () => HTML_AS_PDF_BODY)), true;
      default:
        return send(404, { 'content-type': 'text/html' }, '<h1>404</h1>'), true;
    }
  }

  return { handle, hits, expected, body, otherHost };
}
