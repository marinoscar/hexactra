// A task's last health check (E59.2): "OK" or "Failed" with when, and what broke. Nothing for a task that is not checked.
import CheckCircleOutlineIcon from '@mui/icons-material/CheckCircleOutlined';
import ErrorOutlineIcon from '@mui/icons-material/ErrorOutlined';
import { Box, Chip, Link, Stack, Tooltip, Typography } from '@mui/material';
import { Link as RouterLink } from 'react-router-dom';

import { RelativeTime } from '../ui';
import type { TaskHealth } from './useTaskHealth';

/** The chip alone: OK, Failed, or Not checked yet. */
export function HealthChip({ health }: { health: TaskHealth }) {
  if (health.status === 'failed') {
    return (
      <Tooltip title={[health.reason, health.fix].filter(Boolean).join('. ')}>
        <Chip size="small" color="error" icon={<ErrorOutlineIcon aria-hidden />} label="Failed" data-testid="health-chip" data-health="failed" sx={{ flexShrink: 0 }} />
      </Tooltip>
    );
  }
  if (health.status === 'ok') return <Chip size="small" color="success" variant="outlined" icon={<CheckCircleOutlineIcon aria-hidden />} label="OK" data-testid="health-chip" data-health="ok" sx={{ flexShrink: 0 }} />;
  return <Chip size="small" variant="outlined" label="Not checked yet" data-testid="health-chip" data-health="none" sx={{ flexShrink: 0 }} />;
}

/** The Tasks page's cell: the chip, when, and why for a failed check. "—" for a task that is not a health check. */
export function HealthCell({ health, compact = false }: { health: TaskHealth | undefined; compact?: boolean }) {
  if (!health?.on) {
    return (
      <Typography variant="body2" color="text.secondary" data-testid="health-cell-off">
        —
      </Typography>
    );
  }
  return (
    <Stack spacing={0.25} sx={{ minWidth: 0, maxWidth: compact ? '100%' : 180, whiteSpace: 'normal' }} data-testid="health-cell">
      <Stack direction="row" useFlexGap sx={{ alignItems: 'center', minWidth: 0, flexWrap: 'wrap', columnGap: 1 }}>
        <HealthChip health={health} />
        {health.checkedAt && (
          <Typography variant="caption" color="text.secondary" noWrap>
            <RelativeTime iso={health.checkedAt} />
          </Typography>
        )}
      </Stack>
      {health.status === 'failed' && health.reason && (
        <Box sx={{ minWidth: 0 }}>
          <Typography variant="caption" color="error" sx={{ display: 'block', overflowWrap: 'anywhere' }} data-testid="health-reason">
            {health.lastRunId ? (
              <Link component={RouterLink} to={`/runs/${health.lastRunId}`} color="inherit">
                {health.reason}
              </Link>
            ) : (
              health.reason
            )}
          </Typography>
        </Box>
      )}
    </Stack>
  );
}
