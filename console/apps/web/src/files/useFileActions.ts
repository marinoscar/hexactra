import { usePlatformHost } from '@marinoscar/platform-web/core';
import { useCallback, useState } from 'react';

import { toast, useConfirm } from '../ui';
import { deleteFile, downloadFile, type AgentFile } from './api';
import { fileErrorCode, fileErrorMessage, isGone } from './model';

export interface FileActions {
  /** Ask for a link, then send the browser to it. */
  download: (file: AgentFile) => Promise<void>;
  /** Confirm, then delete now. Resolves `true` when the file was deleted. */
  remove: (file: AgentFile) => Promise<boolean>;
  /** The id of the file an action is running on. */
  busyId: string | null;
  error: string | null;
  clearError: () => void;
}

/**
 * Download and Delete of one stored file, the same on the Files page and on a run (E57.5, #1138). A file that turns out to be gone
 * (expired, deleted elsewhere) is reported through `onGone`, so its row leaves the list.
 */
export function useFileActions({ onDeleted, onGone }: { onDeleted?: (file: AgentFile) => void; onGone?: (file: AgentFile) => void } = {}): FileActions {
  const { api } = usePlatformHost();
  const confirm = useConfirm();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const failed = useCallback(
    (file: AgentFile, e: unknown) => {
      setError(fileErrorMessage(fileErrorCode(e)));
      if (isGone(e)) onGone?.(file);
    },
    [onGone],
  );

  const download = useCallback(
    async (file: AgentFile) => {
      setBusyId(file.id);
      setError(null);
      try {
        await downloadFile(api, file.id);
      } catch (e) {
        failed(file, e);
      } finally {
        setBusyId(null);
      }
    },
    [api, failed],
  );

  const remove = useCallback(
    async (file: AgentFile) => {
      const ok = await confirm({
        title: 'Delete this file?',
        // The name is the dialog's text, never markup.
        body: `"${file.name}" is deleted now. The agent can no longer use it, and it cannot be recovered.`,
        confirmLabel: 'Delete',
        destructive: true,
      });
      if (!ok) return false;
      setBusyId(file.id);
      setError(null);
      try {
        await deleteFile(api, file.id);
        toast('File deleted');
        onDeleted?.(file);
        return true;
      } catch (e) {
        // Already gone is what was asked for.
        if (isGone(e)) {
          onGone?.(file);
          return true;
        }
        failed(file, e);
        return false;
      } finally {
        setBusyId(null);
      }
    },
    [api, confirm, failed, onDeleted, onGone],
  );

  return { download, remove, busyId, error, clearError: useCallback(() => setError(null), []) };
}
