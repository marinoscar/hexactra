// Giving the agent a file (E57.6, #1140): what the chat composer, the "New run" dialog and a task's file parameter share. The owner picks
// (or drops) files; each goes up to agent storage with `POST /api/files` (progress, cancel and plain-word errors: `useFileUpload`), and
// the ids of the stored ones are what the message or the run start carries (`fileIds`), or what a file parameter's value is.
//
// A file stays in the owner's storage for every other chat and run; removing it here only stops giving it to this message or run.
// A file's name is shown as text only.
import AttachFileIcon from '@mui/icons-material/AttachFile';
import { Box, IconButton, Tooltip, Typography } from '@mui/material';
import { usePlatformHost } from '@marinoscar/platform-web/core';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { getFileUsage, type AgentFile } from './api';
import { UploadList, useFilePicker } from './FileUploads';
import { FILES_OFF_TEXT } from './model';
import { useFileUpload, type FileUpload } from './useFileUpload';

/** The most files one message or one run start may carry (the API's `fileIds` limit). */
export const MAX_GIVEN_FILES = 10;

export interface GivenFiles {
  /** Whether the viewer can give a file at all: they may add files (`files:write`) and agent files are not switched off. */
  available: boolean;
  /** The uploads, for `UploadList`. A stored file stays listed until it is removed or `clear()`. */
  upload: FileUpload;
  /** The stored files, in the order they were added. */
  files: AgentFile[];
  /** Their ids: `fileIds` of a message or a run start. */
  fileIds: string[];
  /** An upload is still waiting or running: sending now would leave it out. */
  busy: boolean;
  /** Start uploading these files (at most `max` in all; the rest are left out and `notice` says so). */
  add: (files: readonly File[] | FileList) => void;
  /** Forget every file (after the message or the run was sent). Nothing is deleted from storage. */
  clear: () => void;
  /** Something to tell the owner (too many files, files switched off), or null. */
  notice: string | null;
}

/**
 * The files being given with one message or one run start. `enabled: false` (the composer of an archived chat, a dialog that is closed)
 * asks the server nothing.
 */
export function useGivenFiles({ max = MAX_GIVEN_FILES, enabled = true }: { max?: number; enabled?: boolean } = {}): GivenFiles {
  const { api, viewer } = usePlatformHost();
  const mayAdd = viewer.hasPermission('files:write');
  const mayRead = viewer.hasPermission('files:read');
  // The largest file and the switch, read once: a file too large is then refused before it is sent.
  const [usage, setUsage] = useState<{ enabled: boolean; maxFileBytes: number } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled || !mayAdd || !mayRead) return;
    let stale = false;
    getFileUsage(api)
      .then((u) => {
        if (!stale) setUsage({ enabled: u.enabled, maxFileBytes: u.maxFileBytes });
      })
      // Unknown: the button stays, and the upload itself says what is wrong.
      .catch(() => undefined);
    return () => {
      stale = true;
    };
  }, [api, enabled, mayAdd, mayRead]);

  const upload = useFileUpload({
    maxFileBytes: usage?.maxFileBytes ?? null,
    onFailed: (code) => {
      if (code === 'FILES_OFF') setUsage((u) => ({ enabled: false, maxFileBytes: u?.maxFileBytes ?? 0 }));
    },
  });
  const { items, add: start, dismiss } = upload;
  const files = useMemo(() => items.flatMap((i) => (i.status === 'done' && i.file ? [i.file] : [])), [items]);
  const fileIds = useMemo(() => files.map((f) => f.id), [files]);
  const held = items.filter((i) => i.status !== 'failed' && i.status !== 'cancelled').length;

  const add = useCallback(
    (picked: readonly File[] | FileList) => {
      const list = Array.from(picked);
      const room = Math.max(0, max - held);
      setNotice(list.length > room ? (max === 1 ? 'One file only. Remove the file first to choose another.' : `At most ${max} files at once. ${list.length - room === 1 ? 'One file was' : `${list.length - room} files were`} left out.`) : null);
      if (room > 0) start(list.slice(0, room));
    },
    [held, max, start],
  );
  const clear = useCallback(() => {
    for (const i of items) dismiss(i.key);
    setNotice(null);
  }, [items, dismiss]);

  const off = usage?.enabled === false;
  return { available: mayAdd && !off, upload, files, fileIds, busy: upload.busy, add, clear, notice: off && items.length > 0 ? FILES_OFF_TEXT : notice };
}

/** The files being given: each upload with its progress and Cancel, each stored file with a remove button, and the notice. */
export function GivenFilesList({ given, title = 'Files for the agent' }: { given: GivenFiles; title?: string }) {
  return (
    <Box data-testid="given-files" sx={{ '& .MuiPaper-root': { mb: 1 } }}>
      <UploadList upload={given.upload} title={title} />
      {given.notice && (
        <Typography variant="caption" color="text.secondary" role="status" component="p" sx={{ mb: 1, overflowWrap: 'anywhere' }}>
          {given.notice}
        </Typography>
      )}
    </Box>
  );
}

/** The attach button of a composer: a paperclip that opens the file picker. A 44 px target; reachable by keyboard like any button. */
export function AttachFileButton({ given, disabled = false, label = 'Attach a file' }: { given: GivenFiles; disabled?: boolean; label?: string }) {
  const picker = useFilePicker(given.add);
  if (!given.available) return null;
  return (
    <>
      <Tooltip title={label}>
        <Box component="span">
          <IconButton aria-label={label} onClick={picker.open} disabled={disabled} sx={{ width: 44, height: 44 }}>
            <AttachFileIcon />
          </IconButton>
        </Box>
      </Tooltip>
      {picker.input}
    </>
  );
}
