// "Scheduled next" on the Runs page (E63.2, #1495): the next scheduled runs, which the Overview page showed as "Up next" until it was
// removed. Read once from `GET /home/summary` (its `upcoming` part, null without `tasks:read`); nothing renders while nothing is scheduled.
import ScheduleIcon from '@mui/icons-material/ScheduleOutlined';
import { Box, Link, Paper, Stack, Typography } from '@mui/material';
import { useEffect, useState } from 'react';
import { Link as RouterLink } from 'react-router-dom';
import { usePlatformHost } from '@marinoscar/platform-web/core';

import type { HomeSummary } from '../types/home';
import { useProfileTimeZone } from '../ui';
import { upNextWhen } from './home/homeText';
import { taskPaths } from './taskList';

type Upcoming = NonNullable<HomeSummary['upcoming']>;

/** The next scheduled runs; null until read, on a failed read and without `tasks:read`. */
export function useUpcoming(): Upcoming | null {
  const { api, viewer } = usePlatformHost();
  const canRead = viewer.hasPermission('tasks:read');
  const [upcoming, setUpcoming] = useState<Upcoming | null>(null);
  useEffect(() => {
    if (!canRead) return;
    let stale = false;
    api
      .get<HomeSummary>('/home/summary')
      .then((summary) => {
        if (!stale) setUpcoming(summary?.upcoming ?? null);
      })
      .catch(() => undefined);
    return () => {
      stale = true;
    };
  }, [api, canRead]);
  return upcoming;
}

export function ScheduledNext() {
  const upcoming = useUpcoming();
  const timeZone = useProfileTimeZone();
  if (!upcoming || upcoming.items.length === 0) return null;
  const now = Date.now();
  return (
    <Paper variant="outlined" component="section" aria-label="Scheduled next" data-testid="runs-scheduled-next" sx={{ px: 2, py: 1.5, mb: 2, minWidth: 0 }}>
      <Stack direction="row" spacing={1} sx={{ alignItems: 'center', justifyContent: 'space-between', mb: 1 }}>
        <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
          <ScheduleIcon fontSize="small" color="action" />
          <Typography variant="subtitle2" component="h2">
            Scheduled next
          </Typography>
        </Stack>
        <Link component={RouterLink} to={taskPaths.list} variant="body2" underline="hover" sx={{ minHeight: { xs: 44, sm: 'auto' }, display: 'inline-flex', alignItems: 'center' }}>
          All tasks
        </Link>
      </Stack>
      <Box component="ul" sx={{ listStyle: 'none', p: 0, m: 0, display: 'grid', gap: 0.75 }}>
        {upcoming.items.map((u) => (
          <Stack component="li" key={u.scheduleId} direction="row" spacing={1} sx={{ alignItems: 'baseline', justifyContent: 'space-between', minWidth: 0 }}>
            <Link component={RouterLink} to={taskPaths.detail(u.taskId)} underline="hover" color="text.primary" variant="body2" noWrap sx={{ minWidth: 0, fontWeight: 500 }}>
              {u.taskName}
            </Link>
            <Typography variant="body2" color="text.secondary" sx={{ whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
              <time dateTime={u.nextRunAt}>{upNextWhen(u.nextRunAt, now, timeZone)}</time>
            </Typography>
          </Stack>
        ))}
      </Box>
    </Paper>
  );
}
