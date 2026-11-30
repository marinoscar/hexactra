import { Box, Typography } from '@mui/material';
import { usePlatformHost } from '@marinoscar/platform-web/core';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useNow } from '../components/RunActivity';
import type { RunStep } from '../types/runs';
import { ErrorBanner, formatBytes } from '../ui';
import { getFileUsage, listRunFiles, type AgentFile } from './api';
import { FileDetailsDialog } from './FileDetailsDialog';
import { FileRows } from './FileRows';
import { deletedStepFiles, isExpired, stepFiles } from './model';
import { useFileActions } from './useFileActions';

/** The section's anchor: `/runs/:id#files`. */
export const RUN_FILES_ANCHOR = 'files';
/** How often "deleted in …" is counted again. */
export const FILES_TICK_MS = 30_000;

export interface RunFilesProps {
  runId: string;
  /** The run's steps: a file that is no longer stored is named from them. */
  steps?: readonly RunStep[] | null;
  /** Changes when the run moves on (its status): the stored files are read again. */
  refreshKey?: unknown;
}

/**
 * "Files" on the run page (E57.5, #1138): the files this run stored that the agent still holds, with Details, Download and Delete, and
 * under them the files it stored that are gone, as plain lines from the run's steps (name and size as the step recorded them, no link).
 * Nothing for a run without files, for a viewer without `files:read`, and while files are switched off and the run names none.
 */
export function RunFiles({ runId, steps, refreshKey }: RunFilesProps) {
  const { api, viewer } = usePlatformHost();
  const canRead = viewer.hasPermission('files:read');
  const [stored, setStored] = useState<AgentFile[] | null>(null);
  const [details, setDetails] = useState<AgentFile | null>(null);
  const now = useNow(canRead && (stored?.length ?? 0) > 0, FILES_TICK_MS);
  const alive = useRef(true);
  // A new file step (the agent stored or deleted a file) reads the list again.
  const named = useMemo(() => stepFiles(steps), [steps]);

  const load = useCallback(async () => {
    try {
      // Usage first: it answers while files are off, and then there is no list call.
      const usage = await getFileUsage(api);
      const files = usage.enabled ? await listRunFiles(api, runId) : [];
      if (alive.current) setStored(files);
    } catch {
      // The section is extra: a failure shows nothing rather than an error on the run page.
      if (alive.current) setStored([]);
    }
  }, [api, runId]);

  useEffect(() => {
    alive.current = true;
    if (canRead) void load();
    return () => {
      alive.current = false;
    };
  }, [canRead, load, refreshKey, named.length]);

  const drop = useCallback((file: AgentFile) => {
    setStored((list) => (list ? list.filter((f) => f.id !== file.id) : list));
    setDetails((d) => (d?.id === file.id ? null : d));
  }, []);
  const actions = useFileActions({ onDeleted: drop, onGone: drop });

  if (!canRead || stored === null) return null;
  // A file past its time is gone for every read, also before the hourly cleanup removed it.
  const live = stored.filter((f) => f.state === 'ready' && !isExpired(f, now));
  const deleted = deletedStepFiles(steps, live);
  if (live.length === 0 && deleted.length === 0) return null;

  return (
    <Box component="section" id={RUN_FILES_ANCHOR} aria-labelledby="run-files-title" sx={{ my: 2, minWidth: 0 }} data-testid="run-files">
      <Typography id="run-files-title" variant="h6" component="h2" sx={{ mb: 1 }}>
        Files
      </Typography>
      <ErrorBanner error={actions.error} />
      {live.length > 0 && (
        // Rows that fit the block's own width (#1232): the block is often a narrow side pane on a wide window, where a table cannot fit.
        <FileRows
          files={live}
          now={now}
          aria-label="Files of this run"
          canDownload={viewer.hasPermission('files:download')}
          canDelete={viewer.hasPermission('files:delete')}
          onDownload={(f) => void actions.download(f)}
          onDelete={(f) => void actions.remove(f)}
          onDetails={setDetails}
          busyId={actions.busyId}
        />
      )}
      {deleted.length > 0 && (
        <Box component="ul" aria-label="Files of this run that are deleted" sx={{ listStyle: 'none', p: 0, m: 0, mt: live.length > 0 ? 1.5 : 0 }}>
          {deleted.map((f, i) => (
            <Typography key={`${f.ref ?? f.name}-${i}`} component="li" variant="body2" color="text.secondary" sx={{ py: 0.5, overflowWrap: 'anywhere' }}>
              {f.name}
              {f.size !== null && ` · ${formatBytes(f.size)}`} · deleted
            </Typography>
          ))}
        </Box>
      )}
      <FileDetailsDialog
        file={details}
        now={now}
        onClose={() => setDetails(null)}
        onGone={drop}
        canDownload={viewer.hasPermission('files:download')}
        canDelete={viewer.hasPermission('files:delete')}
        onDownload={(f) => void actions.download(f)}
        onDelete={(f) => void actions.remove(f)}
      />
    </Box>
  );
}
