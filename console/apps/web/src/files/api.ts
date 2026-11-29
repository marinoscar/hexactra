// The owner's agent files (E57.5, #1138): the calls of the Files page, of the Files section on a run and of anything that hands the
// agent a file (#1140). Routes: `apps/api/src/agent-files/agent-files.controller.ts`, console `docs/files.md`.
//
// A file's NAME is text a web page may have chosen. It is shown as text only: nothing here, and nothing that uses it, builds a link,
// a path or markup from a name. A link is built from ids the server issued.
import type { PlatformApiClient } from '@marinoscar/platform-web/core';

import { api as http } from '../api';

/** Where a stored file came from (`agent_files.source`). */
export const FILE_SOURCES = ['download', 'owner', 'account', 'mail', 'mcp', 'web', 'generated', 'benchmark'] as const;
export type FileSource = (typeof FILE_SOURCES)[number];

/** One stored file, as every Files route answers it (`AgentFileView`). Never the bytes. */
export interface AgentFile {
  id: string;
  /** `file_` and ten hex digits: how the agent and the owner name the file. */
  handle: string;
  name: string;
  /** Read from the file's first bytes, not from its name. */
  contentType: string;
  /** The content does not match the name's extension. */
  mismatch: boolean;
  size: number;
  sha256: string | null;
  source: FileSource | string;
  runId: string | null;
  chatId: string | null;
  originDomain: string | null;
  state: 'pending' | 'ready' | 'failed';
  failureCode: string | null;
  createdAt: string;
  expiresAt: string;
}

export interface AgentFilePage {
  items: AgentFile[];
  nextCursor: string | null;
}

/** `GET /api/files/usage`: answers also while files are off (`enabled: false`), so a page can say so without a list call. */
export interface AgentFileUsage {
  enabled: boolean;
  files: number;
  bytes: number;
  quotaUsedBytes: number;
  quotaBytes: number;
  maxFileBytes: number;
  keepHours: number;
}

export interface AgentFileQuery {
  runId?: string;
  source?: string;
  limit?: number;
  cursor?: string;
}

/** The store's error codes (`docs/files.md`, "Errors"), plus what the browser itself can tell. */
export type FileErrorCode =
  | 'FILE_NOT_FOUND'
  | 'FILE_EXPIRED'
  | 'FILE_TOO_LARGE'
  | 'QUOTA_EXCEEDED'
  | 'FILES_OFF'
  | 'STORAGE_UNAVAILABLE'
  | 'FILE_LINK_INVALID'
  | 'FILE_UPLOAD_INVALID'
  | 'FILE_UPLOAD_FAILED'
  | 'UPLOAD_CANCELLED';

/** A failed file call: the code decides the words (`fileErrorMessage`), never the server's or a page's text. */
export class FileApiError extends Error {
  constructor(
    readonly code: FileErrorCode | null,
    readonly status: number,
    message = 'The file request failed',
  ) {
    super(message);
    this.name = 'FileApiError';
  }
}

export const getFileUsage = (api: PlatformApiClient) => api.get<AgentFileUsage>('/files/usage');

export function listFiles(api: PlatformApiClient, query: AgentFileQuery = {}): Promise<AgentFilePage> {
  const q = new URLSearchParams();
  if (query.runId) q.set('runId', query.runId);
  if (query.source) q.set('source', query.source);
  if (query.limit) q.set('limit', String(query.limit));
  if (query.cursor) q.set('cursor', query.cursor);
  const qs = q.toString();
  return api.get<AgentFilePage>(qs ? `/files?${qs}` : '/files');
}

/** Every stored file of one run (the run page's section): pages until the end, at most `maxPages` pages of 200. */
export async function listRunFiles(api: PlatformApiClient, runId: string, maxPages = 5): Promise<AgentFile[]> {
  const out: AgentFile[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page += 1) {
    const got = await listFiles(api, { runId, limit: 200, cursor });
    out.push(...got.items);
    if (!got.nextCursor) break;
    cursor = got.nextCursor;
  }
  return out;
}

/** One file's details, by id or handle. */
export const getFile = (api: PlatformApiClient, id: string) => api.get<AgentFile>(`/files/${encodeURIComponent(id)}`);

export const deleteFile = (api: PlatformApiClient, id: string) => api.delete<void>(`/files/${encodeURIComponent(id)}`);

/** A signed link to the bytes, valid 15 minutes: a same-origin path, never built from the file's name. */
export const linkFile = (api: PlatformApiClient, id: string) => api.post<{ url: string; expiresAt: string }>(`/files/${encodeURIComponent(id)}/link`, {});

