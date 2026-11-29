// file_delete (E57.12, #1146): delete one of the owner's stored files. No question is asked: it is the agent's own temporary copy, the
// store keeps it a day at most, and the port can only reach the files of the run's owner.
import { z } from 'zod';

import { defineRunnerTool } from '@marinoscar/hexactra-agent';
import { callPort, fileRef, maskedName, spanOutcome, stepFile } from '../call';
import type { FilesContext } from '../context';
import { fileErrorText } from '../errors';
import { cleanName, FILE_SENTENCES, formatBytes, sizeBucket } from '../results';

const parameters = z.object({
  file: z.string().min(1).max(64),
});

export const fileDelete = defineRunnerTool({
  name: 'file_delete',
  group: 'files',
  family: 'files',
  description: 'Delete one file from agent storage by its handle. It cannot be brought back. It deletes only the stored copy: nothing on a website or in an account changes.',
  parameters,
  batch: 'fill',
  available: (ctx: FilesContext) => ctx.ext.files != null,
  async execute(ctx: FilesContext, { file }) {
    const started = Date.now();
    const files = ctx.ext.files!;
    const args = { file: ctx.ports.policy.mask(file).slice(0, 64) };
    const ref = fileRef(file);
    if (!ref) {
      await ctx.record('action', 'file_delete', args, false, 'refused: not a file handle', started);
      return FILE_SENTENCES.badHandle;
    }
    const out = await callPort(ctx, 'file_delete', () => files.store.remove(ref));
    if (!out.ok) {
      if ('refused' in out) return out.refused;
      if ('stopped' in out) return out.stopped;
      spanOutcome(ctx, out.code.toLowerCase());
      await ctx.record('action', 'file_delete', args, false, `failed (${out.code})`, started);
      return fileErrorText(out.code);
    }
    const f = out.value;
    spanOutcome(ctx, 'ok', { count: 1, sizeBucket: sizeBucket(f.size) });
    // `file: { handle, id, name, size }`: the run page shows it under the run's files as deleted.
    await ctx.record('action', 'file_delete', { file: stepFile(ctx, f) }, true, `deleted "${maskedName(ctx, f.name)}" (${formatBytes(f.size)})`, started);
    return `Deleted ${f.handle} ("${cleanName(f.name)}") from agent storage.`;
  },
});
