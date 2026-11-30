#!/usr/bin/env node
// file_view in the BUILT API (E58.18, #1247): renders the bill fixture (3 pages, CID fonts, an empty user password) and the scan through
// dist's own render thread (`dist/agent-files/extract/view-main.js`, PDFium in WebAssembly), as the API image runs it. Exit 1 on any
// failure. Prints counts and sizes only, never a page's text. Run after `npm run build`:  node scripts/file-view-check.js
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { Readable } = require('node:stream');

const { viewFile } = require('../dist/agent-files/extract/file-view');

const FIXTURES = join(__dirname, '..', 'test', 'fixtures', 'file-read');
const CASES = [
  { file: 'view-bill.pdf', pages: 3, text: true },
  { file: 'view-scanned-bill.pdf', pages: 2, text: false },
];

async function main() {
  let failed = false;
  for (const c of CASES) {
    const bytes = readFileSync(join(FIXTURES, c.file));
    let blocked = -1;
    try {
      const out = await viewFile({
        open: async () => ({ contentType: 'application/pdf', size: bytes.length, stream: Readable.from([bytes]) }),
        range: { pageFrom: 1, pageTo: 10, images: true },
        maxInputBytes: 50 * 1024 * 1024,
        signal: new AbortController().signal,
        onDebug: (d) => (blocked = d.blockedCalls),
      });
      const ok = out.total === c.pages && out.pages.length === c.pages && out.pages.every((p) => p.image && p.image.mime === 'image/jpeg' && Math.max(p.image.width, p.image.height) === 1600 && (p.text !== null) === c.text) && blocked === 0;
      console.log(JSON.stringify({ file: c.file, ok, total: out.total, pages: out.pages.length, bytes: out.pages.map((p) => (p.image ? Math.round((p.image.base64.length * 3) / 4) : 0)), blockedCalls: blocked }));
      if (!ok) failed = true;
    } catch (e) {
      console.log(JSON.stringify({ file: c.file, ok: false, code: e && e.code, failure: e && e.failure }));
      failed = true;
    }
  }
  process.exit(failed ? 1 : 0);
}

void main();
