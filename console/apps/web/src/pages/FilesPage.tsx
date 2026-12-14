import FolderOutlinedIcon from '@mui/icons-material/FolderOutlined';
import UploadFileOutlinedIcon from '@mui/icons-material/UploadFileOutlined';
import { Alert, Box, Button, MenuItem, Stack, TextField, Typography } from '@mui/material';
import { usePlatformHost } from '@marinoscar/platform-web/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';

import { useNow } from '../components/RunActivity';
import { getFileUsage, listFiles, type AgentFile, type AgentFileUsage } from '../files/api';
import { FileDetailsDialog } from '../files/FileDetailsDialog';
import { FileList } from '../files/FileList';
import { FileDropZone, UploadList, useFilePicker } from '../files/FileUploads';
import { FILES_OFF_TEXT, FILTER_SOURCES, fileErrorCode, fileErrorMessage, isExpired, sourceLabel, usageLine } from '../files/model';
import { FILES_TICK_MS } from '../files/RunFiles';
import { useFileActions } from '../files/useFileActions';
import { useFileUpload } from '../files/useFileUpload';
import { EmptyState, ErrorBanner, ListSkeleton, PageContainer, PageHeader } from '../ui';
import { AdminSetupHint } from '../ui/AdminSetupHint';

const PAGE_SIZE = 50;
const SUBTITLE = 'What your agent holds for you: its downloads, files from your accounts and the files you give it.';

/**
 * `/files` (E57.5, #1138): the files the agent holds for its owner. Each row says what the file is, where it came from, the run or chat
 * that stored it and how long it has left; the owner downloads, deletes or adds one (a picker, or a drop on the page).
 *
 * It reads `GET /api/files/usage` first, which answers also while files are off: then the page says so and makes no list call. The
 * time left is counted from a clock that ticks, so a file that expires leaves the list without a reload. Reading needs `files:read`;
 * Add file `files:write`, Download `files:download`, Delete `files:delete`.
 */
