// Calling a file port under the run's rules (E57.12, #1146): Stop, Pause, the budgets and the lease first (`preflight`), the run page's
// activity while it waits, and the owner's Stop as the abort signal. Shared support of the tools, not a tool.
import { STOPPED_TEXT } from '@marinoscar/hexactra-agent';
import type { FilesContext } from './context';
import { fileErrorCode, type FileToolErrorCode } from './errors';

export type PortOutcome<T> = { ok: true; value: T } | { ok: false; code: FileToolErrorCode } | { ok: false; stopped: string } | { ok: false; refused: string };

/**
 * The span attributes the file tools add: closed, content-free names and values (an outcome word or code, a count, a size bucket). Never a
 * name, a handle, an address or a byte. The host keeps only the names it allows.
 */
export const FILE_SPAN_ATTRS = { outcome: 'hexactra.files.outcome', count: 'hexactra.files.count', sizeBucket: 'hexactra.files.size_bucket' } as const;

/** How long the run page says a store call may take. */
export const FILE_CALL_TIMEOUT_MS = 30_000;

export function spanOutcome(ctx: FilesContext, outcome: string, extra: { count?: number; sizeBucket?: string } = {}): void {
  ctx.ports.telemetry.toolAttributes({
    [FILE_SPAN_ATTRS.outcome]: outcome,
    ...(extra.count !== undefined ? { [FILE_SPAN_ATTRS.count]: extra.count } : {}),
    ...(extra.sizeBucket ? { [FILE_SPAN_ATTRS.sizeBucket]: extra.sizeBucket } : {}),
  });
}

/**
 * Runs `fn` with the owner's Stop as its signal. A refusal from `preflight` (Stop, Pause, a spent budget, a lost lease) means nothing is
 * called. Any error becomes a code: an error that is not a `FileToolError` is `UNAVAILABLE`, and its text is never read.
 */
export async function callPort<T>(ctx: FilesContext, tool: string, fn: (signal: AbortSignal) => Promise<T>, timeoutMs: number = FILE_CALL_TIMEOUT_MS): Promise<PortOutcome<T>> {
  const refused = await ctx.preflight();
  if (refused) return { ok: false, refused };
  await ctx.setActivity('acting', { action: { type: tool }, timeoutMs });
  try {
    return { ok: true, value: await fn(ctx.ports.control.abortSignal) };
  } catch (e) {
    if (ctx.ports.control.requested) {
      ctx.state.stop = 'cancel';
      return { ok: false, stopped: STOPPED_TEXT };
    }
    return { ok: false, code: fileErrorCode(e) };
  } finally {
    await ctx.setActivity('thinking');
  }
}

/** A file reference as a tool takes it: a handle (`file_` and ten hex digits) or the store's id. Null: neither, and the store is not asked. */
export function fileRef(raw: string): string | null {
  const t = raw.trim().toLowerCase();
  return /^file_[0-9a-f]{10}$/.test(t) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(t) ? t : null;
}

/** What a step keeps about a file: the handle and id, the name masked with the run's sensitive patterns, and the size. Never bytes. */
export function stepFile(ctx: FilesContext, file: { handle: string; id: string; name: string; size: number }): { handle: string; id: string; name: string; size: number } {
  return { handle: file.handle, id: file.id, name: maskedName(ctx, file.name), size: file.size };
}

/** A name for a step or a summary: cleaned as the model reads it, then masked (`PolicyPort.mask`). */
export function maskedName(ctx: FilesContext, name: string): string {
  const cleaned = name.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200) || '(no name)';
  return ctx.ports.policy.mask(cleaned);
}
