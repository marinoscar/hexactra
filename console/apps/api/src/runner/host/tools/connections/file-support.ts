// What the tools that bring a file from a connection into agent storage share (E57.19 `file_get`, E57.21 `mail_attachment_save` and an
// MCP tool's returned files): the run's allowance for those bytes, and how long one file may take. Shared support, not a tool.
import { FileToolError, isFileToolError, type FileView } from '@marinoscar/hexactra-files-agent';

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

/**
 * A stored file's bytes, to send through a connection (E57.21: a mail attachment, an MCP argument), through the files toolset's
 * `ConnectionFilesPort.open` (#1154). A file whose record is larger than `maxBytes` is refused with `FILE_TOO_LARGE` before a byte is
 * read; the bytes are counted again as they arrive. Throws a `FileToolError` only. The bytes stay in the host.
 */
export async function readStoredFile(ctx: HostContext, ref: string, maxBytes: number): Promise<{ file: FileView; bytes: Buffer }> {
  const open = ctx.ext.files?.connectionFiles?.open;
  if (!open) throw new FileToolError('FILES_OFF');
  const signal = ctx.ports.control.abortSignal;
  const { file, stream } = await open(ref);
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    if (file.size > maxBytes) throw new FileToolError('FILE_TOO_LARGE');
    for await (const chunk of stream) {
      if (signal.aborted) throw new FileToolError('ABORTED');
      bytes += (chunk as Buffer).length;
      if (bytes > maxBytes) throw new FileToolError('FILE_TOO_LARGE');
      chunks.push(chunk as Buffer);
    }
  } catch (e) {
    throw isFileToolError(e) ? e : new FileToolError('STORAGE_UNAVAILABLE');
  } finally {
    stream.destroy();
  }
  return { file, bytes: Buffer.concat(chunks, bytes) };
}

/** Whether this job can send a stored file through a connection. */
export const canSendStoredFiles = (ctx: HostContext): boolean => typeof ctx.ext.files?.connectionFiles?.open === 'function';