export function FilesPage() {
  const { api, viewer } = usePlatformHost();
  const canWrite = viewer.hasPermission('files:write');
  const canDownload = viewer.hasPermission('files:download');
  const canDelete = viewer.hasPermission('files:delete');
  const [params, setParams] = useSearchParams();
  const source = params.get('source') ?? '';
  const runId = params.get('run') ?? '';
  const filtered = source !== '' || runId !== '';

  const [usage, setUsage] = useState<AgentFileUsage | null>(null);
  const [files, setFiles] = useState<AgentFile[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [details, setDetails] = useState<AgentFile | null>(null);
  /** Every run a listed file came from, so the run filter can offer it. */
  const [runs, setRuns] = useState<string[]>([]);
  const now = useNow(true, FILES_TICK_MS);
  /** Only the newest load may write: a filter changed while an older one was in flight. */
  const generation = useRef(0);

  const remember = useCallback((items: readonly AgentFile[]) => {
    setRuns((known) => {
      const add = items.map((f) => f.runId).filter((id): id is string => id !== null && !known.includes(id));
      return add.length > 0 ? [...known, ...new Set(add)] : known;
    });
  }, []);

  const refreshUsage = useCallback(async () => {
    try {
      setUsage(await getFileUsage(api));
    } catch {
      // The line keeps what it had.
    }
  }, [api]);

  const load = useCallback(async () => {
    const mine = (generation.current += 1);
    try {
      // Usage first: it answers while files are off, and then there is no list call.
      const u = await getFileUsage(api);
      if (mine !== generation.current) return;
      setUsage(u);
      if (!u.enabled) {
        setFiles([]);
        setNextCursor(null);
        return;
      }
      const page = await listFiles(api, { source: source || undefined, runId: runId || undefined, limit: PAGE_SIZE });
      if (mine !== generation.current) return;
      setFiles(page.items);
      setNextCursor(page.nextCursor);
      remember(page.items);
      setLoadError(null);
    } catch (e) {
      if (mine !== generation.current) return;
      const code = fileErrorCode(e);
      // Switched off between the two calls.
      if (code === 'FILES_OFF') setUsage((u) => (u ? { ...u, enabled: false } : u));
      else setLoadError(code ? fileErrorMessage(code) : 'Could not load your files');
      setFiles([]);
      setNextCursor(null);
    }
  }, [api, source, runId, remember]);

  useEffect(() => {
    void load();
  }, [load]);

  const loadMore = async () => {
    if (!nextCursor) return;
    const mine = generation.current;
    setLoadingMore(true);
    try {
      const page = await listFiles(api, { source: source || undefined, runId: runId || undefined, limit: PAGE_SIZE, cursor: nextCursor });
      if (mine !== generation.current) return;
      setFiles((list) => [...(list ?? []), ...page.items.filter((f) => !(list ?? []).some((have) => have.id === f.id))]);
      setNextCursor(page.nextCursor);
      remember(page.items);
    } catch (e) {
      setLoadError(fileErrorMessage(fileErrorCode(e)));
    } finally {
      setLoadingMore(false);
    }
  };

  const drop = useCallback(
    (file: AgentFile) => {
      setFiles((list) => (list ? list.filter((f) => f.id !== file.id) : list));
      setDetails((d) => (d?.id === file.id ? null : d));
      void refreshUsage();
    },
    [refreshUsage],
  );
  const actions = useFileActions({ onDeleted: drop, onGone: drop });

  // A file past its time is gone for every read: it leaves the list when the clock passes it, and the usage line is read again.
  const expired = (files ?? []).filter((f) => isExpired(f, now)).length;
  useEffect(() => {
    if (expired === 0) return;
    setFiles((list) => (list ? list.filter((f) => !isExpired(f, Date.now())) : list));
    void refreshUsage();
  }, [expired, refreshUsage]);

  const upload = useFileUpload({
    maxFileBytes: usage?.maxFileBytes,
    onUploaded: (file) => {
      // The owner's own file: it belongs in the list unless a filter leaves it out.
      const fits = (source === '' || source === file.source) && runId === '';
      if (fits) setFiles((list) => [file, ...(list ?? []).filter((f) => f.id !== file.id)]);
      void refreshUsage();
    },
    // Full, or switched off meanwhile: read the limits again so the page says what is true now.
    onFailed: () => void refreshUsage(),
  });
  const picker = useFilePicker(upload.add);

  const setFilter = (key: 'source' | 'run', value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true });
  };
  const clearFilters = () => setParams(new URLSearchParams(), { replace: true });

  const off = usage !== null && !usage.enabled;
  const visible = (files ?? []).filter((f) => f.state === 'ready' && !isExpired(f, now));
  const loading = usage === null && loadError === null;
  const listing = usage?.enabled === true && files === null;
  const canAdd = canWrite && usage?.enabled === true;
  const isEmpty = usage?.enabled === true && files !== null && visible.length === 0;
  const runOptions = runId && !runs.includes(runId) ? [runId, ...runs] : runs;

  return (
    <PageContainer width="wide">
      <PageHeader title="Files" subtitle={SUBTITLE} primary={{ key: 'add', label: 'Add file', Icon: UploadFileOutlinedIcon, onClick: picker.open, hidden: !canAdd }} />
      {picker.input}
      <ErrorBanner error={loadError ?? actions.error} />
      {loading && <ListSkeleton />}
      {off && (
        <Alert severity="info" data-testid="files-off">
          {FILES_OFF_TEXT} The agent holds no files, and none can be added, until they switch them on again.
          <AdminSetupHint permission="system_settings:read" to="/admin/settings/agent-files" page="Agent files" action="Switch them on" />
        </Alert>
      )}
      {usage?.enabled && (
        <FileDropZone onFiles={upload.add} disabled={!canAdd}>
          <Typography color="text.secondary" sx={{ mb: 2, overflowWrap: 'anywhere' }} data-testid="files-usage">
            {usageLine(usage)}
          </Typography>
          <UploadList upload={upload} />
          {(filtered || !isEmpty) && (
            <Stack direction="row" spacing={1.5} useFlexGap sx={{ mb: 2, flexWrap: 'wrap' }}>
              <TextField select label="Source" size="small" value={source} onChange={(e) => setFilter('source', e.target.value)} sx={{ flex: '1 1 160px', maxWidth: { sm: 240 } }}>
                <MenuItem value="">Every source</MenuItem>
                {FILTER_SOURCES.map((s) => (
                  <MenuItem key={s} value={s}>
                    {sourceLabel(s)}
                  </MenuItem>
                ))}
              </TextField>
              <TextField select label="Run" size="small" value={runId} onChange={(e) => setFilter('run', e.target.value)} sx={{ flex: '1 1 160px', maxWidth: { sm: 240 } }}>
                <MenuItem value="">Every run</MenuItem>
                {runOptions.map((id) => (
                  <MenuItem key={id} value={id}>
                    Run {id.slice(0, 8)}
                  </MenuItem>
                ))}
              </TextField>
            </Stack>
          )}
          {listing && <ListSkeleton />}
          {isEmpty && !filtered && (
            <EmptyState
              Icon={FolderOutlinedIcon}
              title="No files yet"
              body={
                <>
                  Agent files are what your agent holds while it works for you: the files it downloads, the ones it takes from your connected accounts and mail, and the ones you give it. They are temporary: each is deleted when its time is up.
                  {canAdd && <> To give your agent a file, add it here (or drop it on this page), then tell the agent to use it in a chat or a task.</>}
                </>
              }
              action={{ key: 'add', label: 'Add a file', Icon: UploadFileOutlinedIcon, onClick: picker.open, hidden: !canAdd }}
            />
          )}
          {isEmpty && filtered && (
            <Box role="status" sx={{ py: 3, textAlign: 'center' }}>
              <Typography color="text.secondary">No file matches.</Typography>
              <Button onClick={clearFilters} sx={{ mt: 1, minHeight: { xs: 44, sm: 'auto' } }}>
                Clear the filters
              </Button>
            </Box>
          )}
          {visible.length > 0 && (
            <FileList
              files={visible}
              now={now}
              canDownload={canDownload}
              canDelete={canDelete}
              onDownload={(f) => void actions.download(f)}
              onDelete={(f) => void actions.remove(f)}
              onDetails={setDetails}
              busyId={actions.busyId}
              footer={
                nextCursor ? (
                  <Box sx={{ textAlign: 'center', mt: 2 }}>
                    <Button onClick={() => void loadMore()} disabled={loadingMore} sx={{ minHeight: { xs: 44, sm: 'auto' } }}>
                      {loadingMore ? 'Loading…' : 'Show more'}
                    </Button>
                  </Box>
                ) : undefined
              }
            />
          )}
        </FileDropZone>
      )}
      <FileDetailsDialog
        file={details}
        now={now}
        onClose={() => setDetails(null)}
        onGone={drop}
        canDownload={canDownload}
        canDelete={canDelete}
        onDownload={(f) => void actions.download(f)}
        onDelete={(f) => void actions.remove(f)}
      />
    </PageContainer>
  );
}
