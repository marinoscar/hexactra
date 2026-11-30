// save_dialog_accept (E57.14, #1148): answers the Save window of the run's browser, the operating system's own dialog. Two things open
// one: a browser that asks where to save each file (the download then waits behind it: `awaiting_save_dialog`), and a page that saves
// through the dialog itself. The tool takes no argument: the node builds the path, the model supplies none.
//
//  - a download's window: accepted as it stands; the tool then waits for the download like wait_for_download and stores it;
//  - a page's window: the page writes the file on the node; the tool waits until it is written and stores it. A page that is still writing
//    when the time is up is not lost: the next call stores it.
//
// It acts on the node's desktop, yet a run with allowed sites is offered it too: the node answers only a Save window of the run's own
// browser, and with none on screen it types nothing (`NO_SAVE_DIALOG`).
import { z } from 'zod';

import { defineRunnerTool, digest, STOPPED_TEXT } from '@marinoscar/hexactra-agent';
import { callPort, maskedName, spanOutcome, stepFile } from '../call';
import type { FilesContext } from '../context';
import { fileErrorCode, fileErrorText, type FileToolErrorCode } from '../errors';
import type { FileView, PageSavePort, SavedFileRef } from '../ports';
import { cleanName, DOWNLOADS_OPEN, fileLine, FILES_CLOSE, formatBytes, sizeBucket } from '../results';
import { jobTimeLeft, MIN_PULL_MS, pause, runWait } from '../wait';

const TOOL = 'save_dialog_accept';

/** How long the node may take to find the window and type into it, as the run page shows it. */
const ACCEPT_TIMEOUT_MS = 60_000;

/** After these codes the file is still on the node and a later round, or a later call, can store it. */
const STILL_PENDING: ReadonlySet<FileToolErrorCode> = new Set<FileToolErrorCode>(['SAVE_NOT_WRITTEN', 'TRANSFER_FAILED']);

const parameters = z.object({});

interface Collected {
  stored: FileView[];
  failed: { save: SavedFileRef; code: FileToolErrorCode }[];
  refused: string | null;
  stopped: boolean;
}

/** Brings the files of answered windows into storage: every round tries each one, until none is left or the time is up. Never throws. */
async function collect(ctx: FilesContext, port: PageSavePort): Promise<Collected> {
  const out: Collected = { stored: [], failed: [], refused: null, stopped: false };
  const limits = ctx.ext.files!.limits;
  const { control } = ctx.ports;
  const signal = control.abortSignal;
  const started = Date.now();
  // Never longer than this job may still work: a file not written by then is stored by the next call.
  const timeoutMs = Math.min(limits.waitDefaultSeconds * 1_000, Math.max(limits.pollMs, jobTimeLeft(ctx)));
  await ctx.setActivity('acting', { action: { type: TOOL }, timeoutMs });
  try {
    for (;;) {
      const refused = await ctx.preflight();
      if (refused) {
        out.refused = refused;
        return out;
      }
      for (const save of [...port.pending()]) {
        try {
          out.stored.push(await port.pullSaved({ save, signal, timeoutMs: Math.max(MIN_PULL_MS, jobTimeLeft(ctx)) }));
        } catch (e) {
          if (control.requested) {
            out.stopped = true;
            return out;
          }
          const code = fileErrorCode(e);
          if (!STILL_PENDING.has(code)) out.failed.push({ save, code });
        }
        if (control.requested) {
          out.stopped = true;
          return out;
        }
        if (control.pauseRequested) {
          ctx.state.stop ??= 'owner_pause';
          return out;
        }
      }
      if (port.pending().length === 0) return out;
      const elapsed = Date.now() - started;
      if (elapsed >= timeoutMs) return out;
      await pause(Math.min(limits.pollMs, Math.max(1, timeoutMs - elapsed)), signal);
      if (control.requested) {
        out.stopped = true;
        return out;
      }
    }
  } finally {
    await ctx.setActivity('thinking');
  }
}

