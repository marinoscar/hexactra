// files_list (E57.12, #1146): the files in the owner's agent storage, as handles. A read: nothing changes.
import { z } from 'zod';

import { defineRunnerTool, digest } from '@marinoscar/hexactra-agent';
import { callPort, spanOutcome } from '../call';
import type { FilesContext } from '../context';
import { fileErrorText } from '../errors';
import { FILE_SOURCES } from '../ports';
import { FILE_SENTENCES, formatFiles } from '../results';

const parameters = z.object({
  source: z.enum(FILE_SOURCES).nullable(),
  from_this_job: z.boolean().nullable(),
});

export const filesList = defineRunnerTool({
  name: 'files_list',
  group: 'files',
  family: 'files',
  description:
    'List the files in agent storage: each with its handle, name, type, size, how long it is still kept and the site it came from. source narrows the list to one kind (download, owner, account, mail, mcp, web, generated); from_this_job true shows only the files this job stored.',
  parameters,
  batch: 'fill',
  available: (ctx: FilesContext) => ctx.ext.files != null,
  async execute(ctx: FilesContext, { source, from_this_job }) {
    const started = Date.now();
    const files = ctx.ext.files!;
    const args = { source, from_this_job };
    // One more than shown, to say honestly when there are more.
    const out = await callPort(ctx, 'files_list', () => files.store.list({ source: source ?? null, runId: from_this_job ? ctx.run.id : null, limit: files.limits.listMax + 1 }));
    if (!out.ok) {
      if ('refused' in out) return out.refused;
      if ('stopped' in out) return out.stopped;
      spanOutcome(ctx, out.code.toLowerCase());
      await ctx.record('action', 'files_list', args, false, `failed (${out.code})`, started);
      return fileErrorText(out.code);
    }
    const shown = out.value.slice(0, files.limits.listMax);
    const more = out.value.length > shown.length;
    spanOutcome(ctx, 'ok', { count: shown.length });
    if (shown.length === 0) {
      await ctx.record('action', 'files_list', args, true, 'no files', started, undefined, { contentHash: digest('[]') });
      return source || from_this_job ? FILE_SENTENCES.noFilesFiltered : FILE_SENTENCES.noFiles;
    }
    // The step keeps the count only: a listed file is not a file of this run, and the run page reads `files` as the run's own.
    await ctx.record('action', 'files_list', { ...args, count: shown.length }, true, `${shown.length} ${shown.length === 1 ? 'file' : 'files'}${more ? ' (more exist)' : ''}`, started, undefined, { contentHash: digest(JSON.stringify(shown.map((f) => f.handle))) });
    return `${formatFiles(shown, ctx.ports.clock.now())}${more ? `\n${FILE_SENTENCES.moreFiles}` : ''}`;
  },
});
