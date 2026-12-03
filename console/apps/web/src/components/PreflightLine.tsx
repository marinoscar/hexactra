import { Alert, Box, Button, Stack, Typography } from '@mui/material';
import { Link as RouterLink } from 'react-router-dom';

import type { SchedulePreflight } from '../types/tasks';
import { RelativeTime } from '../ui';

export interface PreflightLineProps {
  preflight: SchedulePreflight;
}

/**
 * A schedule's pre-flight on the task page (E59.3, #1294): "Next run in 8 minutes — ready", or "needs attention" with each problem
 * in plain words and a button to the page that fixes it. The run starts at its time either way.
 */
export function PreflightLine({ preflight: p }: PreflightLineProps) {
  if (p.status === 'ready') {
    return (
      <Typography variant="caption" component="div" data-testid="schedule-preflight" data-status="ready" sx={{ color: 'success.main', overflowWrap: 'anywhere' }}>
        <RelativeTime iso={p.firingAt} prefix="Next run " /> — ready
      </Typography>
    );
  }
  return (
    <Alert severity="warning" data-testid="schedule-preflight" data-status="attention" sx={{ mt: 1, overflowWrap: 'anywhere', '& .MuiAlert-message': { minWidth: 0, width: '100%' } }}>
      <Box sx={{ fontWeight: 500 }}>
        <RelativeTime iso={p.firingAt} prefix="Next run " /> — needs attention
      </Box>
      <Stack spacing={1} sx={{ mt: 0.5 }}>
        {p.items.map((item, i) => (
          <Stack key={`${item.code}-${i}`} direction={{ xs: 'column', sm: 'row' }} spacing={1} sx={{ alignItems: { xs: 'flex-start', sm: 'center' }, justifyContent: 'space-between' }} data-testid="preflight-item">
            <Typography variant="body2" sx={{ minWidth: 0 }}>
              {item.text}
            </Typography>
            {item.fix && (
              <Button component={RouterLink} to={item.fix.link} size="small" variant="outlined" color="inherit" sx={{ flexShrink: 0, minHeight: { xs: 44, md: 'auto' } }}>
                {item.fix.label}
              </Button>
            )}
          </Stack>
        ))}
      </Stack>
      <Typography variant="caption" component="div" sx={{ mt: 0.5 }}>
        The run still starts at its time.
      </Typography>
    </Alert>
  );
}
