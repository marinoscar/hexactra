#!/usr/bin/env node
// E57.1 spike (#1134), question 13: moving 500 MiB from a node to console storage in parts.
//
//   node tests/e2e/spikes/files/transport.mjs [--size-mib=500] [--parts-mib=1,8,32]
//
// Four processes, so each hop's memory is measured by itself (VmHWM, the peak resident set):
//   node    reads the file from disk and PUTs it in parts (the host agent's side);
//   proxy   a streaming reverse proxy with no request buffering. A STAND-IN for nginx: this container has no
//           nginx package, so the nginx hop itself is not measured here (README, question 13);
//   fabric  spools each part to one file per transfer with positional writes, serves it back with Range;
//   console reads the content and writes it to "storage", hashing as it goes.
// No browser is involved.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { closeSync, createReadStream, createWriteStream, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeSync } from 'node:fs';
import { open } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const MIB = 1 << 20;
const role = process.argv[2];
const arg = (name, dflt) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1] ?? dflt;
const hwm = (pid) => Math.round(Number(/VmHWM:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1] ?? 0) / 1024);
const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));

if (role === 'fabric') {
  const [spool, partBytes] = [process.argv[3], Number(process.argv[4])];
  const fh = await open(spool, 'w+');
  const server = http.createServer(async (req, res) => {
    const part = /^\/parts\/(\d+)$/.exec(req.url);
    if (req.method === 'PUT' && part) {
      let at = Number(part[1]) * partBytes; // positional: a repeated part lands on the same bytes
      for await (const chunk of req) at += (await fh.write(chunk, 0, chunk.length, at)).bytesWritten;
      return res.writeHead(204).end();
    }
    if (req.method === 'GET' && req.url === '/content') {
      const size = statSync(spool).size;
      const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
      const start = m ? Number(m[1]) : 0;
      const end = m && m[2] ? Number(m[2]) : size - 1;
      res.writeHead(m ? 206 : 200, { 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${size}` });
      return pipeline(createReadStream(spool, { start, end }), res).catch(() => {});
    }
    res.writeHead(404).end();
  });
  process.send({ port: await listen(server) });
} else if (role === 'proxy') {
  const upstream = Number(process.argv[3]);
  const server = http.createServer((req, res) => {
    const out = http.request({ host: '127.0.0.1', port: upstream, method: req.method, path: req.url, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    req.pipe(out); // streamed through: what `proxy_request_buffering off` asks of nginx
  });
  process.send({ port: await listen(server) });
} else if (role === 'node') {
  const [port, file, partBytes] = [Number(process.argv[3]), process.argv[4], Number(process.argv[5])];
  const size = statSync(file).size;
  const hash = crypto.createHash('sha256');
  const agent = new http.Agent({ keepAlive: true });
  for (let n = 0; n * partBytes < size; n++) {
    const start = n * partBytes;
    const end = Math.min(size, start + partBytes) - 1;
    await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, agent, method: 'PUT', path: `/parts/${n}`, headers: { 'content-length': end - start + 1 } }, (res) => {
        res.resume();
        res.on('end', () => (res.statusCode === 204 ? resolve() : reject(new Error(`part ${n}: ${res.statusCode}`))));
      });
      req.on('error', reject);
      const src = createReadStream(file, { start, end });
      src.on('data', (c) => hash.update(c));
      src.pipe(req);
    });
  }
  process.send({ sha256: hash.digest('hex'), peakMb: hwm(process.pid) });
  process.exit(0);
} else if (role === 'console') {
  const [port, target] = [Number(process.argv[3]), process.argv[4]];
  const hash = crypto.createHash('sha256');
  await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/content' }, (res) => {
      res.on('data', (c) => hash.update(c));
      pipeline(res, createWriteStream(target)).then(resolve, reject);
    });
  });
  process.send({ sha256: hash.digest('hex'), peakMb: hwm(process.pid) });
  process.exit(0);
} else {
  const sizeMib = Number(arg('size-mib', '500'));
  const work = mkdtempSync(join(tmpdir(), 'hexactra-transport-spike-'));
  const source = join(work, 'source.bin');
  const fd = openSync(source, 'w');
  for (let i = 0; i < sizeMib; i++) writeSync(fd, crypto.randomBytes(MIB));
  closeSync(fd);
  const me = fileURLToPath(import.meta.url);
  const child = (...args) => {
    const c = spawn(process.execPath, [me, ...args], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    return { c, msg: new Promise((r) => c.once('message', r)) };
  };
  const rows = [];
  for (const partMib of arg('parts-mib', '1,8,32').split(',').map(Number)) {
    const spool = join(work, `spool-${partMib}`);
    const fabric = child('fabric', spool, String(partMib * MIB));
    const { port: fabricPort } = await fabric.msg;
    const proxy = child('proxy', String(fabricPort));
    const { port: proxyPort } = await proxy.msg;
    let t = Date.now();
    const up = await child('node', String(proxyPort), source, String(partMib * MIB)).msg;
    const upMs = Date.now() - t;
    t = Date.now();
    const down = await child('console', String(fabricPort), join(work, `stored-${partMib}`)).msg; // the console reaches the fabric on the private network, not through nginx
    const downMs = Date.now() - t;
    rows.push({ partMib, parts: Math.ceil(sizeMib / partMib), nodeToFabricMs: upMs, fabricToStorageMs: downMs, sha256Match: up.sha256 === down.sha256, peakResidentMb: { node: up.peakMb, proxy: hwm(proxy.c.pid), fabric: hwm(fabric.c.pid), console: down.peakMb } });
    fabric.c.kill();
    proxy.c.kill();
    rmSync(spool, { force: true });
    rmSync(join(work, `stored-${partMib}`), { force: true });
  }
  rmSync(work, { recursive: true, force: true });
  console.log(JSON.stringify({ sizeMib, node: process.version, note: 'loopback, Node stand-in for the nginx hop; a bare Node process rests at about 45-60 MB', rows }, null, 1));
}
