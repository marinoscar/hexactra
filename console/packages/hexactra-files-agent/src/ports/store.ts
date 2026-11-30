// Agent storage as a port (E57.12, #1146; the store is E57.2, #1135). The host binds it to its file store, scoped to the run's owner: a
// method can never reach another owner's file. This package never touches storage, and no method here returns bytes.

export const FILE_SOURCES = ['download', 'owner', 'account', 'mail', 'mcp', 'web', 'generated', 'benchmark'] as const;
export type FileSource = (typeof FILE_SOURCES)[number];

/** A stored file as the tools see it. Never its bytes, never where they are kept. */
export interface FileView {
  /** The store's id (a uuid). The step keeps it beside the handle, so the run page can tell a stored file from a deleted one. */
  id: string;
  /** What the model names the file by: `file_` and ten hex digits. */
  handle: string;
  /** Sanitised by the store. Text a page controls: shown as data, cleaned again before the model reads it. */
  name: string;
  /** Sniffed from the bytes by the store. */
  contentType: string;
  /** The sniffed type disagrees with the name's extension. */
  mismatch: boolean;
  /** Bytes. */
  size: number;
  source: FileSource;
  /** The run that stored it; null for a file the owner gave. */
  runId: string | null;
  /** The registrable domain it came from; never an address. */
  originDomain: string | null;
  createdAt: Date;
  /** When the store deletes it. Nothing extends it. */
  expiresAt: Date;
}

export interface FileListQuery {
  source: FileSource | null;
  /** Only the files this run stored. */
  runId: string | null;
  /** At most this many, newest first. */
  limit: number;
}

export interface FileUsage {
  files: number;
  bytes: number;
  quotaUsedBytes: number;
  quotaBytes: number;
  maxFileBytes: number;
}

/**
 * The owner's agent storage. Guarantees: only ready, unexpired files of the run's owner (or of its benchmark trial) are ever returned;
 * `file` is a handle or an id; every failure is a `FileToolError` with a store code (`FILE_NOT_FOUND`, `FILE_EXPIRED`, `FILES_OFF`,
 * `STORAGE_UNAVAILABLE`, ...), never an error carrying other text.
 */
export interface FileStorePort {
  list(query: FileListQuery): Promise<FileView[]>;
  info(file: string): Promise<FileView>;
  /** Deletes the file and answers what it was. */
  remove(file: string): Promise<FileView>;
  usage(): Promise<FileUsage>;
  /**
   * The SHA-256 of a stored file's bytes, hex (E58.13, #1235), or null when not known. Only compared, to tell the model that a new download
   * is a file this run already holds; never part of a view, and never shown to the model, a step or a span. Absent: no comparison is made.
   */
  contentDigest?(file: string): Promise<string | null>;
}