export const saveDialogAccept = defineRunnerTool({
  name: TOOL,
  group: 'files',
  family: 'files',
  description:
    "Answer the browser's own Save window (the operating system's \"Save as\" dialog) and store the file in agent storage. Use it when wait_for_download says a download waits behind the browser's Save window, or after you pressed a page's save or export control and the page waits for the Save window to be answered. It takes no path and no name: the file is saved where this job's files are kept. With no Save window open it does nothing and says so.",
  parameters,
  available: (ctx: FilesContext) => ctx.ext.files?.pageSave != null && ctx.ext.files.downloads != null,
  async execute(ctx: FilesContext) {
    const started = Date.now();
    const files = ctx.ext.files!;
    const port = files.pageSave!;
    const out = await callPort(ctx, TOOL, (signal) => port.acceptDialog({ signal }), ACCEPT_TIMEOUT_MS);
    if (!out.ok) {
      if ('refused' in out) return out.refused;
      if ('stopped' in out) {
        await ctx.record('action', TOOL, {}, false, 'Stopped by the owner while this was running; whether the Save window was answered is not known.', started);
        return out.stopped;
      }
      // No window now, but a page answered earlier may have finished writing its file: that is what this call is for.
      if (out.code !== 'NO_SAVE_DIALOG' || port.pending().length === 0) {
        spanOutcome(ctx, out.code.toLowerCase());
        const summary = out.code === 'NODE_OUTDATED' ? 'node_outdated: the machine that runs the browser needs an update (hexactra agent update)' : `failed (${out.code})`;
        await ctx.record('action', TOOL, {}, false, summary, started);
        return fileErrorText(out.code);
      }
    } else if (out.value.kind === 'download') {
      // The download behind the window goes on: wait for it and store it, as wait_for_download does.
      return runWait(ctx, TOOL, files.downloads!, { timeoutMs: files.limits.waitDefaultSeconds * 1_000 }, { window: 'download' }, started);
    }

    const r = await collect(ctx, port);
    const waiting = [...port.pending()];
    const something = r.stored.length + r.failed.length > 0;
    if (r.refused && !something) return r.refused;
    if (r.stopped) ctx.state.stop = 'cancel';

    const now = ctx.ports.clock.now();
    const lines = [
      ...r.stored.map((f) => `- Stored: ${fileLine(f, now)}`),
      ...r.failed.map((f) => `- Not stored: "${cleanName(f.save.name)}" — ${fileErrorText(f.code)}`),
      ...waiting.map((s) => `- Still being written by the page: "${cleanName(s.name)}"`),
    ];
    const text = [DOWNLOADS_OPEN, ...lines, FILES_CLOSE, ...(waiting.length ? [fileErrorText('SAVE_NOT_WRITTEN')] : [])].join('\n');
    const bytes = r.stored.reduce((sum, f) => sum + f.size, 0);
    const parts: string[] = [];
    if (r.stored.length) parts.push(`stored ${r.stored.length} ${r.stored.length === 1 ? 'file' : 'files'} (${formatBytes(bytes)}): ${r.stored.map((f) => `"${maskedName(ctx, f.name)}"`).join(', ')}`);
    if (r.failed.length) parts.push(`${r.failed.length} not stored (${[...new Set(r.failed.map((f) => f.code))].join(', ')})`);
    if (waiting.length) parts.push(`${waiting.length} still being written by the page`);
    const outdated = r.failed.some((f) => f.code === 'NODE_OUTDATED');
    const summary = `${outdated ? 'node_outdated: the machine that runs the browser needs an update (hexactra agent update); ' : ''}answered the Save window; ${parts.join('; ')}${r.stopped ? '; stopped by the owner' : ''}`;
    const args: Record<string, unknown> = {
      window: 'page',
      ...(r.stored.length ? { files: r.stored.map((f) => stepFile(ctx, f)) } : {}),
      ...(r.failed.length ? { not_stored: r.failed.map((f) => ({ name: maskedName(ctx, f.save.name), outcome: f.code })) } : {}),
    };
    spanOutcome(ctx, r.stored.length ? 'stored' : r.failed.length ? r.failed[0]!.code.toLowerCase() : r.stopped ? 'stopped' : 'save_not_written', {
      count: r.stored.length,
      ...(r.stored.length ? { sizeBucket: sizeBucket(Math.max(...r.stored.map((f) => f.size))) } : {}),
    });
    const contentHash = digest(JSON.stringify([r.stored.map((f) => f.handle), r.failed.map((f) => [f.save.saveId, f.code]), waiting.map((s) => s.saveId)]));
    // A window answered and a file still being written is not a failure; a file that was lost is.
    await ctx.record('action', TOOL, args, r.failed.length === 0 || r.stored.length > 0, summary, started, undefined, { contentHash });
    return r.stopped ? `${text}\n${STOPPED_TEXT}` : text;
  },
});
