// E58.23: what a run created in an account, and what it read of a sheet in this turn of work. Shared by the documents tools (docs.ts),
// the stored upload (stored-upload.ts) and the commit path (commit.ts), so none of them imports the other.
import type { HostContext } from '../../context';
import type { CreatedFile } from '../../connections/memory';

/** Remembers a file this run created (uploaded or made) in an account: `file_trash` may move only these to the trash. */
export function noteCreated(ctx: HostContext, f: CreatedFile): void {
  const mem = (ctx.memory.connections ??= {});
  mem.created = [...(mem.created ?? []).filter((c) => !(c.connectionId === f.connectionId && c.id === f.id)), f].slice(-50);
}

/** The file this run created that `ref` names (its id, or a link that holds the id), on that account; null otherwise. */
export function createdFile(ctx: HostContext, connectionId: string, ref: string): CreatedFile | null {
  const v = ref.trim();
  if (!v) return null;
  const mine = (ctx.memory.connections?.created ?? []).filter((c) => c.connectionId === connectionId);
  return mine.find((c) => c.id === v) ?? mine.find((c) => c.id.length >= 10 && (v.includes(`/${c.id}`) || v.includes(`id=${c.id}`) || v.endsWith(c.id))) ?? null;
}

/** Forgets a file once it went to the trash. */
export function forgetCreated(ctx: HostContext, connectionId: string, id: string): void {
  const mem = ctx.memory.connections;
  if (mem?.created) mem.created = mem.created.filter((c) => !(c.connectionId === connectionId && c.id === id));
}

/**
 * The sheet reads of this turn of work (E58.23): the same read again, with nothing written through an account since, answers a note
 * instead of the cells (the earlier result is still in the model's conversation). Kept beside the job's state, never in the run's memory.
 */
const sheetReads = new WeakMap<object, { chunk: number; reads: Map<string, number> }>();

export function sheetReadsOf(ctx: HostContext): Map<string, number> {
  const chunk = ctx.memory.chunks ?? 0;
  let seen = sheetReads.get(ctx.state);
  if (!seen || seen.chunk !== chunk) sheetReads.set(ctx.state, (seen = { chunk, reads: new Map() }));
  return seen.reads;
}

/** A write through an account may have changed a sheet: every read counts as new again. */
export function forgetSheetReads(ctx: HostContext): void {
  sheetReads.delete(ctx.state);
}

export const SHEET_READ_SENTENCES = {
  headerOnly: 'The sheet has only its header row: no data rows yet.',
  readAlready: (step: number) =>
    `You already read these cells at step ${step}, in this same turn of work, and nothing was written to an account since: they are in that earlier result. Take the values from there; do not read them again.`,
} as const;
