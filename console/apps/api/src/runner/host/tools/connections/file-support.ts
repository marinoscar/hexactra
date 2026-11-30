// What the tools that bring a file from a connection into agent storage share (E57.19 `file_get`, E57.21 `mail_attachment_save` and an
// MCP tool's returned files): the run's allowance for those bytes, and how long one file may take. Shared support, not a tool.
import type { HostContext } from '../../context';
import { DEFAULT_CONNECTION_FILE_BYTES } from '../../connections/memory';

/** The longest one file is given (never more than the job has left). */
export const FILE_GET_MAX_MS = 10 * 60_000;

/** What the run may still bring from its connections into agent storage, in bytes. */
export function connectionFileBytesLeft(ctx: HostContext): number {
  const cap = ctx.ext.connections.limits.connectionFileBytes ?? DEFAULT_CONNECTION_FILE_BYTES;
  return Math.max(0, cap - (ctx.memory.connections?.fileBytes ?? 0));
}

/** Counts a stored file against the run's allowance. */
export function countConnectionFileBytes(ctx: HostContext, bytes: number): void {
  const memory = (ctx.memory.connections ??= {});
  memory.fileBytes = (memory.fileBytes ?? 0) + Math.max(0, bytes);
}
