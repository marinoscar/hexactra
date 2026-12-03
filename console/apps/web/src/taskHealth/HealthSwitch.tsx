// A task page's "Health check" switch (E59.2, #1293): on by default for a keep-alive, settable on any task, with the last check.
import { FormControlLabel, Link, Paper, Stack, Switch, Typography } from '@mui/material';
import { Link as RouterLink } from 'react-router-dom';

import { ErrorBanner, RelativeTime, formatDateTime, useApiAction } from '../ui';
import { HealthChip } from './HealthChip';
import type { UseTaskHealth } from './useTaskHealth';

export function HealthSwitch({ taskId, health, canWrite }: { taskId: string; health: UseTaskHealth; canWrite: boolean }) {
  const action = useApiAction('Could not change the health check');
  const item = health.byTask.get(taskId);
  if (!health.health || !item) return null;
  return (
    <Paper variant="outlined" component="section" aria-label="Health check" data-testid="task-health" sx={{ p: 2, minWidth: 0 }}>
      <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} sx={{ alignItems: { xs: 'flex-start', sm: 'center' }, justifyContent: 'space-between' }}>
        <FormControlLabel
          control={<Switch checked={item.on} disabled={!canWrite || action.busy !== null} onChange={(e) => void action.run(taskId, () => health.set(taskId, e.target.checked))} slotProps={{ input: { 'aria-describedby': 'task-health-help' } }} />}
          label="Health check"
        />
        {item.on && (
          <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
            <HealthChip health={item} />
            {item.checkedAt && (
              <Typography variant="caption" color="text.secondary">
                <RelativeTime iso={item.checkedAt} />
              </Typography>
            )}
          </Stack>
        )}
      </Stack>
      <Typography id="task-health-help" variant="body2" color="text.secondary">
        {item.on
          ? `If a run fails, gets stuck, has to ask you to sign in, or takes over 3× its usual time, you are told that day.${item.source === 'default' ? ' On because this looks like a keep-alive.' : ''}`
          : 'Turn on to be told the day a run of this task fails, gets stuck, has to ask you to sign in, or is slow.'}
        {item.source === 'owner' && canWrite && (
          <>
            {' '}
            <Link component="button" type="button" variant="body2" onClick={() => void action.run(taskId, () => health.set(taskId, null))} sx={{ verticalAlign: 'baseline' }}>
              Use the default
            </Link>
          </>
        )}
      </Typography>
      {item.on && item.status === 'failed' && (
        <Typography variant="body2" color="error" sx={{ mt: 0.5, overflowWrap: 'anywhere' }} data-testid="task-health-reason">
          {item.reason}. {item.fix}{' '}
          {item.lastRunId && (
            <Link component={RouterLink} to={`/runs/${item.lastRunId}`} color="inherit">
              Open the run
            </Link>
          )}
        </Typography>
      )}
      {item.on && item.site && (
        <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.5 }}>
          {item.site}: {item.signedInAt ? `signed in as of ${formatDateTime(item.signedInAt, { dateStyle: 'medium' })}` : 'not signed in by a check yet'}
        </Typography>
      )}
      {action.error && <ErrorBanner error={action.error} />}
    </Paper>
  );
}
