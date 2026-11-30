// save_page_pdf (E57.14, #1148): what the browser shows, saved as a PDF in agent storage. The browser prints the page to a PDF and saves
// it as a download of this job; the tool then behaves like wait_for_download for that one file. The PDF is never returned to the model.
//
// A saved page is not a trace image: nothing in it is masked. It is a file the owner asked for, kept in agent storage only: never in the
// run's trace, its report, an export or a delivery. It never stands in for save_screenshot or the run report.
import { z } from 'zod';

import { defineRunnerTool } from '@marinoscar/hexactra-agent';
import { callPort, spanOutcome } from '../call';
import type { FilesContext } from '../context';
import { fileErrorText } from '../errors';
import { runWait } from '../wait';

const TOOL = 'save_page_pdf';

/** How long the browser may take to print a page, as the run page shows it. */
const PRINT_TIMEOUT_MS = 90_000;

const parameters = z.object({
  landscape: z.boolean().nullable(),
  background: z.boolean().nullable(),
});

export const savePagePdf = defineRunnerTool({
  name: TOOL,
  group: 'files',
  family: 'files',
  description:
    'Save the page the browser shows as a PDF file in agent storage, as "Print to PDF" does. Use it when the owner wants the page itself as a file (an invoice, a receipt, a confirmation). landscape: wide pages (null: upright). background: print background colours and pictures (null: yes). Nothing in the PDF is hidden: it holds everything the page shows, also personal details, and it is kept only in agent storage. It is not a screenshot and not the report of the job.',
  parameters,
  available: (ctx: FilesContext) => ctx.ext.files?.pageSave != null && ctx.ext.files.downloads != null,
  async execute(ctx: FilesContext, { landscape, background }) {
    const started = Date.now();
    const files = ctx.ext.files!;
    const port = files.pageSave!;
    const args = { landscape: landscape === true, background: background !== false };
    const out = await callPort(ctx, TOOL, (signal) => port.printPdf({ ...args, signal }), PRINT_TIMEOUT_MS);
    if (!out.ok) {
      if ('refused' in out) return out.refused;
      if ('stopped' in out) {
        await ctx.record('action', TOOL, args, false, 'Stopped by the owner while this was running.', started);
        return out.stopped;
      }
      spanOutcome(ctx, out.code.toLowerCase());
      const summary = out.code === 'NODE_OUTDATED' ? 'node_outdated: the machine that runs the browser needs an update (hexactra agent update)' : `failed (${out.code})`;
      await ctx.record('action', TOOL, args, false, summary, started);
      return fileErrorText(out.code);
    }
    return runWait(ctx, TOOL, files.downloads!, { timeoutMs: files.limits.waitDefaultSeconds * 1_000, only: out.value.downloadId }, args, started);
  },
});
