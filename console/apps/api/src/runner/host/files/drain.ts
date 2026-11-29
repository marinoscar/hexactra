// The downloads of a run at its end (E57.12, #1146). A run that downloaded a file and finished without `wait_for_download` still has its
// file: when the run ends, the session's COMPLETE downloads are brought into agent storage, within a bounded time. A download still running
// is cancelled, and both are recorded as steps of the trace, so the run page shows what was kept and what was not.
//
// Not an agent tool: it runs after the loop, once, on the footing of the run recording and a trace screenshot. It changes nothing on a page,
// is never offered to the model and takes no budget. It runs only for a run whose snapshot has the file tools, never after the owner's Stop
// (`cancelled`: Stop means nothing more is done; the node deletes what is left when the session ends), and it never changes how a run
// ends: every failure is caught and logged.
import { fileErrorCode, formatBytes, progressText, type DownloadView, type FileToolErrorCode, type FileView } from '@marinoscar/hexactra-files-agent';

import { maskSensitive } from '../../../tasks/mask';
import type { FabricSession } from '../../fabric-session';
import type { HostDeps } from '../deps';
import { fileOwnerOf, readSnapshotFiles } from '../files-availability';
import { FabricDownloads, type DownloadSession } from './download-port';

/** How long the end of a run may spend on its downloads, in all. */
export const DRAIN_BUDGET_MS = 60_000;
/** The step kind of what the run's end did with its downloads: not an action, so it takes a `seq` and never the step count. */
export const FILES_STEP_KIND = 'files';

export interface DrainResult {
  stored: FileView[];
  notStored: { view: DownloadView; code: FileToolErrorCode }[];
  cancelled: DownloadView[];
}

const masked = (name: string): string => maskSensitive(name.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200) || '(no name)').text;
const quoted = (names: string[]): string => names.map((n) => `"${masked(n)}"`).join(', ');

/** The steps a drain leaves, in order: what was stored, what could not be, what was cancelled. Names are masked; no bytes, no path. */
export function drainSteps(r: DrainResult): { action: string; ok: boolean; summary: string; args: Record<string, unknown> }[] {
  const out: { action: string; ok: boolean; summary: string; args: Record<string, unknown> }[] = [];
  if (r.stored.length) {
    const bytes = r.stored.reduce((sum, f) => sum + f.size, 0);
    out.push({
      action: 'downloads_stored',
      ok: true,
      summary: `stored ${r.stored.length} ${r.stored.length === 1 ? 'file' : 'files'} the run downloaded and did not wait for (${formatBytes(bytes)}): ${quoted(r.stored.map((f) => f.name))}`,
      // The shape the run page reads a run's files from (#1138).
      args: { files: r.stored.map((f) => ({ handle: f.handle, id: f.id, name: masked(f.name), size: f.size })) },
    });
  }
  if (r.notStored.length) {
    out.push({
      action: 'downloads_not_stored',
      ok: false,
      summary: `${r.notStored.length} finished ${r.notStored.length === 1 ? 'download was' : 'downloads were'} not stored when the run ended (${[...new Set(r.notStored.map((n) => n.code))].join(', ')}): ${quoted(r.notStored.map((n) => n.view.name))}`,
      args: { not_stored: r.notStored.map((n) => ({ name: masked(n.view.name), outcome: n.code })) },
    });
  }
  if (r.cancelled.length) {
    out.push({
      action: 'downloads_cancelled',
      ok: false,
      summary: `cancelled ${r.cancelled.length} ${r.cancelled.length === 1 ? 'download' : 'downloads'} still running when the run ended: ${r.cancelled.map((v) => `"${masked(v.name)}" (${progressText(v)})`).join(', ')}`,
      args: { not_stored: r.cancelled.map((v) => ({ name: masked(v.name), outcome: 'cancelled_at_run_end' })) },
    });
  }
  return out;
}

/** Brings the complete downloads in and cancels the running ones. Never throws. `now` is the clock the budget is measured on. */
export async function drainDownloads(port: Pick<FabricDownloads, 'poll' | 'pull' | 'cancel' | 'release'>, budgetMs: number = DRAIN_BUDGET_MS, now: () => number = Date.now): Promise<DrainResult> {
  const out: DrainResult = { stored: [], notStored: [], cancelled: [] };
  const deadline = now() + budgetMs;
  let views: DownloadView[];
  try {
    views = await port.poll({});
  } catch {
    // The browser is gone, or the node is too old to know downloads: there is nothing to keep.
    return out;
  }
  for (const view of views) {
    if (view.state === 'in_progress' || view.state === 'awaiting_save_dialog') {
      await port.cancel({ downloadId: view.downloadId });
      out.cancelled.push(view);
      continue;
    }
    if (view.state !== 'complete') {
      await port.release({ downloadId: view.downloadId });
      continue;
    }
    const left = deadline - now();
    if (left <= 0) {
      // Out of time: the file stays on the node until the session ends, and is recorded as not kept.
      out.notStored.push({ view, code: 'TRANSFER_FAILED' });
      continue;
    }
    try {
      out.stored.push(await port.pull({ download: view, timeoutMs: left }));
    } catch (e) {
      out.notStored.push({ view, code: fileErrorCode(e) });
    }
  }
  return out;
}

/**
 * The run-end hook (`finishRun` calls it before the session ends). Reads the run's own snapshot: a run without the file tools returns at
 * once, without a call to the fabric. Never throws.
 */
export async function drainRunDownloads(d: Pick<HostDeps, 'prisma' | 'agentFiles' | 'fabric' | 'log'>, a: { userId: string; runId: string; sessionId: string | null; session: FabricSession; to: 'succeeded' | 'failed' | 'cancelled' }): Promise<void> {
  if (!d.agentFiles || !a.sessionId || a.to === 'cancelled') return;
  const sessionId = a.sessionId;
  try {
    const run = await d.prisma.forUser({ userId: a.userId }).run.findFirst({ where: { id: a.runId }, select: { policySnapshot: true, conversationId: true, trigger: true, context: true } });
    if (!run || !readSnapshotFiles(run.policySnapshot as never)) return;
    const session: DownloadSession = { hasSession: () => true, act: (action, timeoutMs, opts) => a.session.act(sessionId, action, timeoutMs, opts) };
    const port = new FabricDownloads({ session, fabric: d.fabric, files: d.agentFiles, owner: fileOwnerOf({ userId: a.userId, trigger: run.trigger, context: run.context }), runId: a.runId, chatId: run.conversationId ?? null, log: d.log });
    const steps = drainSteps(await drainDownloads(port));
    if (steps.length === 0) return;
    const last = await d.prisma.runStep.aggregate({ where: { runId: a.runId }, _max: { seq: true } });
    let seq = last._max.seq ?? 0;
    for (const step of steps) {
      seq += 1;
      await d.prisma.runStep.create({ data: { runId: a.runId, seq, kind: FILES_STEP_KIND, action: step.action, args: step.args as never, ok: step.ok, summary: step.summary.slice(0, 1_900), durationMs: 0 } });
    }
  } catch (e) {
    d.log.warn(`run ${a.runId}: the run's downloads could not be settled at its end: ${e instanceof Error ? e.name : 'error'}`);
  }
}
