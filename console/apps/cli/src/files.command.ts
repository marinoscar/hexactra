import type { Command } from 'commander';
import type { CliCommandRegistration } from '@marinoscar/platform-cli/core';

import { consoleApi, consoleCredentials } from './console-api.js';
import { displayPath, downloadFile, downloadTarget, fileErrorMessage, fileLine, formatBytes, timeLeft, uploadFile, usageLine, type FileUsage, type FileView, type FilesTarget } from './files.js';

const out = (s: string): void => {
  process.stdout.write(`${s}\n`);
};

/** Tests swap the transfers' target (a fake `fetch`, no real login). */
let targetFactory: (() => FilesTarget) | null = null;
export function setFilesTargetFactory(next: (() => FilesTarget) | null): void {
  targetFactory = next;
}
const target = (): FilesTarget => (targetFactory ? targetFactory() : consoleCredentials());
/** Where a file is uploaded to: what `files put`, and a run that is given a file from disk (#1140), use. */
export const filesTarget = target;

/** A refusal of the JSON routes, in the same words as the transfers'. */
async function plain<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    const e = err as { code?: string; status?: number; serverMessage?: string };
    if (typeof e.status === 'number' && e.code) throw Object.assign(new Error(fileErrorMessage(e.code, e.status, e.serverMessage)), { status: e.status, code: e.code });
    throw err;
  }
}

/** `hexactra files …` over /api/files: the files your agent holds. They are temporary (24 hours by default). */
export const filesCommand: CliCommandRegistration = (program: Command) => {
  const files = program.command('files').description('Agent files: what your agent downloaded or was given. Temporary: deleted 24 hours after they are stored (by default)');
  files
    .command('ls')
    .description('Your files, newest first, with the time each has left')
    .option('--run <id>', 'only the files this run stored')
    .option('--source <source>', 'only files from this source: download, owner, account, mail, mcp, web or generated')
    .option('--json', 'print JSON')
    .action(async (o: { run?: string; source?: string; json?: boolean }) => {
      const all: FileView[] = [];
      let cursor: string | null = null;
      do {
        const query: Record<string, string> = { limit: '200' };
        if (o.run) query.runId = o.run;
        if (o.source) query.source = o.source;
        if (cursor) query.cursor = cursor;
        const page = await plain(() => consoleApi().get<{ items: FileView[]; nextCursor: string | null }>('/files', { query }));
        all.push(...page.items);
        cursor = page.nextCursor;
      } while (cursor);
      if (o.json) return out(JSON.stringify(all, null, 2));
      if (all.length === 0) return out('No files.');
      const now = Date.now();
      for (const f of all) out(fileLine(f, now));
    });
  files
    .command('show <file>')
    .description("One file's details (its id, or its handle such as file_1a2b3c4d5e)")
    .option('--json', 'print JSON')
    .action(async (ref: string, o: { json?: boolean }) => {
      const f = await plain(() => consoleApi().get<FileView>(`/files/${encodeURIComponent(ref)}`));
      if (o.json) return out(JSON.stringify(f, null, 2));
      out(f.name);
      out(`id: ${f.id}  (${f.handle})`);
      out(`type: ${f.contentType}${f.mismatch ? "  (does not match the name's extension)" : ''}`);
      out(`size: ${formatBytes(f.size)} (${f.size} bytes)`);
      out(`source: ${f.source}${f.originDomain ? ` from ${f.originDomain}` : ''}${f.runId ? `, run ${f.runId}` : ''}`);
      out(`deleted in: ${timeLeft(f.expiresAt)} (${f.expiresAt})`);
      if (f.state !== 'ready') out(`state: ${f.state}${f.failureCode ? ` (${f.failureCode})` : ''}`);
    });
  files
    .command('get <file>')
    .description('Download a file to this directory under its stored name, or to -o <path>')
    .option('-o, --output <path>', 'where to write: a file path, or a directory to write the stored name in')
    .option('--force', 'replace a file that already exists')
    .action(async (ref: string, o: { output?: string; force?: boolean }) => {
      const f = await plain(() => consoleApi().get<FileView>(`/files/${encodeURIComponent(ref)}`));
      const path = downloadTarget(f.name, o.output);
      const link = await plain(() => consoleApi().post<{ url: string; expiresAt: string }>(`/files/${f.id}/link`, {}));
      const done = await downloadFile(target(), f, link.url, path, { force: o.force });
      out(`wrote ${displayPath(done.path)} (${formatBytes(done.bytes)})`);
    });
  files
    .command('put <path>')
    .description('Give your agent a file of your own. It is deleted like any agent file (24 hours by default)')
    .option('--json', 'print JSON')
    .action(async (path: string, o: { json?: boolean }) => {
      const f = await uploadFile(target(), path);
      if (o.json) return out(JSON.stringify(f, null, 2));
      out(`stored ${f.name}  ${f.handle}  ${formatBytes(f.size)}  deleted in ${timeLeft(f.expiresAt)}`);
    });
  files
    .command('rm <file>')
    .description('Delete a file now (its id or handle)')
    .action(async (ref: string) => {
      const f = await plain(() => consoleApi().get<FileView>(`/files/${encodeURIComponent(ref)}`));
      await plain(() => consoleApi().delete(`/files/${f.id}`));
      out(`deleted ${f.name}  ${f.handle}`);
    });
  files
    .command('usage')
    .description('How much file storage you use, your limit, and how long a file is kept')
    .option('--json', 'print JSON')
    .action(async (o: { json?: boolean }) => {
      const u = await plain(() => consoleApi().get<FileUsage>('/files/usage'));
      if (o.json) return out(JSON.stringify(u, null, 2));
      out(usageLine(u));
    });
};
