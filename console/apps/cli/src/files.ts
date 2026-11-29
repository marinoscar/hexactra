// `hexactra files …` (E57.4, #1137): the files your agent holds, from a terminal. The pure parts and the two transfers, so
// they are tested without a server. A transfer is streamed: a 500 MB file is never held in memory in either direction.
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { sanitiseFileName } from '@app/shared/file-name';
import { buildUrl, type FetchLike } from '@marinoscar/platform-cli/api-client';

/** A file as `GET /api/files` returns it: metadata only. */
export interface FileView {
  id: string;
  handle: string;
  name: string;
  contentType: string;
  mismatch: boolean;
  size: number;
  sha256: string | null;
  source: string;
  runId: string | null;
  chatId: string | null;
  originDomain: string | null;
  state: 'pending' | 'ready' | 'failed';
  failureCode: string | null;
  createdAt: string;
  expiresAt: string;
}

/** `GET /api/files/usage`. */
export interface FileUsage {
  enabled: boolean;
  files: number;
  bytes: number;
  quotaUsedBytes: number;
  quotaBytes: number;
  maxFileBytes: number;
  keepHours: number;
}

/** Where the transfers go: the API root and the token, as the other commands resolve them. The token is never printed. */
export interface FilesTarget {
  apiBaseUrl: string;
  token: string;
  fetch?: FetchLike;
}

/** The store's codes in plain words (console/docs/files.md). Anything else is reported with the console's own sentence. */
const MESSAGES: Record<string, string> = {
  FILE_NOT_FOUND: 'No file of yours has this id or handle (hexactra files ls shows them).',
  FILE_EXPIRED: 'That file expired and was removed.',
  FILE_TOO_LARGE: 'The file is larger than the largest file allowed (hexactra files usage shows the limit).',
  QUOTA_EXCEEDED: 'There is no room left in your file storage: delete files first (hexactra files rm <id>).',
  FILES_OFF: 'Agent files are switched off by your administrator.',
  STORAGE_UNAVAILABLE: 'File storage is not available right now. Nothing was changed; try again.',
  FILE_LINK_INVALID: 'The download link expired before it was used. Run the command again.',
  FILE_UPLOAD_FAILED: 'The upload broke off before the whole file arrived. Nothing was stored.',
};

/** The sentence for a refusal, by its code. */
export function fileErrorMessage(code: string | undefined, status: number, fallback?: string): string {
  return (code && MESSAGES[code]) || `The console answered ${status}${fallback ? `: ${fallback}` : ''}`;
}

/** Bytes in binary units, as the web app shows them: "310 MB", "5 GB". */
export function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = Math.max(0, bytes);
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  const text = u === 0 || v >= 100 ? String(Math.round(v)) : String(Math.round(v * 10) / 10);
  return `${text} ${units[u]}`;
}

/** How long a file has left: "23 h 59 min", "12 min", "under a minute", "expired". */
export function timeLeft(expiresAt: string, now: number = Date.now()): string {
  const ms = Date.parse(expiresAt) - now;
  if (!Number.isFinite(ms) || ms <= 0) return 'expired';
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'under a minute';
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h > 0 ? `${h} h ${m} min` : `${m} min`;
}

/** The list line: handle, size, time left, source, name. */
export function fileLine(f: FileView, now: number = Date.now()): string {
  return `${f.handle}  ${formatBytes(f.size).padStart(8)}  ${timeLeft(f.expiresAt, now).padEnd(14)}  ${f.source.padEnd(9)}  ${f.name}${f.mismatch ? '  [type mismatch]' : ''}`;
}

/** The usage line of `files usage`. */
export function usageLine(u: FileUsage): string {
  if (!u.enabled) return 'Agent files are switched off by your administrator.';
  return `${u.files} file${u.files === 1 ? '' : 's'}, ${formatBytes(u.quotaUsedBytes)} of ${formatBytes(u.quotaBytes)}. Files are deleted ${u.keepHours} hour${u.keepHours === 1 ? '' : 's'} after they are stored. The largest file allowed is ${formatBytes(u.maxFileBytes)}.`;
}

/**
 * Where `files get` writes. Without `output`: the stored name, sanitised again here, inside `cwd`. With `output` naming a
 * directory: the same inside that directory. With any other `output`: exactly that path, which the person chose.
 * The stored name never chooses a directory: it is cut to its last segment and the result is checked to be inside the
 * directory, whatever the console sent.
 */
