// Example: the files your agent holds (E57.4). Give the agent a file of your own from a stream, list your files, read one's
// details, download it as a stream and delete it. Files are temporary: 24 hours by default.
//
//   HEXACTRA_CONSOLE_URL=https://console.example.test HEXACTRA_TOKEN=pat_… node dist/examples/files.js
//
// It prints one JSON line and never prints the token. A file name is text a web page may have chosen: treat it as data.
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';

import { ConsoleApiError, createConsoleClient } from '../index.js';

async function main() {
  const baseUrl = process.env.HEXACTRA_CONSOLE_URL;
  const token = process.env.HEXACTRA_TOKEN;
  if (!baseUrl || !token) throw new Error('Set HEXACTRA_CONSOLE_URL and HEXACTRA_TOKEN');
  const hx = createConsoleClient({ baseUrl, token });

  // A stream of 2 MB, made as it is sent: `upload` never holds the whole file. From disk: `createReadStream(path)`.
  const sent = createHash('sha256');
  async function* generated(): AsyncGenerator<Uint8Array> {
    for (let i = 0; i < 32; i++) {
      const chunk = Buffer.alloc(64 * 1024, `line ${i}\n`);
      sent.update(chunk);
      yield chunk;
    }
  }
  const stored = await hx.files.upload(Readable.from(generated()), { name: 'notes for the portal.txt' });

  const usage = await hx.files.usage();
  const page = await hx.files.list({ source: 'owner', limit: 10 });
  const one = await hx.files.get(stored.handle);

  // The bytes come back as a stream: here they are only hashed.
  const { file, stream } = await hx.files.download(stored.id);
  const received = createHash('sha256');
  let bytes = 0;
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
    received.update(chunk);
    bytes += chunk.length;
  }

  // A small file from memory works too (a Blob or File is sent as a form).
  const small = await hx.files.upload(new Blob(['hello']), { name: 'hello.txt' });

  await hx.files.delete(stored.id);
  await hx.files.delete(small.id);
  let afterDelete = 'still there';
  try {
    await hx.files.get(stored.id);
  } catch (e) {
    if (e instanceof ConsoleApiError) afterDelete = e.code ?? String(e.status);
    else throw e;
  }

  process.stdout.write(
    `${JSON.stringify({
      stored: { name: stored.name, source: stored.source, size: stored.size, contentType: stored.contentType, state: stored.state },
      sha256Matches: stored.sha256 === sent.digest('hex') && stored.sha256 === received.digest('hex'),
      downloaded: bytes,
      downloadedName: file.name,
      listed: page.items.some((f) => f.id === stored.id),
      sameByHandle: one.id === stored.id,
      small: { size: small.size, name: small.name },
      keepHours: usage.keepHours,
      enabled: usage.enabled,
      afterDelete,
    })}\n`,
  );
}

main().catch((e) => {
  process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
