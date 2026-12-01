// Import a task from a JSON file (#1257): the Tasks page's Import button, and the summary of what came in.
import CheckCircleOutlineIcon from '@mui/icons-material/CheckCircleOutlined';
import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, List, ListItem, ListItemText, Stack, Typography } from '@mui/material';
import { useCallback, useRef, useState, type ChangeEvent, type ReactNode } from 'react';
import { Link as RouterLink } from 'react-router-dom';
import { useOptionalPlatformHost } from '@marinoscar/platform-web/core';

import { taskPaths } from '../components/taskList';
import { errorText } from '../policies/usePolicyCatalog';
import { useBreakpoint } from '../ui';
import { importTask, readTaskFile, type TaskImportResult } from './api';

export interface TaskImport {
  /** `tasks:write` and a client: otherwise the button is hidden. */
  canImport: boolean;
  busy: boolean;
  /** Open the file picker. */
  pick: () => void;
  /** The hidden file input, the summary dialog. Render once on the page. */
  element: ReactNode;
}

/**
 * The import flow: pick a file, send it, show what came in. It always creates a new task, with schedules and deliveries off; a refused
 * file creates nothing and its reason is shown through `onError`.
 */
export function useTaskImport({ onImported, onError }: { onImported?: (result: TaskImportResult) => void; onError: (message: string | null) => void }): TaskImport {
  const host = useOptionalPlatformHost();
  const client = host?.api ?? null;
  const canImport = Boolean(client && host?.viewer.hasPermission('tasks:write'));
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<TaskImportResult | null>(null);

  const pick = useCallback(() => input.current?.click(), []);

  const picked = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || !client) return;
    onError(null);
    const parsed = readTaskFile(await file.text());
    if (!parsed) {
      onError(`${file.name} is not a task file (a JSON file from a task's Export).`);
      return;
    }
    setBusy(true);
    try {
      const done = await importTask(client, parsed);
      setResult(done);
      onImported?.(done);
    } catch (e) {
      onError(errorText(e, 'Could not import the task'));
    } finally {
      setBusy(false);
    }
  };

  const element = (
    <>
      <input ref={input} type="file" accept="application/json,.json" hidden data-testid="task-import-file" onChange={(e) => void picked(e)} />
      <TaskImportSummary result={result} onClose={() => setResult(null)} />
    </>
  );
  return { canImport, busy, pick, element };
}

/** What the import created, what came in switched off, what was left out, and any webhook's new signing secret (shown this once). */
export function TaskImportSummary({ result, onClose }: { result: TaskImportResult | null; onClose: () => void }) {
  const { isPhone } = useBreakpoint();
  const [copied, setCopied] = useState<string | null>(null);
  const secrets = (result?.deliveries ?? []).filter((d): d is typeof d & { signingSecret: string } => Boolean(d.signingSecret));
  const notes = (result?.notes ?? []).filter((n) => n.code !== 'webhook_secret');
  const copy = async (secret: string) => {
    try {
      await navigator.clipboard.writeText(secret);
      setCopied(secret);
    } catch {
      setCopied(null);
    }
  };
  const target = { minHeight: { xs: 44, sm: 'auto' } };
  return (
    <Dialog open={result !== null} onClose={secrets.length ? undefined : onClose} fullWidth fullScreen={isPhone} maxWidth="sm" aria-labelledby="task-import-title">
      <DialogTitle id="task-import-title" sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <CheckCircleOutlineIcon color="success" aria-hidden />
        Task imported
      </DialogTitle>
      <DialogContent>
        <Stack spacing={2}>
          <Typography>
            <Box component="span" sx={{ fontWeight: 600, overflowWrap: 'anywhere' }}>
              {result?.name}
            </Box>{' '}
            is a new task. Check it before you run it.
          </Typography>
          {notes.length > 0 && (
            <Box>
              <Typography variant="subtitle2" component="h3">
                Check these
              </Typography>
              <List dense disablePadding aria-label="Import notes">
                {notes.map((n, i) => (
                  <ListItem key={`${n.code}-${i}`} disableGutters data-code={n.code}>
                    <ListItemText primary={n.message} slotProps={{ primary: { sx: { overflowWrap: 'anywhere' } } }} />
                  </ListItem>
                ))}
              </List>
            </Box>
          )}
          {secrets.length > 0 && (
            <Stack spacing={1.5}>
              <Alert severity="warning">
                Each webhook delivery has a new signing secret. This is the only time {secrets.length === 1 ? 'it is' : 'they are'} shown: give {secrets.length === 1 ? 'it' : 'each'} to its receiver before you turn the delivery on.
              </Alert>
              {secrets.map((d) => (
                <Box key={d.id}>
                  <Typography component="code" data-testid="signing-secret" sx={{ display: 'block', fontFamily: 'monospace', overflowWrap: 'anywhere', mb: 0.5 }}>
                    {d.signingSecret}
                  </Typography>
                  <Button size="small" onClick={() => void copy(d.signingSecret)} sx={target}>
                    {copied === d.signingSecret ? 'Copied' : 'Copy'}
                  </Button>
                </Box>
              ))}
            </Stack>
          )}
        </Stack>
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2, gap: 1, flexWrap: 'wrap' }}>
        <Button onClick={onClose} sx={target}>
          {secrets.length ? (secrets.length === 1 ? 'I copied it' : 'I copied them') : 'Close'}
        </Button>
        {result && (
          <Button variant="contained" component={RouterLink} to={taskPaths.detail(result.taskId)} onClick={onClose} sx={target}>
            Open the task
          </Button>
        )}
      </DialogActions>
    </Dialog>
  );
}
