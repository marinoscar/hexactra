// document_create (E57.31, #1325): a formatted Word document (`.docx`) written into agent storage from a structured model: a title block,
// headings, paragraphs with bold, italic and linked runs, bullet lists, tables, pictures, captions, dividers, page breaks, and a header and
// footer with page numbers. The host writes and stores it behind `DocumentPort`; this tool validates the model, calls the port under the
// run's rules and answers the stored file's line.
//
// It sends nothing anywhere: the file stays in the run's own agent storage, so it is not commit-class and passes no gate. Uploading it to a
// drive (`file_upload`) or attaching it to a message goes through the connection gate, as any stored file does. The step keeps the file's
// handle, id, masked name and size and the counts of what the document holds: never its text.
import { z } from 'zod';

import { defineRunnerTool, digest } from '@marinoscar/hexactra-agent';
import { callPort, fileRef, maskedName, spanOutcome, stepFile } from '../call';
import type { FilesContext } from '../context';
import { documentImages, documentProblem, documentSchema, documentStats, type DocumentModel } from '../document';
import { fileErrorText } from '../errors';
import { FILE_SENTENCES, formatBytes, formatFiles, sizeBucket } from '../results';

const TOOL = 'document_create';

/** How long the run page says writing a document may take (pictures are read from storage). */
const WRITE_TIMEOUT_MS = 60_000;

export const DOCUMENT_CREATED = 'Created a Word document in agent storage. To send or save it, pass its handle to file_upload or attach it to a message.';

const parameters = documentSchema satisfies z.ZodType;

export const documentCreate = defineRunnerTool({
  name: TOOL,
  group: 'files',
  family: 'files',
  description:
    'Create a formatted Word document (.docx) in agent storage: a title (with an optional picture beside it), then blocks in order: heading (level 1 to 3), paragraph (plain text, or runs with bold, italic and a link), bullets (numbered or not), table (a header row and rows), image (a PNG or JPEG file in agent storage, or a masked screenshot of a step of this job), caption, divider and page_break; an optional header and footer, with page numbers. Returns the new file\'s handle. It stays in agent storage until you upload or attach it. Never put a password, a code or a full card, account or Social Security number in it: it is refused.',
  parameters,
  available: (ctx: FilesContext) => ctx.ext.files?.documents != null,
  async execute(ctx: FilesContext, input) {
    const started = Date.now();
    const port = ctx.ext.files!.documents!;
    const stats = documentStats(input);
    const counts = { blocks: stats.blocks, headings: stats.headings, tables: stats.tables, images: stats.images, links: stats.links, characters: stats.characters };
    const failArgs = { name: maskedName(ctx, input.name), ...counts };
    const problem = documentProblem(input);
    if (problem) {
      spanOutcome(ctx, 'document_invalid');
      await ctx.record('action', TOOL, failArgs, false, `refused: ${problem.replace(/_/g, ' ')}`, started);
      return fileErrorText('DOCUMENT_INVALID');
    }
    // A picture's file is a handle (or the store's id), checked before the host is asked.
    for (const image of documentImages(input)) {
      if (image.file !== null && !fileRef(image.file)) {
        await ctx.record('action', TOOL, failArgs, false, 'refused: a picture is not a file handle', started);
        return FILE_SENTENCES.badHandle;
      }
    }
    const document: DocumentModel = {
      ...input,
      title_image: input.title_image ? { ...input.title_image, file: input.title_image.file === null ? null : fileRef(input.title_image.file) } : null,
      blocks: input.blocks.map((b) => (b.type === 'image' ? { ...b, file: b.file === null ? null : fileRef(b.file) } : b)),
    };
    const out = await callPort(ctx, TOOL, (signal) => port.create({ document, signal }), WRITE_TIMEOUT_MS);
    if (!out.ok) {
      if ('refused' in out) return out.refused;
      if ('stopped' in out) {
        await ctx.record('action', TOOL, failArgs, false, 'Stopped by the owner while this was running.', started);
        return out.stopped;
      }
      spanOutcome(ctx, out.code.toLowerCase());
      await ctx.record('action', TOOL, failArgs, false, `failed (${out.code})`, started);
      return fileErrorText(out.code);
    }
    const f = out.value;
    spanOutcome(ctx, 'ok', { count: 1, sizeBucket: sizeBucket(f.size) });
    await ctx.record('action', TOOL, { files: [stepFile(ctx, f)], ...counts }, true, `created the Word document "${maskedName(ctx, f.name)}" (${formatBytes(f.size)})`, started, undefined, {
      contentHash: digest(`${f.handle}:${f.size}`),
    });
    return `${DOCUMENT_CREATED}\n${formatFiles([f], ctx.ports.clock.now())}`;
  },
});
