// `node dist/agent-files/extract/self-test.cli.js [file.pdf | - ...]` (E58.12, #1234): reads PDFs through the real extraction thread of the
// compiled API, as `file_read` does, and prints one JSON line each (a code, counts and a time: never text). With no argument it reads the
// embedded self-test PDF; `-` reads one PDF from stdin. Exit 1 when any is not read. CI runs it on the compiled output
// (.github/workflows/console.yml) and inside the built API image (scripts/stack-smoke.sh), so an image without its PDF parser fails CI.
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

import { pdfSelfTest, readPdfOnce } from './self-test';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let failed = false;
  if (args.length === 0) {
    const r = await pdfSelfTest();
    failed = !r.ok;
    process.stdout.write(`${JSON.stringify({ file: 'self-test', ...r })}\n`);
  }
  for (const a of args) {
    const r = await readPdfOnce(new Uint8Array(readFileSync(a === '-' ? 0 : a)));
    if (!r.ok) failed = true;
    process.stdout.write(`${JSON.stringify({ file: a === '-' ? 'stdin' : basename(a), ...r })}\n`);
  }
  process.exit(failed ? 1 : 0);
}

void main();
