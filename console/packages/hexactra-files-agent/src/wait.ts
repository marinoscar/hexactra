// Waiting for the run's downloads and bringing the finished ones into agent storage (E57.12, #1146). Shared by `wait_for_download` and
// `download_url`: support, not a tool. One loop: ask the browser, pull what is complete, report what ended without a file, and wait one
// poll interval, until something finished, nothing is downloading, or the time is up. Stop, Pause, a spent budget and a lost lease are
// checked before every round (`preflight`), and the owner's Stop cuts the wait itself.
import { digest, STOPPED_TEXT } from '@marinoscar/hexactra-agent';
import { maskedName, spanOutcome, stepFile } from './call';
import type { FilesContext } from './context';
import { fileErrorCode, fileErrorText, type FileToolErrorCode } from './errors';
import type { DownloadPort, DownloadView, FileView } from './ports';
import { cleanName, DOWNLOADS_OPEN, downloadOutcomeText, duplicateText, FILE_SENTENCES, fileLine, FILES_CLOSE, formatBytes, progressText, sizeBucket } from './results';

/** After these codes a later pull of the same download can work, so the download is left on the node; after any other it is let go. */
const KEEP_ON_NODE: ReadonlySet<FileToolErrorCode> = new Set<FileToolErrorCode>(['TRANSFER_FAILED', 'STORAGE_UNAVAILABLE', 'QUOTA_EXCEEDED', 'UNAVAILABLE', 'ABORTED', 'NODE_OUTDATED']);

export interface WaitOptions {
  timeoutMs: number;
  /** Only this download (the one `download_url` started). Absent: every download of the run's session. */
  only?: number;
}

export interface WaitResult {
  /** The files now in agent storage. */
  stored: FileView[];
  /** Downloads that ended without a file. */
  failed: DownloadView[];
  /** Complete downloads that could not be brought into storage, with the code. */
  notStored: { view: DownloadView; code: FileToolErrorCode }[];
  running: DownloadView[];
  /** Downloads behind the browser's Save window (attended mode). */
  waitingDialog: DownloadView[];
  /** The poll itself failed. */
  error: FileToolErrorCode | null;
  /** `preflight` refused (Stop, Pause, a budget, the lease): the text the model reads. */
  refused: string | null;
  /** The owner's Stop cut the wait. */
  stopped: boolean;
  /** Downloads the browser could not give to this job with certainty since the job's previous wait (E57.23, #1157). Not kept anywhere. */
  unmatched: number;
}

const settled = (r: WaitResult): boolean => r.stored.length + r.failed.length + r.notStored.length + r.waitingDialog.length + r.unmatched > 0;

/** What each port had told about unmatched downloads when a wait last reported them: a wait reports only what is new. */
const unmatchedTold = new WeakMap<DownloadPort, number>();

/** Waits `ms`, or less when the signal fires. Never rejects. */
export function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/** The least a copy is given, whatever is left of the job: a small file always fits. */
export const MIN_PULL_MS = 30_000;

/**
 * How long this job may still work before it hands the run on (`hopAfterMs`): a wait or a copy never outlives the job that started it.
 * A copy cut off by it reads as `TRANSFER_FAILED`: the file is still on the node, and the next wait (in the next job) picks it up.
 */
export function jobTimeLeft(ctx: FilesContext): number {
  return Math.max(0, ctx.startedAt + ctx.hopAfterMs - ctx.ports.clock.now());
}

/** One complete download into storage. `TRANSFER_FAILED` is tried once more: the file is still on the node (decision record §5). */
async function pull(ctx: FilesContext, port: DownloadPort, view: DownloadView, signal: AbortSignal): Promise<FileView> {
  const timeoutMs = () => Math.max(MIN_PULL_MS, jobTimeLeft(ctx));
  try {
    return await port.pull({ download: view, signal, timeoutMs: timeoutMs() });
  } catch (e) {
    if (fileErrorCode(e) !== 'TRANSFER_FAILED' || signal.aborted) throw e;
    return port.pull({ download: view, signal, timeoutMs: timeoutMs() });
  }
}

