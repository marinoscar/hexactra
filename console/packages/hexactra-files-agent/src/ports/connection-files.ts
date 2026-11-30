// The port that brings a file from one of the owner's connections into agent storage (E57.19, #1153): a connected account's file
// (`file_get`), a mail attachment and a file an added tool returned (#1155). The tools that use it live in the host, next to the
// connection they call; this package only names the contract, so that `ctx.ext.files.connectionFiles` is there for all of them.
//
// What a correct implementation guarantees:
//   * It reads `stream` to its end, or destroys it. It never holds the file in memory.
//   * A failure stores nothing: no row is left `ready`, no object is left behind.
//   * It throws a `FileToolError` and nothing else: a store code, `SOURCE_TOO_LARGE` (the stream passed `maxBytes`, or the source's
//     own cap), `SOURCE_INTERRUPTED` (the source stopped before the end) or `ABORTED` (the owner's Stop). The text of whatever the
//     source or the store threw is never read.
//   * The name is sanitised by the store. The file belongs to the run's owner (a benchmark trial: to the trial) and records the run.
import type { Readable } from 'node:stream';

import type { FileSource, FileView } from './store';

/** Where a connection's file came from, as the store records it. */
export type ConnectionFileSource = Extract<FileSource, 'account' | 'mail' | 'mcp'>;

export interface IncomingConnectionFile {
  source: ConnectionFileSource;
  /** The name the connection gave. Text another party controls: the store sanitises it. */
  name: string;
  /** The size the connection declared, when it did: a file that cannot fit is refused before a byte is read. */
  size?: number | null;
  /** The bytes. Read to the end or destroyed. */
  stream: Readable;
  /** The most bytes to take (the run's remaining allowance). The store's own cap applies as well. */
  maxBytes?: number;
}

/** A stored file on its way OUT to one of the owner's connections (E57.20, #1154: `file_upload` with a stored file). */
export interface OutgoingStoredFile {
  file: FileView;
  /** The bytes as the store reads them. Read to the end or destroyed. */
  stream: Readable;
}

export interface ConnectionFilesPort {
  save(file: IncomingConnectionFile): Promise<FileView>;
  /**
   * Opens a stored file of the run's owner (handle or id) to send it to a connection (E57.20). Throws a `FileToolError` with a store
   * code (`FILE_NOT_FOUND`, `FILE_EXPIRED`, `FILES_OFF`, `STORAGE_UNAVAILABLE`). Absent: this host sends no stored file to a connection.
   */
  open?(file: string): Promise<OutgoingStoredFile>;
}
