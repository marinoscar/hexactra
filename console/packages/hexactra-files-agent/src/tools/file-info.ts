// file_info (E57.12, #1146): one stored file, by handle. A read: nothing changes.
import { z } from 'zod';

import { defineRunnerTool, digest } from '@marinoscar/hexactra-agent';
import { callPort, fileRef, maskedName, spanOutcome } from '../call';
import type { FilesContext } from '../context';
import { fileErrorText } from '../errors';
import { FILE_SENTENCES, formatBytes, formatFiles, sizeBucket } from '../results';

const parameters = z.object({
  file: z.string().min(1).max(64),
});

export const fileInfo = defineRunnerTool({
  name: 'file_info',
  group: 'files',
  family: 'files',
  description: "Describe one file in agent storage by its handle: name, type, size, how long it is still kept, the site it came from, and whether its content does not match its name's extension.",
  parameters,
  batch: 'fill',
  available: (ctx: FilesContext) => ctx.ext.files != null,
  async execute(ctx: FilesContext, { file }) {
    const started = Date.now();
    const files = ctx.ext.files!;
    const args = { file: ctx.ports.policy.mask(file).slice(0, 64) };
    const ref = fileRef(file);
    if (!ref) {
      await ctx.record('action', 'file_info', args, false, 'refused: not a file handle', started);
      return FILE_SENTENCES.badHandle;
    }
    const out = await callPort(ctx, 'file_info', () => files.store.info(ref));
    if (!out.ok) {
      if ('refused' in out) return out.refused;
      if ('stopped' in out) return out.stopped;
      spanOutcome(ctx, out.code.toLowerCase());
      await ctx.record('action', 'file_info', args, false, `failed (${out.code})`, started);
      return fileErrorText(out.code);
    }
    const f = out.value;
    spanOutcome(ctx, 'ok', { count: 1, sizeBucket: sizeBucket(f.size) });
    // `handle`, not `file: {…}`: the run page reads a step's `file` object as a file of this run, and this one may be another run's.
    await ctx.record('action', 'file_info', { handle: f.handle }, true, `"${maskedName(ctx, f.name)}" (${formatBytes(f.size)})`, started, undefined, { contentHash: digest(`${f.handle}:${f.size}:${f.contentType}`) });
    return formatFiles([f], ctx.ports.clock.now());
  },
});