export function downloadTarget(storedName: string, output: string | undefined, cwd: string = process.cwd()): string {
  const asDirectory = output === undefined || output.endsWith('/') || output.endsWith(sep) || (existsSync(output) && statSync(output).isDirectory());
  if (!asDirectory) return resolve(cwd, output);
  const dir = resolve(cwd, output ?? '.');
  const name = basename(sanitiseFileName(basename(String(storedName).replace(/\\/g, '/'))));
  const target = resolve(dir, name);
  const rel = relative(dir, target);
  if (!rel || rel.startsWith('..') || isAbsolute(rel) || rel.includes(sep) || rel.includes('/')) throw new Error('The file has a name that cannot be written here; choose a path with -o.');
  return target;
}

async function refusal(res: Response): Promise<Error> {
  let body: { code?: string; message?: string } = {};
  try {
    body = (await res.json()) as typeof body;
  } catch {
    // not JSON: the status says enough
  }
  return Object.assign(new Error(fileErrorMessage(body.code, res.status, body.message)), { status: res.status, code: body.code });
}

/**
 * `POST /api/files`: the file at `path` as one multipart part, read from disk as it is sent. Returns the stored file.
 * The API client reads and writes JSON only, so this is a plain `fetch` with the same bearer token.
 */
export async function uploadFile(target: FilesTarget, path: string, opts: { onProgress?: (sent: number, total: number) => void } = {}): Promise<FileView> {
  const st = statSync(path);
  if (!st.isFile()) throw new Error(`${path} is not a file`);
  const boundary = `----hexactra-${randomUUID()}`;
  // The name travels in a quoted header value: no quote, backslash or line break in it. The console sanitises it again.
  const name = basename(path).replace(/["\\\r\n]/g, '_');
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  let sent = 0;
  const body = async function* (): AsyncGenerator<Buffer> {
    yield head;
    for await (const chunk of createReadStream(path)) {
      sent += (chunk as Buffer).length;
      opts.onProgress?.(sent, st.size);
      yield chunk as Buffer;
    }
    yield tail;
  };
  const fetchImpl = target.fetch ?? globalThis.fetch;
  const res = await fetchImpl(buildUrl(target.apiBaseUrl, '/files'), {
    method: 'POST',
    headers: { authorization: `Bearer ${target.token}`, 'content-type': `multipart/form-data; boundary=${boundary}`, accept: 'application/json' },
    body: Readable.toWeb(Readable.from(body())) as unknown as BodyInit,
    // A streamed request body: Node's fetch asks for this.
    duplex: 'half',
  } as RequestInit);
  if (!res.ok) throw await refusal(res);
  return ((await res.json()) as { data: FileView }).data;
}

/**
 * Fetches a download link to `path`, streamed. Written to `<path>.part` and renamed when the size (and the sha256, when the
 * console gave one) match, so a broken download never leaves a file that looks whole. Refuses to replace an existing file
 * without `force`. The link carries its own authority: no token is sent to it.
 */
export async function downloadFile(target: FilesTarget, file: Pick<FileView, 'size' | 'sha256'>, linkUrl: string, path: string, opts: { force?: boolean } = {}): Promise<{ path: string; bytes: number }> {
  if (existsSync(path) && !opts.force) throw new Error(`${path} already exists. Pass --force to replace it, or -o to write somewhere else.`);
  const url = new URL(linkUrl, target.apiBaseUrl).toString();
  const fetchImpl = target.fetch ?? globalThis.fetch;
  const res = await fetchImpl(url, { headers: { accept: 'application/octet-stream, application/json' } });
  if (!res.ok || !res.body) throw await refusal(res);
  const part = `${path}.part`;
  const hash = createHash('sha256');
  let bytes = 0;
  const measure = new Transform({
    transform(chunk: Buffer, _enc, done) {
      bytes += chunk.length;
      hash.update(chunk);
      done(null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(res.body as never), measure, createWriteStream(part));
    if (bytes !== file.size) throw new Error(`The download broke off: ${bytes} of ${file.size} bytes arrived. Nothing was written.`);
    if (file.sha256 && hash.digest('hex') !== file.sha256) throw new Error('The downloaded bytes do not match the stored file. Nothing was written.');
    renameSync(part, path);
  } catch (err) {
    rmSync(part, { force: true });
    throw err;
  }
  return { path, bytes };
}

/** `dir/name`, for messages. */
export const displayPath = (p: string): string => (p.startsWith(process.cwd() + sep) ? join('.', relative(process.cwd(), p)) : p);
