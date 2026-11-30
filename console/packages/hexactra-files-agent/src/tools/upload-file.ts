// upload_file (E57.16, #1150): puts stored files on the page the browser is on, the way a person choosing them does. With the download
// tools this is "download from one site, upload to another". It is gated like a click on its target (the browser toolset's site gate and
// risk gate, named through `../upload`), and it is commit-class: many sites send a file the moment it is chosen, so the step is written
// as an intent before the browser is asked and an upload whose outcome is not known is never repeated.
import { z } from 'zod';

import { defineRunnerTool } from '@marinoscar/hexactra-agent';
import type { FilesContext } from '../context';
import type { UploadTarget } from '../ports';
import { runUpload, targetArgs, uploadGated, UPLOAD_TEXT } from '../upload';

const parameters = z.object({
  files: z.array(z.string().min(1).max(64)).min(1).max(10).describe('The handles of the stored files to upload (file_ and ten characters), 1 to 10'),
  target: z
    .object({
      selector: z.string().min(1).max(2000).nullable().describe('A CSS selector of the file field, or of the button or drop zone that takes the file'),
      mark: z.number().int().min(1).nullable().describe('The number of a mark on the latest page screenshot'),
      x: z.number().int().min(0).nullable().describe('With y: a point of the page screenshot, in CSS pixels'),
      y: z.number().int().min(0).nullable(),
    })
    .describe('Where the file goes. Give exactly one: selector, or mark, or x and y together. Set the others to null.'),
});

type Args = z.output<typeof parameters>;

/** The one target the arguments name. Null: none, or more than one. */
export function targetOf(t: Args['target']): UploadTarget | null {
  const point = t.x !== null && t.y !== null;
  if ([t.selector !== null, t.mark !== null, t.x !== null || t.y !== null].filter(Boolean).length !== 1) return null;
  if (t.selector !== null) return { selector: t.selector };
  if (t.mark !== null) return { mark: t.mark };
  return point ? { x: t.x!, y: t.y! } : null;
}

export const uploadFile = defineRunnerTool({
  name: 'upload_file',
  group: 'files',
  family: 'files',
  description:
    'Upload stored files to the page the browser is on, the way a person choosing them does: give their handles and the file field, or the button or drop zone that takes the file. The result says how many files the page holds and how they were put there. Many sites send a file the moment it is chosen; others need their upload or submit control pressed after.',
  parameters,
  commits: true,
  available: (ctx: FilesContext) => ctx.ext.files?.upload != null,
  gated: uploadGated<Args>('upload_file', (_ctx, { target }) => {
    const t = targetOf(target);
    return t ? { target: t, args: targetArgs(t) } : null;
  }),
  async execute(ctx: FilesContext, { files, target }, decision) {
    const started = Date.now();
    const t = targetOf(target);
    if (!t) {
      await ctx.record('action', 'upload_file', { count: files.length }, false, 'refused: not one target', started);
      return UPLOAD_TEXT.badTarget;
    }
    return runUpload(ctx, { tool: 'upload_file', files, target: t, decision, args: targetArgs(t), started });
  },
});
