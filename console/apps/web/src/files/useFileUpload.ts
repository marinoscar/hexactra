import { useCallback, useEffect, useRef, useState } from 'react';

import { FileApiError, uploadFile, type AgentFile, type UploadOptions } from './api';
import { fileErrorCode, fileErrorMessage } from './model';

export type UploadStatus = 'waiting' | 'uploading' | 'done' | 'failed' | 'cancelled';

/** One file being given to the agent. */
export interface UploadItem {
  key: string;
  /** The picked file's name: text only. */
  name: string;
  size: number;
  /** The picked file's content type as the browser reports it (`image/png`, or empty): what the composer's tray draws it as. */
  type: string;
  /** The picked file itself, kept on this page only: the composer's tray draws an image's thumbnail from it. It is never sent elsewhere. */
  source: File;
  /** 0 to 1. */
  progress: number;
  status: UploadStatus;
  /** Why it failed, in plain words. */
  error: string | null;
  /** The error's code (`FILE_TOO_LARGE`, `QUOTA_EXCEEDED`, …), for a caller that acts on it. */
  code: string | null;
  /** The stored file, once done. */
  file: AgentFile | null;
}

export interface UseFileUploadOptions {
  /** The largest file (`usage.maxFileBytes`): a larger one is refused here, in plain words, and never sent. */
  maxFileBytes?: number | null;
  /** Called with each stored file. */
  onUploaded?: (file: AgentFile) => void;
  /** Called after a failure whose code says the page's picture is stale (`FILES_OFF`, `QUOTA_EXCEEDED`). */
  onFailed?: (code: string | null) => void;
  /** The transport; the default is `POST /api/files`. A test gives its own. */
  upload?: (file: File, opts: UploadOptions) => Promise<AgentFile>;
}

export interface FileUpload {
  items: UploadItem[];
  /** Start uploading these files, one after another. */
  add: (files: readonly File[] | FileList) => void;
  /** Cancel one upload (waiting or running): the store keeps nothing. */
  cancel: (key: string) => void;
  /** Remove a finished, failed or cancelled line. */
  dismiss: (key: string) => void;
  /** Whether anything is waiting or uploading. */
  busy: boolean;
  /** What to tell a screen reader now: progress in quarters, then the outcome. */
  announcement: string;
}

let seq = 0;

/**
 * Uploads with progress, cancel and plain-word errors (E57.5, #1138): what the Files page's "Add file" uses, and what an attach
 * button elsewhere (a chat composer, the Run dialog, #1140) can use as it is. Files go up one at a time, in the order they were added.
 */
export function useFileUpload({ maxFileBytes, onUploaded, onFailed, upload = uploadFile }: UseFileUploadOptions = {}): FileUpload {
  const [items, setItems] = useState<UploadItem[]>([]);
  const [announcement, setAnnouncement] = useState('');
  const controllers = useRef(new Map<string, AbortController>());
  const queue = useRef<Promise<void>>(Promise.resolve());
  const alive = useRef(true);
  const latest = useRef({ maxFileBytes, onUploaded, onFailed, upload });
  latest.current = { maxFileBytes, onUploaded, onFailed, upload };

  useEffect(() => {
    alive.current = true;
    const running = controllers.current;
    return () => {
      alive.current = false;
      // Leaving the page cancels what is still going up.
      for (const c of running.values()) c.abort();
      running.clear();
    };
  }, []);

  const patch = useCallback((key: string, change: Partial<UploadItem>) => {
    if (alive.current) setItems((list) => list.map((item) => (item.key === key ? { ...item, ...change } : item)));
  }, []);
  const say = useCallback((text: string) => {
    if (alive.current) setAnnouncement(text);
  }, []);

  const run = useCallback(
    async (key: string, file: File) => {
      const controller = controllers.current.get(key);
      // Cancelled while it waited.
      if (!controller || controller.signal.aborted) return;
      patch(key, { status: 'uploading' });
      say(`Uploading ${file.name}`);
      let quarter = 0;
      try {
        const stored = await latest.current.upload(file, {
          signal: controller.signal,
          onProgress: (fraction) => {
            patch(key, { progress: fraction });
            const q = Math.floor(fraction * 4);
            if (q > quarter && q < 4) {
              quarter = q;
              say(`${file.name}: ${q * 25}% uploaded`);
            }
          },
        });
        patch(key, { status: 'done', progress: 1, file: stored });
        say(`${file.name} was added`);
        if (alive.current) latest.current.onUploaded?.(stored);
      } catch (e) {
        const code = e instanceof FileApiError ? e.code : fileErrorCode(e);
        if (code === 'UPLOAD_CANCELLED' || controller.signal.aborted) {
          patch(key, { status: 'cancelled', error: null, code: 'UPLOAD_CANCELLED' });
          say(`${file.name}: upload cancelled`);
        } else {
          const message = fileErrorMessage(code ?? 'FILE_UPLOAD_FAILED', latest.current.maxFileBytes);
          patch(key, { status: 'failed', error: message, code: code ?? 'FILE_UPLOAD_FAILED' });
          say(`${file.name} was not added. ${message}`);
          if (alive.current) latest.current.onFailed?.(code);
        }
      } finally {
        controllers.current.delete(key);
      }
    },
    [patch, say],
  );

  const add = useCallback(
    (picked: readonly File[] | FileList) => {
      const files = Array.from(picked);
      if (files.length === 0) return;
      const max = latest.current.maxFileBytes;
      const fresh: UploadItem[] = [];
      for (const file of files) {
        seq += 1;
        const key = `upload-${seq}`;
        const tooLarge = typeof max === 'number' && max > 0 && file.size > max;
        if (tooLarge) {
          const message = fileErrorMessage('FILE_TOO_LARGE', max);
          fresh.push({ key, name: file.name, size: file.size, type: file.type, source: file, progress: 0, status: 'failed', error: message, code: 'FILE_TOO_LARGE', file: null });
          setAnnouncement(`${file.name} was not added. ${message}`);
          continue;
        }
        fresh.push({ key, name: file.name, size: file.size, type: file.type, source: file, progress: 0, status: 'waiting', error: null, code: null, file: null });
        controllers.current.set(key, new AbortController());
        queue.current = queue.current.then(() => run(key, file));
      }
      setItems((list) => [...list, ...fresh]);
    },
    [run],
  );

  const cancel = useCallback(
    (key: string) => {
      const controller = controllers.current.get(key);
      if (!controller) return;
      controller.abort();
      // A waiting upload never starts: mark it now. A running one is marked when its request ends.
      setItems((list) => list.map((item) => (item.key === key && item.status === 'waiting' ? { ...item, status: 'cancelled', code: 'UPLOAD_CANCELLED' } : item)));
    },
    [],
  );

  const dismiss = useCallback((key: string) => setItems((list) => list.filter((item) => item.key !== key || item.status === 'uploading' || item.status === 'waiting')), []);

  return { items, add, cancel, dismiss, busy: items.some((i) => i.status === 'waiting' || i.status === 'uploading'), announcement };
}
