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

export interface ConnectionFilesPort {
  save(file: IncomingConnectionFile): Promise<FileView>;
}
