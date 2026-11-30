// The agent-files e2e harness's own checks (no browser): `node --test tests/e2e/lib/files-harness.test.mjs`.
//
// The flake of #1189 ("Remote control e2e" failed in files-upload.e2e.mjs with `ENOENT: scandir .../staging/<session>/<upload>`):
// the test listed a session's staging directory while the node removed it at the session's end, then read a directory that
// had just gone. The walk now reads a directory that goes away as empty. These checks remove a directory between the
// moment its parent is listed and the moment it is read, on a real file system, every time.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { find } from './files-harness.mjs';
import { createUploadSink, dispositionParams, multipartReader } from '../remote-fixture/files/uploads.mjs';

function tree() {
  const root = mkdtempSync(join(tmpdir(), 'hexactra-find-'));
  mkdirSync(join(root, 'session', 'upload'), { recursive: true });
  writeFileSync(join(root, 'session', 'upload', 'a.txt'), 'a');
  writeFileSync(join(root, 'kept.txt'), 'k');
  return root;
}

test('a directory removed after its parent was listed is read as empty, not ENOENT', () => {
  const root = tree();
  try {
    // The node's session end, at the worst moment: right after the walk listed the session's directory.
    const racing = (dir, opts) => {
      const entries = readdirSync(dir, opts);
      if (dir === join(root, 'session')) rmSync(join(root, 'session', 'upload'), { recursive: true, force: true });
      return entries;
    };
    assert.deepEqual(find(root, racing), [join(root, 'kept.txt')]);
    // Without the race, every file is found.
    mkdirSync(join(root, 'session', 'upload'), { recursive: true });
    writeFileSync(join(root, 'session', 'upload', 'b.txt'), 'b');
    assert.deepEqual(find(root).sort(), [join(root, 'kept.txt'), join(root, 'session', 'upload', 'b.txt')]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a missing root is empty; another error is not hidden', () => {
  assert.deepEqual(find(join(tmpdir(), 'hexactra-find-does-not-exist')), []);
  const denied = () => {
    throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
  };
  assert.throws(() => find('/anywhere', denied), /EACCES/);
});

test('the upload site reads multipart as a stream, cut at any byte', () => {
  const boundary = '----WebKitFormBoundaryAbC123';
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="trusted"\r\n\r\ntrue\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a%22b ñ 📄.txt"\r\nContent-Type: text/plain\r\n\r\n`),
    Buffer.from(`one\r\n--not-the-boundary\r\n`),
    Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="empty.bin"\r\n\r\n`),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  for (const cut of [1, 3, 7, 64, body.length]) {
    const parts = [];
    const r = multipartReader(boundary, (headers) => {
      const p = { d: dispositionParams(headers['content-disposition']), bytes: [] };
      parts.push(p);
      return { write: (b) => p.bytes.push(Buffer.from(b)), end: () => (p.done = true) };
    });
    for (let at = 0; at < body.length; at += cut) r.write(body.subarray(at, at + cut));
    r.end();
    assert.deepEqual(
      parts.map((p) => [p.d.name, p.d.filename, Buffer.concat(p.bytes).toString('utf8'), p.done]),
      [
        ['trusted', undefined, 'true', true],
        ['file', 'a"b ñ 📄.txt', 'one\r\n--not-the-boundary\r\n', true],
        ['file', 'empty.bin', '', true],
      ],
      `cut every ${cut} bytes`,
    );
  }
});

test('chunked slices out of order are an error, never a file', async () => {
  const sink = createUploadSink();
  const fake = (path) => {
    const listeners = {};
    const req = { url: path, method: 'POST', headers: {}, on: (ev, fn) => ((listeners[ev] = fn), req), resume: () => {}, destroy: () => {} };
    const res = { headersSent: false, writeHead: () => ({ end: () => {} }) };
    return { req, res, emit: (ev, d) => listeners[ev]?.(d) };
  };
  const first = fake('/up/chunk?case=c&id=x&index=1&count=2&name=f');
  assert.equal(sink.handle(first.req, first.res), true);
  assert.deepEqual(sink.received, []);
  assert.match(sink.errors[0], /slice 1 of x arrived when 0 was expected/);
});
