import { Button, FormControlLabel, FormHelperText, Link, Stack, Switch, Typography } from '@mui/material';
import { usePlatformHost } from '@marinoscar/platform-web/core';
import { useCallback, useEffect, useId, useState } from 'react';
import { Link as RouterLink } from 'react-router-dom';

import { compareNow, comparisonPath, comparisonStatusText, getComparisons, isLiveComparison, putTaskAgentMode, stopComparison, type Comparison, type TaskAgentMode } from './api';
import { ErrorBanner, toast, useApiAction } from '../ui';

/** How often a live pair's status is read again. */
export const COMPARE_POLL_MS = 5_000;

/**
 * Compare now (E62.12, #1407), in the task's Agent section: "Safe to run twice" and, next to it, the button that runs the task twice,
 * back to back, once in each mode. The button is disabled, with the reason under it, until Safe to run twice is on; the pair's status
 * (first running, second queued, ...) shows under it with links to both runs, and Stop stops the pair. Rendered by
 * `TaskAgentModeControl` only while the decision model is available (both switches on and a key).
 */
export function TaskCompareControl({ taskId, mode, onMode, canWrite, canRun }: { taskId: string; mode: TaskAgentMode; onMode: (m: TaskAgentMode) => void; canWrite: boolean; canRun: boolean }) {
  const { api } = usePlatformHost();
  const uid = useId();
  const action = useApiAction('Could not compare the modes');
  const [latest, setLatest] = useState<Comparison | null>(null);

  const load = useCallback(async () => {
    try {
      const page = await getComparisons(api, taskId);
      setLatest(page.items.find((c) => c.kind === 'paired') ?? null);
    } catch {
      setLatest(null);
    }
  }, [api, taskId]);
  useEffect(() => {
    void load();
  }, [load]);
  const live = latest !== null && isLiveComparison(latest);
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => void load(), COMPARE_POLL_MS);
    return () => clearInterval(t);
  }, [live, load]);

  const setSafe = async (on: boolean) => {
    const saved = await action.run('safe', () => putTaskAgentMode(api, taskId, { safeToRunTwice: on }), 'Could not change Safe to run twice');
    if (saved) onMode(saved);
  };
  const start = async () => {
    const c = await action.run('compare', () => compareNow(api, taskId));
    if (!c) return;
    setLatest(c);
    toast('Comparison started: the second run waits for the first');
  };
  const stop = async () => {
    if (!latest) return;
    const c = await action.run('stop', () => stopComparison(api, latest.id), 'Could not stop the comparison');
    if (c) setLatest(c);
  };

  const busy = action.busy !== null;
  const why = !mode.safeToRunTwice ? 'Turn on "Safe to run twice" first: Compare now runs this task twice, back to back.' : live ? 'A comparison of this task is running.' : null;
  const run = (label: string, r: Comparison['first']) =>
    r.runId && r.status ? (
      <Link component={RouterLink} to={`/runs/${r.runId}`} sx={{ mr: 2 }}>
        {label}
      </Link>
    ) : null;

  return (
    <Stack spacing={1} sx={{ mt: 1.5, minWidth: 0 }} data-testid="task-compare">
      <Typography variant="body2" component="h3" sx={{ fontWeight: 500 }}>
        Compare now
      </Typography>
      <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} sx={{ alignItems: { xs: 'stretch', sm: 'center' }, rowGap: 1 }}>
        <FormControlLabel
          control={<Switch checked={mode.safeToRunTwice} onChange={(e) => void setSafe(e.target.checked)} disabled={!canWrite || busy} slotProps={{ input: { 'aria-describedby': `${uid}-safe-help` } }} />}
          label="Safe to run twice"
          sx={{ minHeight: 44, mr: 0 }}
        />
        <Button variant="outlined" onClick={() => void start()} disabled={!canRun || busy || why !== null} aria-describedby={`${uid}-compare-help`} sx={{ minHeight: 44, alignSelf: { xs: 'flex-start', sm: 'center' } }} data-testid="task-compare-now">
          Compare now
        </Button>
      </Stack>
      <FormHelperText id={`${uid}-safe-help`} sx={{ mt: 0 }}>
        Two runs back to back, never at the same time, with the same values on the same machine: one with the decision model, one with today&apos;s agent. In the second run every send, payment, upload or account change asks you first.
      </FormHelperText>
      {why && (
        <FormHelperText id={`${uid}-compare-help`} sx={{ mt: 0 }} data-testid="task-compare-why">
          {why}
        </FormHelperText>
      )}
      {latest && (
        <Stack direction="row" sx={{ alignItems: 'center', flexWrap: 'wrap', rowGap: 0.5, columnGap: 1, minWidth: 0 }}>
          <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }} role="status" data-testid="task-compare-status">
            {comparisonStatusText(latest)}
          </Typography>
          {run('First run', latest.first)}
          {run('Second run', latest.second)}
          <Link component={RouterLink} to={comparisonPath(latest.id)} sx={{ mr: 2 }} data-testid="task-compare-open">
            Open the comparison
          </Link>
          {live && canRun && (
            <Button size="small" color="inherit" onClick={() => void stop()} disabled={busy} sx={{ minHeight: 44 }}>
              Stop
            </Button>
          )}
        </Stack>
      )}
      <ErrorBanner error={action.error} onClose={action.clearError} />
    </Stack>
  );
}
