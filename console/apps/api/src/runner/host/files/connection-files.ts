// `ConnectionFilesPort` over the agent file store (E57.19, #1153): a file that comes out of one of the owner's connections (a drive
// file, and with #1155 a mail attachment and a file an added tool returned) is streamed into agent storage for the run's owner.
// Never a Buffer: the stream goes through the caller's byte allowance into `AgentFilesService.write`, which hashes, sniffs and stores
// it as it arrives. Every failure is a closed code; the text of what the connection or the store threw is never read.
import { Transform, pipeline, type Readable, type TransformCallback } from 'node:stream';

import { FileToolError, isFileToolError, type ConnectionFilesPort, type FileToolErrorCode } from '@marinoscar/hexactra-files-agent';

import { isAgentFileError } from '../../../agent-files/agent-files.errors';
import type { FileOwner } from '../../../agent-files/agent-files.service';
import { connectionFileCode } from '../../../connections/files/connection-file-port';
import { fileView, storeErrorCode, type FileStore } from './store-port';

/** Passes at most `maxBytes`; one byte more fails with `CONNECTION_FILE_CAP` (the run's allowance, not the store's cap). */
class Allowance extends Transform {
  private bytes = 0;
  constructor(private readonly maxBytes: number) {
    super();
  }
  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    this.bytes += chunk.length;
    if (this.bytes > this.maxBytes) return cb(new FileToolError('CONNECTION_FILE_CAP'));
    cb(null, chunk);
  }
}

/** The code of a source stream that failed while it was being stored: the connection file port's closed code, as a file tool code. */
export function sourceErrorCode(e: unknown): FileToolErrorCode {
  if (isFileToolError(e)) return e.code;
  const code = connectionFileCode(e);
  return code === 'TOO_LARGE' ? 'SOURCE_TOO_LARGE' : code === 'ABORTED' ? 'ABORTED' : 'SOURCE_INTERRUPTED';
}

/** Reads `stream` whole, failing with `FILE_TOO_LARGE` the moment it passes `maxBytes` (the store's row can be larger than it said). */
async function collect(stream: Readable, maxBytes: number, signal?: AbortSignal): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for await (const chunk of stream) {
      if (signal?.aborted) throw new FileToolError('ABORTED');
      bytes += (chunk as Buffer).length;
      if (bytes > maxBytes) throw new FileToolError('FILE_TOO_LARGE');
      chunks.push(chunk as Buffer);
    }
  } finally {
    stream.destroy();
  }
  return Buffer.concat(chunks, bytes);
}

export function connectionFilesPort(files: Pick<FileStore, 'create' | 'write'> & Partial<Pick<FileStore, 'get' | 'open'>>, s: { owner: FileOwner; runId: string; chatId: string | null }): ConnectionFilesPort {
  const { get, open } = files;
  return {
    // A stored file on its way out to a connection (E57.21): the size is checked against the row first, so a file that is too large
    // is refused before a byte is read; the bytes are counted again as they arrive. Only a `ready` file of this owner is read.
    ...(get && open
      ? {
          async read(ref: string, opts: { maxBytes: number; signal?: AbortSignal }) {
            try {
              const meta = await get.call(files, s.owner, ref);
              if (meta.state !== 'ready') throw new FileToolError('FILE_NOT_FOUND');
              if (meta.size > opts.maxBytes) throw new FileToolError('FILE_TOO_LARGE');
              if (opts.signal?.aborted) throw new FileToolError('ABORTED');
              const opened = await open.call(files, s.owner, meta.id);
              return { file: fileView(opened.meta), bytes: await collect(opened.stream, opts.maxBytes, opts.signal) };
            } catch (e) {
              throw isFileToolError(e) ? e : new FileToolError(storeErrorCode(e));
            }
          },
        }
      : {}),
    async save(file) {
      const size = typeof file.size === 'number' && file.size > 0 ? file.size : undefined;
      let pending;
      try {
        if (file.maxBytes !== undefined && (file.maxBytes <= 0 || (size !== undefined && size > file.maxBytes))) throw new FileToolError('CONNECTION_FILE_CAP');
        // Room first: a file that cannot fit is refused before a byte is read.
        pending = await files.create(s.owner, { source: file.source, name: file.name, runId: s.runId, chatId: s.chatId, ...(size !== undefined ? { expectedSize: size } : {}) });
      } catch (e) {
        file.stream.destroy();
        throw isFileToolError(e) ? e : new FileToolError(storeErrorCode(e));
      }
      // `pipeline` destroys the source when the allowance fails and the allowance when the source fails.
      const body = file.maxBytes !== undefined ? pipeline(file.stream, new Allowance(file.maxBytes), () => undefined) : file.stream;
      try {
        return fileView(await files.write(s.owner, pending.id, body));
      } catch (e) {
        // The store deleted the partial object and marked the row failed. Nothing keeps reading the connection.
        body.destroy();
        file.stream.destroy();
        throw new FileToolError(isAgentFileError(e) ? storeErrorCode(e) : sourceErrorCode(e));
      }
    },
  };
}