/** The only shape a download link may have: the console's own content path. Anything else is refused, whatever answered. */
const CONTENT_LINK = /^\/api\/files\/content\/[A-Za-z0-9._~-]+$/;

/** How the browser is sent to a download link. An object, so a test can watch it (jsdom does not navigate). */
export const fileNavigation = { go: (url: string): void => window.location.assign(url) };

/**
 * Download a file: ask for its link, then send the browser there. The route always answers an attachment
 * (`Content-Disposition: attachment`, `nosniff`), so the page stays where it is and nothing is rendered.
 */
export async function downloadFile(api: PlatformApiClient, id: string, navigate: (url: string) => void = (url) => fileNavigation.go(url)): Promise<void> {
  const { url } = await linkFile(api, id);
  if (typeof url !== 'string' || !CONTENT_LINK.test(url)) throw new FileApiError('FILE_LINK_INVALID', 0);
  navigate(url);
}

// ---- Upload ----

export interface UploadOptions {
  /** 0 to 1, as the request body leaves the browser. */
  onProgress?: (fraction: number) => void;
  /** Aborting it cancels the upload: the store keeps nothing. */
  signal?: AbortSignal;
}

const API_BASE: string = (import.meta.env?.VITE_API_BASE_URL as string | undefined) || '/api';

function parseBody(text: string): { data?: unknown; code?: unknown } | null {
  try {
    const body: unknown = JSON.parse(text);
    return body && typeof body === 'object' ? (body as { data?: unknown; code?: unknown }) : null;
  } catch {
    return null;
  }
}

const KNOWN_CODES = new Set<string>(['FILE_NOT_FOUND', 'FILE_EXPIRED', 'FILE_TOO_LARGE', 'QUOTA_EXCEEDED', 'FILES_OFF', 'STORAGE_UNAVAILABLE', 'FILE_LINK_INVALID', 'FILE_UPLOAD_INVALID', 'FILE_UPLOAD_FAILED']);

/** The code of a failed upload: the API's, else what the status alone says (a proxy's 413 has no JSON body). */
function uploadErrorCode(status: number, text: string): FileErrorCode | null {
  const code = parseBody(text)?.code;
  if (typeof code === 'string' && KNOWN_CODES.has(code)) return code as FileErrorCode;
  if (status === 413) return 'FILE_TOO_LARGE';
  if (status === 503) return 'STORAGE_UNAVAILABLE';
  return null;
}

function sendOnce(file: File, opts: UploadOptions): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const cancelled = () => reject(new FileApiError('UPLOAD_CANCELLED', 0));
    if (opts.signal?.aborted) return cancelled();
    const onAbort = () => xhr.abort();
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const done = () => opts.signal?.removeEventListener('abort', onAbort);
    xhr.open('POST', `${API_BASE}/files`);
    const token = http.getAccessToken();
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0) opts.onProgress?.(Math.min(1, e.loaded / e.total));
    };
    xhr.onload = () => {
      done();
      resolve({ status: xhr.status, text: typeof xhr.responseText === 'string' ? xhr.responseText : '' });
    };
    // A refused upload is answered with `Connection: close` while the body is still being sent: the browser may report that as a
    // network error and never show the status. The caller says "did not finish" then; the size check before sending covers the usual case.
    xhr.onerror = () => {
      done();
      reject(new FileApiError('FILE_UPLOAD_FAILED', 0));
    };
    xhr.onabort = () => {
      done();
      cancelled();
    };
    // One part, named `file`; its file name is the part's (the store sanitises it).
    const body = new FormData();
    body.append('file', file, file.name);
    xhr.send(body);
  });
}

/**
 * `POST /api/files`: the owner's upload, with progress and cancel. `XMLHttpRequest`, because `fetch` reports no upload progress.
 * The session's token is sent as every call sends it; an expired one is refreshed once and the upload sent again.
 */
export async function uploadFile(file: File, opts: UploadOptions = {}): Promise<AgentFile> {
  let res = await sendOnce(file, opts);
  if (res.status === 401) {
    await http.refreshToken();
    res = await sendOnce(file, opts);
  }
  if (res.status >= 200 && res.status < 300) {
    const data = parseBody(res.text)?.data;
    if (data && typeof data === 'object' && typeof (data as AgentFile).id === 'string') return data as AgentFile;
    throw new FileApiError('FILE_UPLOAD_FAILED', res.status);
  }
  throw new FileApiError(uploadErrorCode(res.status, res.text), res.status);
}
