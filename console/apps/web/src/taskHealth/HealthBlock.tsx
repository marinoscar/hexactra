// The "Health checks" block on Tasks (E59.2, #1293; on the Overview page until E63.2, #1495): each checked task's last check, with what broke and the one thing to do, and per site
// "signed in as of". Shown only while the owner has a task that is a health check.
import { Alert, Card, CardContent, Divider, Link, Stack, Typography } from '@mui/material';
import { Link as RouterLink } from 'react-router-dom';

import { RelativeTime, formatDateTime } from '../ui';
import { HealthChip } from './HealthChip';
import type { TaskHealthList } from './useTaskHealth';

export function HealthBlock({ health }: { health: TaskHealthList | null }) {
  const checked = (health?.items ?? []).filter((i) => i.on);
  if (checked.length === 0) return null;
  const failing = checked.filter((i) => i.status === 'failed');
  return (
    <Card variant="outlined" component="section" aria-label="Health checks" data-testid="home-health" sx={{ minWidth: 0 }}>
      <CardContent>
        <Stack direction="row" spacing={1} sx={{ alignItems: 'baseline', justifyContent: 'space-between', mb: 1.5 }}>
          <Typography variant="h6" component="h2">
            Health checks
          </Typography>
          <Link component={RouterLink} to="/tasks" variant="body2">
            Tasks
          </Link>
        </Stack>
        {failing.map((i) => (
          <Alert key={i.taskId} severity="error" sx={{ mb: 1.5, minWidth: 0, '& .MuiAlert-message': { minWidth: 0 } }} data-testid="home-health-failed">
            <Typography variant="body2" sx={{ fontWeight: 600, overflowWrap: 'anywhere' }}>
              {i.taskName} needs attention: {i.reason}
            </Typography>
            {i.fix && (
              <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>
                {i.fix}
              </Typography>
            )}
            {i.lastRunId && (
              <Link component={RouterLink} to={`/runs/${i.lastRunId}`} variant="body2" color="inherit">
                Open the run
              </Link>
            )}
          </Alert>
        ))}
        <Stack spacing={1} divider={<Divider flexItem />}>
          {checked.map((i) => (
            <Stack key={i.taskId} direction="row" spacing={1} sx={{ alignItems: 'center', justifyContent: 'space-between', minWidth: 0 }}>
              <Link component={RouterLink} to={`/tasks/${i.taskId}`} variant="body2" noWrap sx={{ minWidth: 0 }}>
                {i.taskName}
              </Link>
              <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexShrink: 0 }}>
                {i.checkedAt && (
                  <Typography variant="caption" color="text.secondary" sx={{ display: { xs: 'none', sm: 'inline' } }}>
                    <RelativeTime iso={i.checkedAt} />
                  </Typography>
                )}
                <HealthChip health={i} />
              </Stack>
            </Stack>
          ))}
        </Stack>
        {(health?.sites.length ?? 0) > 0 && (
          <Stack spacing={0.25} sx={{ mt: 2 }} data-testid="home-health-sites">
            {health!.sites.map((s) => (
              <Typography key={s.site} variant="body2" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>
                {s.site}: {s.signedInAt ? `signed in as of ${formatDateTime(s.signedInAt, { dateStyle: 'medium' })}` : 'not signed in by a check yet'}
              </Typography>
            ))}
          </Stack>
        )}
      </CardContent>
    </Card>
  );
}
