// `ConnectionFilesPort` over the agent file store (E57.19, #1153): a file that comes out of one of the owner's connections (a drive
// file, and with #1155 a mail attachment and a file an added tool returned) is streamed into agent storage for the run's owner.
// Never a Buffer: the stream goes through the caller's byte allowance into `AgentFilesService.write`, which hashes, sniffs and stores
// it as it arrives. Every failure is a closed code; the text of what the connection or the store threw is never read.
import { Transform, pipeline, type TransformCallback } from 'node:stream';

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

export function connectionFilesPort(files: Pick<FileStore, 'create' | 'write'> & Partial<Pick<FileStore, 'open'>>, s: { owner: FileOwner; runId: string; chatId: string | null }): ConnectionFilesPort {
  return {
    // E57.20 (#1154): a stored file read out to a connection (`file_upload` with a stored file). The owner's scope, as every read.
    ...(typeof files.open === 'function'
      ? {
          open: async (file: string) => {
            try {
              const opened = await files.open!(s.owner, file);
              return { file: fileView(opened.meta), stream: opened.stream };
            } catch (e) {
              throw new FileToolError(storeErrorCode(e));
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