/** The loop. Never throws: every way it ends is a field of the result. */
export async function waitForDownloads(ctx: FilesContext, tool: string, port: DownloadPort, options: WaitOptions): Promise<WaitResult> {
  const out: WaitResult = { stored: [], failed: [], notStored: [], running: [], waitingDialog: [], error: null, refused: null, stopped: false, unmatched: 0 };
  const limits = ctx.ext.files!.limits;
  const { control } = ctx.ports;
  const signal = control.abortSignal;
  const started = Date.now();
  // Never longer than this job may still work: the model is told what is still running and waits again in the next job.
  const timeoutMs = Math.min(options.timeoutMs, Math.max(limits.pollMs, jobTimeLeft(ctx)));
  let seen = false;
  await ctx.setActivity('acting', { action: { type: tool }, timeoutMs });
  try {
    for (;;) {
      const refused = await ctx.preflight();
      if (refused) {
        out.refused = refused;
        return out;
      }
      let views: DownloadView[];
      try {
        views = await port.poll({ signal });
      } catch (e) {
        if (control.requested) out.stopped = true;
        else out.error = fileErrorCode(e);
        return out;
      }
      // A download the browser could not give to anyone with certainty may have been this job's: say so at once rather than wait on.
      // `download_url` (`only`) waits for a download the browser started for this job by id, which is always matched.
      if (options.only === undefined && port.unmatched) {
        const now = port.unmatched();
        const told = unmatchedTold.get(port) ?? 0;
        if (now > told) {
          out.unmatched += now - told;
          unmatchedTold.set(port, now);
        }
      }
      if (options.only !== undefined) views = views.filter((v) => v.downloadId === options.only);
      seen ||= views.length > 0;
      out.running = views.filter((v) => v.state === 'in_progress');
      out.waitingDialog = views.filter((v) => v.state === 'awaiting_save_dialog');
      for (const view of views) {
        if (view.state === 'in_progress' || view.state === 'awaiting_save_dialog') continue;
        if (view.state !== 'complete') {
          out.failed.push(view);
          await port.release({ downloadId: view.downloadId });
          continue;
        }
        try {
          out.stored.push(await pull(ctx, port, view, signal));
        } catch (e) {
          if (control.requested) {
            out.stopped = true;
            return out;
          }
          const code = fileErrorCode(e);
          out.notStored.push({ view, code });
          if (!KEEP_ON_NODE.has(code)) await port.release({ downloadId: view.downloadId });
        }
        // Stop pressed while a file was copied: what is stored stays stored, and nothing more is pulled.
        if (control.requested) {
          out.stopped = true;
          return out;
        }
        // Pause pressed meanwhile: the copy that was under way finished (an action already sent is never cut off by a Pause), the files
        // not yet copied stay on the node for the wait after Resume, and the run pauses after this call.
        if (control.pauseRequested) {
          ctx.state.stop ??= 'owner_pause';
          return out;
        }
      }
      // Only an unmatched download, and this job's own still running: wait on for those.
      if (settled(out) && !(out.unmatched > 0 && out.running.length > 0 && out.stored.length + out.failed.length + out.notStored.length + out.waitingDialog.length === 0)) return out;
      const elapsed = Date.now() - started;
      if (!seen && elapsed >= Math.min(limits.nothingGraceMs, timeoutMs)) return out;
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

/** What a wait came to, for the model, the step and the span. */
export interface WaitReport {
  /** The text the model reads. */
  text: string;
  /** The step's summary: counts, sizes and masked names. */
  summary: string;
  ok: boolean;
  /** What the step's arguments gain: `files` (the stored ones, as the run page reads them) and `not_stored`. */
  args: Record<string, unknown>;
  /** A digest of the downloads' state, for the stall detector: a wait that sees new bytes or a new file is progress. */
  contentHash: string;
}

const named = (view: DownloadView): string => (view.name ? `"${cleanName(view.name)}"` : 'a file not named yet');

/** A file this run stored, as the run remembers it to spot a second download of the same bytes (E58.13): never shown to the model. */
interface SeenFile {
  /** The first 32 hex digits of the file's SHA-256. */
  h: string;
  handle: string;
  /** The step that stored it. */
  step: number;
}

/** The most stored files a run remembers. */
const SEEN_MAX = 100;

const seenOf = (ctx: FilesContext): SeenFile[] => {
  const m = ctx.memory as { filesSeen?: SeenFile[] };
  return Array.isArray(m.filesSeen) ? m.filesSeen : [];
};

const hashKey = (sha: string | null | undefined): string | null => (typeof sha === 'string' && /^[0-9a-f]{32,}$/i.test(sha) ? sha.slice(0, 32).toLowerCase() : null);

/** The digest key of each newly stored file (the store's `contentDigest`); a failure is no key, never an error. */
export async function digestsOf(ctx: FilesContext, stored: readonly FileView[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const store = ctx.ext.files?.store;
  if (!store?.contentDigest) return out;
  for (const f of stored) {
    try {
      const h = hashKey(await store.contentDigest(f.handle));
      if (h) out.set(f.handle, h);
    } catch {
      // Not known: no comparison.
    }
  }
  return out;
}

/** The earlier file of this run each newly stored one duplicates (same bytes): handle → the earlier handle and the step that stored it. */
export function duplicatesOf(ctx: FilesContext, stored: readonly FileView[], digests: ReadonlyMap<string, string>): Map<string, { handle: string; step: number | null }> {
  const out = new Map<string, { handle: string; step: number | null }>();
  const seen = seenOf(ctx);
  const thisWait = new Map<string, string>();
  for (const f of stored) {
    const h = digests.get(f.handle);
    if (!h) continue;
    const before = seen.find((s) => s.h === h && s.handle !== f.handle);
    if (before) out.set(f.handle, { handle: before.handle, step: before.step });
    else if (thisWait.has(h)) out.set(f.handle, { handle: thisWait.get(h)!, step: null });
    if (!thisWait.has(h)) thisWait.set(h, f.handle);
  }
  return out;
}

/** Remembers the files a step stored (the run's memory, saved with it): the next wait can say when a download repeats one. */
export function rememberStored(ctx: FilesContext, stored: readonly FileView[], digests: ReadonlyMap<string, string>, step: number): void {
  const add = stored.flatMap((f) => {
    const h = digests.get(f.handle);
    return h ? [{ h, handle: f.handle, step }] : [];
  });
  if (add.length === 0) return;
  (ctx.memory as { filesSeen?: SeenFile[] }).filesSeen = [...seenOf(ctx), ...add].slice(-SEEN_MAX);
}

/** Turns a wait's result into the text, the step and the span attributes. Call it once per tool call. */
export function reportWait(ctx: FilesContext, r: WaitResult, duplicates: ReadonlyMap<string, { handle: string; step: number | null }> = new Map()): WaitReport {
  const now = ctx.ports.clock.now();
  const lines: string[] = [];
  for (const f of r.stored) lines.push(`- Stored: ${fileLine(f, now)}`);
  for (const n of r.notStored) lines.push(`- Not stored: ${named(n.view)} — ${fileErrorText(n.code)}`);
  for (const v of r.failed) lines.push(`- Not stored: ${named(v)} — ${downloadOutcomeText(v)}.`);
  for (const v of r.waitingDialog) lines.push(`- Waiting: ${named(v)} — behind the browser's Save window`);
  for (const v of r.running) lines.push(`- Still downloading: ${named(v)} — ${progressText(v)}`);

  const contentHash = digest(JSON.stringify([r.stored.map((f) => f.handle), [...r.running, ...r.waitingDialog, ...r.failed].map((v) => [v.downloadId, v.state, v.bytesReceived]), r.notStored.map((n) => [n.view.downloadId, n.code])]));
  const bytes = r.stored.reduce((sum, f) => sum + f.size, 0);
  const args: Record<string, unknown> = {
    ...(r.stored.length ? { files: r.stored.map((f) => stepFile(ctx, f)) } : {}),
    ...(r.notStored.length + r.failed.length ? { not_stored: [...r.notStored.map((n) => ({ name: maskedName(ctx, n.view.name), outcome: n.code })), ...r.failed.map((v) => ({ name: maskedName(ctx, v.name), outcome: v.reason ? `${v.state}:${v.reason}` : v.state }))] } : {}),
  };

  if (r.error) {
    spanOutcome(ctx, r.error.toLowerCase());
    // An old node (E57 design rule "version skew is typed"): a step the owner can act on.
    const summary = r.error === 'NODE_OUTDATED' ? 'node_outdated: the machine that runs the browser needs an update (hexactra agent update)' : `failed (${r.error})`;
    return { text: fileErrorText(r.error), summary, ok: false, args, contentHash };
  }
  if (r.unmatched > 0) args.unmatched = r.unmatched;
  if (lines.length === 0 && r.unmatched > 0) {
    spanOutcome(ctx, 'unmatched', { count: 0 });
    return { text: FILE_SENTENCES.unmatched, summary: `${r.unmatched === 1 ? 'a download' : `${r.unmatched} downloads`} could not be matched to this job (not kept)`, ok: true, args, contentHash };
  }
  if (lines.length === 0) {
    spanOutcome(ctx, 'none', { count: 0 });
    return { text: FILE_SENTENCES.noDownload, summary: 'no download of this job is running', ok: true, args, contentHash };
  }

  const tail: string[] = [];
  for (const [handle, dup] of duplicates) tail.push(duplicateText(handle, dup.handle, dup.step));
  if (r.unmatched > 0) tail.push(FILE_SENTENCES.unmatched);
  if (r.waitingDialog.length) tail.push(FILE_SENTENCES.saveDialog);
  if (r.running.length) tail.push(FILE_SENTENCES.waitAgain);
  const text = [DOWNLOADS_OPEN, ...lines, FILES_CLOSE, ...tail].join('\n');

  const parts: string[] = [];
  if (r.stored.length) parts.push(`stored ${r.stored.length} ${r.stored.length === 1 ? 'file' : 'files'} (${formatBytes(bytes)}): ${r.stored.map((f) => `"${maskedName(ctx, f.name)}"`).join(', ')}`);
  if (r.notStored.length) parts.push(`${r.notStored.length} not stored (${[...new Set(r.notStored.map((n) => n.code))].join(', ')})`);
  if (r.failed.length) parts.push(`${r.failed.length} did not finish (${[...new Set(r.failed.map((v) => v.state))].join(', ')})`);
  if (r.waitingDialog.length) parts.push(`${r.waitingDialog.length} behind the Save window`);
  if (r.running.length) parts.push(`${r.running.length} still downloading`);
  if (r.unmatched) parts.push(`${r.unmatched} could not be matched to this job`);
  if (duplicates.size) parts.push(`${duplicates.size} the same as a file already downloaded in this run`);
  const outdated = r.notStored.some((n) => n.code === 'NODE_OUTDATED');
  const summary = `${outdated ? 'node_outdated: the machine that runs the browser needs an update (hexactra agent update); ' : ''}${parts.join('; ')}`;

  const outcome = r.stored.length ? 'stored' : r.notStored.length ? r.notStored[0]!.code.toLowerCase() : r.failed.length ? r.failed[0]!.state : r.waitingDialog.length ? 'awaiting_save_dialog' : 'running';
  spanOutcome(ctx, outcome, { count: r.stored.length, ...(r.stored.length ? { sizeBucket: sizeBucket(Math.max(...r.stored.map((f) => f.size))) } : {}) });
  // A wait that stored nothing and found only failures is a failed step; one with a file, or with a download still going, is not.
  const ok = r.stored.length > 0 || (r.notStored.length === 0 && r.failed.length === 0);
  return { text, summary, ok, args, contentHash };
}

/** The whole of a wait as a tool runs it: the loop, then the step and the text. `argsBase` is the tool's own (masked) arguments. */
export async function runWait(ctx: FilesContext, tool: string, port: DownloadPort, options: WaitOptions, argsBase: Record<string, unknown>, started: number): Promise<string> {
  const r = await waitForDownloads(ctx, tool, port, options);
  const something = settled(r);
  // Stop, Pause, a budget or the lease before anything was found: nothing happened, so nothing is recorded (as for any call chosen before Stop).
  if (r.refused && !something) return r.refused;
  if (r.stopped) ctx.state.stop = 'cancel';
  if (r.stopped && !something) {
    spanOutcome(ctx, 'stopped');
    return STOPPED_TEXT;
  }
  const digests = await digestsOf(ctx, r.stored);
  const duplicates = duplicatesOf(ctx, r.stored, digests);
  const report = reportWait(ctx, r, duplicates);
  if (duplicates.size) report.args.duplicates = [...duplicates.keys()];
  await ctx.record('action', tool, { ...argsBase, ...report.args }, report.ok, r.stopped ? `${report.summary}; stopped by the owner` : report.summary, started, undefined, { contentHash: report.contentHash });
  rememberStored(ctx, r.stored, digests, ctx.state.seq);
  return r.stopped ? `${report.text}\n${STOPPED_TEXT}` : report.text;
}
